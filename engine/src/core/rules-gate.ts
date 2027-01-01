/**
 * Rules gate — the Loom rules/skills must be IN CONTEXT before code is written.
 *
 * One decision for every harness (Claude Code hook, Pi extension). Functional
 * core: the session's evidence as harness-neutral `TranscriptEvent`s and a
 * handful of filesystem facts go in, a `GateDecision` comes out. All I/O is
 * behind `GatePorts`; each harness adapter owns it.
 *
 * Four checks, in order:
 *  1. RULES/SKILLS IN CONTEXT — a completed `Read` of each required rule, and
 *     for each required skill either a completed `Skill` call / user skill
 *     command, OR a full read of the skill's own `SKILL.md`. The read path is
 *     what makes the requirement satisfiable on Pi, which has no Skill tool.
 *     A read issued in the SAME assistant message as the gated call does not
 *     count: the model generated the code without having seen the file.
 *  2. FULL READS ONLY — a read covers the lines it returned: at most
 *     [offset, offset+limit), and less when the harness cut it at a size limit
 *     (#570). All completed reads together must cover the whole file.
 *  3. TARGET FILE KNOWN — an existing target must have been fully read, or
 *     written or edited by this session earlier (search before writing).
 *  4. ADHERENCE STATED — `LOOM: applying <rule|skill> — <how>` naming a required
 *     rule or skill, in assistant text OR in a completed shell command (e.g.
 *     `: 'LOOM: applying …'`). The command form exists because a harness may
 *     persist a rewritten copy of assistant prose that drops the line, while a
 *     command is stored verbatim — rewriting it would change what ran. The gate
 *     proves the marker exists; the substance is judged in review.
 *
 * A target inside the session's own scratchpad (`SessionScratchpad`) is no
 * project code, so nothing is required before it is written (#315).
 *
 * Evidence is whatever survives the LAST compaction boundary — after compaction
 * the rules are out of the model's context, so they must be read and stated again.
 *
 * The gate proves context and articulation, never genuine adherence. The block
 * text names the loading mechanism of the harness that asked (`GateHarness`).
 */

import { extname, join } from "node:path";
import { CODE_EXTENSIONS } from "./bash-code-mutation";

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

/** Rule required before ANY code edit. */
export const ALWAYS_REQUIRED_RULES: readonly string[] = ["architecture.md"];

/** Language rule required per target-file extension. */
const EXTENSION_TO_RULE: Readonly<Record<string, string>> = {
  ".ts": "typescript-patterns.md",
  ".tsx": "typescript-patterns.md",
  ".js": "typescript-patterns.md",
  ".jsx": "typescript-patterns.md",
  ".mjs": "typescript-patterns.md",
  ".cjs": "typescript-patterns.md",
  ".mts": "typescript-patterns.md",
  ".cts": "typescript-patterns.md",
  ".java": "java-patterns.md",
  ".rs": "rust-patterns.md",
};

/** Skills the orchestrator must have loaded before implementing code. */
export const REQUIRED_SKILLS: readonly string[] = ["deepen", "distill"];

/** A read returns at most this many lines; a harness may cut it earlier by size. */
export const READ_TOOL_MAX_LINES = 2000;

const ADHERENCE_RE = /\bLOOM:\s*applying\b/i;
const RULE_NAME_RE =
  /\b(architecture|typescript-patterns|java-patterns|rust-patterns|property-testing|deepen|distill)\b/i;
const ADHERENCE_WINDOW = 300;

// ---------------------------------------------------------------------------
// Transcript events — the harness-neutral evidence vocabulary (each harness adapter maps into it)
// ---------------------------------------------------------------------------

export type TranscriptEvent =
  | Readonly<{ kind: "read"; callId: string; messageId: string; path: string; offset: number; limit: number }>
  /** A file the session wrote or edited. An edit proves the file is known as a
   *  write does: the gate let it through only after a full read. */
  | Readonly<{ kind: "write"; callId: string; messageId: string; path: string }>
  | Readonly<{ kind: "skill"; callId: string; messageId: string; name: string }>
  /** A shell command, verbatim — the second place an adherence marker counts. */
  | Readonly<{ kind: "command"; callId: string; messageId: string; command: string }>
  | Readonly<{ kind: "other-call"; callId: string; messageId: string }>
  /** `returnedLines`: how many lines a read returned, when it stopped before the
   *  end of the file; null when the harness reports no such stop. */
  | Readonly<{ kind: "result"; callId: string; ok: true; returnedLines: number | null }>
  | Readonly<{ kind: "result"; callId: string; ok: false }>
  | Readonly<{ kind: "text"; messageId: string; text: string }>
  | Readonly<{ kind: "skill-command"; name: string }>;

// ---------------------------------------------------------------------------
// Ports — every filesystem fact the decision needs
// ---------------------------------------------------------------------------

export type GatePorts = Readonly<{
  /** Absolute, symlink-resolved form of a raw path (~, relative-to-cwd, realpath). */
  canonicalPath: (raw: string) => string;
  /** Number of lines in the file; `Infinity` when unreadable (coverage can never complete). */
  lineCount: (canonical: string) => number;
  exists: (canonical: string) => boolean;
}>;

// ---------------------------------------------------------------------------
// Evidence
// ---------------------------------------------------------------------------

/** Lines of a file, 1-based and half-open. */
export type LineRange = readonly [start: number, endExclusive: number];

export type Evidence = Readonly<{
  /** What the reads of each file left unread; empty once they cover it. A file no read has shown has no entry. */
  unreadLines: ReadonlyMap<string, readonly LineRange[]>;
  writtenPaths: ReadonlySet<string>;
  loadedSkills: ReadonlySet<string>;
  adherenceStated: boolean;
}>;

/** The lines of 1..lineCount that no range holds, in order; empty when they are all read. */
export function unreadLines(read: readonly LineRange[], lineCount: number): readonly LineRange[] {
  const fileEnd = lineCount + 1;
  const unread: LineRange[] = [];
  let next = 1;
  for (const [start, end] of [...read].sort((a, b) => a[0] - b[0])) {
    const gapEnd = Math.min(start, fileEnd);
    if (next < gapEnd) unread.push([next, gapEnd]);
    next = Math.max(next, end);
  }
  return next < fileEnd ? [...unread, [next, fileEnd]] : unread;
}

const statesAdherence = (text: string): boolean => {
  const marker = ADHERENCE_RE.exec(text);
  return marker !== null && RULE_NAME_RE.test(text.slice(marker.index, marker.index + ADHERENCE_WINDOW));
};

/**
 * What the model can currently see. `pendingMessageId` is the assistant message
 * carrying the gated call: reads and skill loads issued in it do not count.
 */
export function collectEvidence(
  events: readonly TranscriptEvent[],
  ports: GatePorts,
  pendingMessageId: string | undefined,
): Evidence {
  const completed = new Map(events.flatMap((e) => (e.kind === "result" && e.ok ? [[e.callId, e.returnedLines] as const] : [])));
  const counts = (e: { callId: string; messageId: string }): boolean =>
    completed.has(e.callId) && e.messageId !== pendingMessageId;

  const rangesByPath = new Map<string, readonly LineRange[]>();
  for (const e of events) {
    if (e.kind !== "read" || !counts(e)) continue;
    const path = ports.canonicalPath(e.path);
    rangesByPath.set(path, [...(rangesByPath.get(path) ?? []), [e.offset, e.offset + Math.min(e.limit, completed.get(e.callId) ?? e.limit)]]);
  }

  return {
    unreadLines: new Map([...rangesByPath].map(([path, ranges]) => [path, unreadLines(ranges, ports.lineCount(path))])),
    writtenPaths: new Set(
      events.flatMap((e) => (e.kind === "write" && completed.has(e.callId) ? [ports.canonicalPath(e.path)] : [])),
    ),
    loadedSkills: new Set(
      events.flatMap((e) =>
        e.kind === "skill-command" ? [e.name] : e.kind === "skill" && counts(e) ? [e.name] : [],
      ),
    ),
    adherenceStated: events.some((e) =>
      e.kind === "text" ? statesAdherence(e.text) : e.kind === "command" && completed.has(e.callId) && statesAdherence(e.command),
    ),
  };
}

// ---------------------------------------------------------------------------
// The session scratchpad
// ---------------------------------------------------------------------------

declare const SESSION_ID: unique symbol;

/** A harness session id that can name one directory: non-empty, no `/`, not
 *  `.` or `..`. Minted only by `claudeCodeScratchpad`. */
type SessionId = string & { readonly [SESSION_ID]: true };

/**
 * Where the harness keeps the session's throwaway files (#315): scripts,
 * probes and intermediate output, never project code.
 * - `claude-code` — `<temp root>/claude-<uid>/<project>/<session id>/scratchpad/`,
 *   directly under one of `tempRoots` (canonical, absolute, no trailing `/`):
 *   the same shape anywhere else, a project directory included, is no
 *   scratchpad;
 * - `none` — the harness keeps no scratchpad (Pi), so no target is in one.
 */
export type SessionScratchpad =
  | Readonly<{ kind: "claude-code"; sessionId: SessionId; tempRoots: readonly string[] }>
  | Readonly<{ kind: "none" }>;

export const NO_SCRATCHPAD: SessionScratchpad = Object.freeze({ kind: "none" });

/** The Claude Code scratchpad of the session a hook payload's `session_id`
 *  names, under the canonical temp directories the shell resolved; none when
 *  the id is no string that can name one directory, or no temp root is an
 *  absolute directory below `/`. */
export function claudeCodeScratchpad(sessionId: unknown, tempRoots: readonly string[]): SessionScratchpad {
  if (typeof sessionId !== "string" || sessionId === "" || sessionId === "." || sessionId === ".." || sessionId.includes("/")) {
    return NO_SCRATCHPAD;
  }
  const roots = [...new Set(tempRoots.map((root) => root.replace(/\/+$/, "")))].filter((root) => root.startsWith("/"));
  if (roots.length === 0) return NO_SCRATCHPAD;
  // The one mint of the brand.
  return { kind: "claude-code", sessionId: sessionId as SessionId, tempRoots: roots };
}

const CLAUDE_TEMP_DIRECTORY = /^claude-\d+$/;

/** Is the canonical path a file inside the session's scratchpad (at any depth)? */
export function inSessionScratchpad(canonical: string, scratchpad: SessionScratchpad): boolean {
  if (scratchpad.kind === "none") return false;
  return scratchpad.tempRoots.some((root) => {
    if (!canonical.startsWith(`${root}/`)) return false;
    const [user = "", project = "", session, pad, first = ""] = canonical.slice(root.length + 1).split("/");
    return CLAUDE_TEMP_DIRECTORY.test(user) && project !== "" && session === scratchpad.sessionId && pad === "scratchpad" && first !== "";
  });
}

/**
 * The one target a call is gated on, of every code path it writes: the first
 * outside the session's scratchpad, else the first. A command that writes a
 * scratchpad probe and project code is gated on the project code.
 */
export function targetToGate(targets: readonly [string, ...string[]], scratchpad: SessionScratchpad, ports: Pick<GatePorts, "canonicalPath">): string {
  return targets.find((target) => !inSessionScratchpad(ports.canonicalPath(target), scratchpad)) ?? targets[0];
}

// ---------------------------------------------------------------------------
// Requirements
// ---------------------------------------------------------------------------

/** Where the gate's required material lives: `<rulesDir>/<rule>` and `<skillsDir>/<skill>/SKILL.md`. */
export type GateDirs = Readonly<{ rulesDir: string; skillsDir: string }>;

/**
 * One thing that must be in context. Each kind names exactly the evidence that
 * satisfies it — paths are canonical (`GatePorts.canonicalPath`).
 */
export type Requirement =
  /** A rule file, read in full. */
  | Readonly<{ kind: "rule"; path: string; why: string }>
  /** A skill, loaded by the harness (Skill tool / skill command) or by a full
   *  read of `skillFile` — `null` when the SKILL.md is not on disk. */
  | Readonly<{ kind: "skill"; name: string; skillFile: string | null; why: string }>
  /** The existing file being changed, read in full, or written or edited earlier this session. */
  | Readonly<{ kind: "target"; path: string; why: string }>;

export function requirementsFor(targetPath: string, dirs: GateDirs, ports: GatePorts): readonly Requirement[] {
  const ext = extname(targetPath).toLowerCase();
  if (!CODE_EXTENSIONS.has(ext)) return [];

  const existing = (raw: string): string | null => {
    const path = ports.canonicalPath(raw);
    return ports.exists(path) ? path : null;
  };
  const ruleRequirement = (rule: string, why: string): readonly Requirement[] => {
    const path = existing(join(dirs.rulesDir, rule));
    return path === null ? [] : [{ kind: "rule", path, why }];
  };
  const languageRule = EXTENSION_TO_RULE[ext];
  const target = existing(targetPath);

  return [
    ...ALWAYS_REQUIRED_RULES.flatMap((rule) => ruleRequirement(rule, `rule ${rule} — required for all code (CLAUDE.md)`)),
    ...(languageRule === undefined ? [] : ruleRequirement(languageRule, `rule ${languageRule} — language patterns for ${ext} files`)),
    ...REQUIRED_SKILLS.map((name): Requirement => ({
      kind: "skill",
      name,
      skillFile: existing(join(dirs.skillsDir, name, "SKILL.md")),
      why: `skill "${name}" — CLAUDE.md: load Loom skills when implementing code`,
    })),
    ...(target === null
      ? []
      : [{
          kind: "target",
          path: target,
          why: "target file in context — the file being edited must have been read in full (or written or edited earlier this session) before it is changed",
        } satisfies Requirement]),
  ];
}

/** What the reads left unread of the file whose full read satisfies the requirement; undefined when no read has shown it. */
const unreadOf = (r: Requirement, evidence: Evidence): readonly LineRange[] | undefined => {
  const file = r.kind === "skill" ? r.skillFile : r.path;
  return file === null ? undefined : evidence.unreadLines.get(file);
};

const isSatisfied = (r: Requirement, evidence: Evidence): boolean => {
  const fullyRead = unreadOf(r, evidence)?.length === 0;
  switch (r.kind) {
    case "rule":
      return fullyRead;
    case "skill":
      return fullyRead || evidence.loadedSkills.has(r.name);
    case "target":
      return fullyRead || evidence.writtenPaths.has(r.path);
  }
};

// ---------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------

/** A requirement nothing in context satisfies, with the lines a partly read
 *  file still lacks: none when no read has shown it at all. */
export type MissingRequirement = Requirement & Readonly<{ unread: readonly LineRange[] }>;

export type GateDecision =
  | Readonly<{ kind: "allow" }>
  | Readonly<{ kind: "missing-context"; missing: readonly MissingRequirement[] }>
  | Readonly<{ kind: "missing-marker" }>;

export type GateQuery = Readonly<{
  /** Raw path the gated call would write. */
  target: string;
  /** The evidence the model can currently see, in the harness-neutral vocabulary. */
  events: readonly TranscriptEvent[];
  /** `tool_use_id` of the gated call, to exclude evidence from its own message. */
  pendingCallId: string | undefined;
  dirs: GateDirs;
  /** The session's scratchpad: a target inside it requires nothing. */
  scratchpad: SessionScratchpad;
}>;

/** The events that are tool calls — each carries a `callId` and its assistant `messageId`. */
type ToolCallEvent = Exclude<TranscriptEvent, { kind: "result" | "text" | "skill-command" }>;
const isToolCall = (e: TranscriptEvent): e is ToolCallEvent =>
  e.kind !== "result" && e.kind !== "text" && e.kind !== "skill-command";

/** The assistant message that carries tool call `callId`, if it is in the transcript yet. */
const messageIdOfCall = (events: readonly TranscriptEvent[], callId: string | undefined): string | undefined =>
  events.filter(isToolCall).find((e) => e.callId === callId)?.messageId;

export function decideRulesGate(query: GateQuery, ports: GatePorts): GateDecision {
  if (inSessionScratchpad(ports.canonicalPath(query.target), query.scratchpad)) return { kind: "allow" };
  const requirements = requirementsFor(query.target, query.dirs, ports);
  if (requirements.length === 0) return { kind: "allow" };

  const evidence = collectEvidence(query.events, ports, messageIdOfCall(query.events, query.pendingCallId));
  const missing = requirements
    .filter((r) => !isSatisfied(r, evidence))
    .map((r): MissingRequirement => ({ ...r, unread: unreadOf(r, evidence) ?? [] }));
  if (missing.length > 0) return { kind: "missing-context", missing };
  return evidence.adherenceStated ? { kind: "allow" } : { kind: "missing-marker" };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** The harness asking: decides which loading mechanism the block text names. */
export type GateHarness = "claude-code" | "pi" | "agy";

type HarnessVocabulary = Readonly<{
  /** How rules (and SKILL.md files) are loaded. */
  readTool: string;
  /** The shell tool — its commands carry the marker verbatim. */
  shellTool: string;
  /** Maximum lines returned by one read tool call. */
  maxLines: number;
  /** How the agent specifies a continuation line range. */
  rangeParam: string;
  /** The ways this harness loads a skill, given its SKILL.md path when on disk. */
  loadSkill: (name: string, skillFile: string | null) => string;
}>;

const VOCABULARY: Readonly<Record<GateHarness, HarnessVocabulary>> = {
  "claude-code": {
    readTool: "the Read tool",
    shellTool: "the Bash tool",
    maxLines: READ_TOOL_MAX_LINES,
    rangeParam: "`offset`",
    loadSkill: (name, skillFile) =>
      `invoke the Skill tool with "${name}"${skillFile === null ? "" : `, or Read ${skillFile} in full`}`,
  },
  pi: {
    // Pi has no Skill tool: the agent reads SKILL.md itself; only the user can run `/skill:<name>`.
    readTool: "the read tool",
    shellTool: "the bash tool",
    maxLines: READ_TOOL_MAX_LINES,
    rangeParam: "`offset`",
    loadSkill: (name, skillFile) =>
      skillFile === null
        ? `ask the user to run /skill:${name}`
        : `read ${skillFile} in full (or ask the user to run /skill:${name})`,
  },
  agy: {
    readTool: "the read_file tool",
    shellTool: "the run_command tool",
    maxLines: 800,
    rangeParam: "`StartLine`/`EndLine`",
    loadSkill: (name, skillFile) =>
      skillFile === null
        ? `read the "${name}" SKILL.md in full`
        : `read ${skillFile} in full with read_file`,
  },
};

const lineRangeText = ([start, endExclusive]: LineRange): string => {
  if (endExclusive === Number.POSITIVE_INFINITY) return `line ${start} to the end`;
  return endExclusive === start + 1 ? `line ${start}` : `lines ${start}-${endExclusive - 1}`;
};

const requirementLine = (vocabulary: HarnessVocabulary) => (r: MissingRequirement, index: number): string => {
  const subject = r.kind === "skill" ? `skill:${r.name} — ${vocabulary.loadSkill(r.name, r.skillFile)}` : r.path;
  const unread = r.unread.length === 0 ? "" : ` — still unread: ${r.unread.map(lineRangeText).join(", ")}`;
  return `  ${index + 1}. ${subject}${unread}   (${r.why})`;
};

export function renderGateBlock(
  decision: Exclude<GateDecision, { kind: "allow" }>,
  action: string,
  harness: GateHarness,
): string {
  const vocabulary = VOCABULARY[harness];
  return decision.kind === "missing-context"
    ? `BLOCKED by loom-rules-gate: you are about to ${action}, but the required Loom rules/skills are not in your current context.\n` +
        `Load each of these (rules with ${vocabulary.readTool}; skills as listed), THEN retry the same operation:\n` +
        decision.missing.map(requirementLine(vocabulary)).join("\n") +
        `\nNotes: loads must have completed before this operation (one in the same message does not count). ` +
        `The whole file must have been shown: a read counts only for the lines it returned, partial reads add up, and a read may stop early ` +
        `(at ${vocabulary.maxLines} lines, or sooner by size). Read the lines listed as still unread with ${vocabulary.rangeParam}. ` +
        `If the target file exists and you have not read it fully, read it first. ` +
        `Evidence resets at context compaction.`
    : `BLOCKED by loom-rules-gate: no adherence marker in context for ${action}.\n` +
        `State in a short text line which rule/skill applies to this change and the specific principle it honors, e.g.:\n` +
        `  LOOM: applying architecture.md — FC/IS: extraction stays pure, Either at the boundary\n` +
        `(must name at least one of: architecture, typescript-patterns, java-patterns, rust-patterns, ` +
        `property-testing, deepen, distill — then retry). Once per context window is enough.\n` +
        `If a stated line does not register (a harness may store a rewritten copy of your prose), ` +
        `state it through ${vocabulary.shellTool} instead — commands are kept verbatim:\n` +
        `  : 'LOOM: applying architecture.md — FC/IS: extraction stays pure, Either at the boundary'`;
}
