/**
 * One scenario matrix, two harness adapters, ONE decision. Each scenario is a
 * harness-neutral list of steps rendered both as a Claude Code transcript
 * (JSONL → claude-transcript-events) and as Pi context entries
 * (→ piContextEvents). Both must reach the same `GateDecision` from the shared
 * core — drift in either adapter fails here.
 */
import { describe, expect, it } from "vitest";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { decideRulesGate, NO_SCRATCHPAD, type GatePorts, type GateDecision } from "../../src/core/rules-gate";
import { parseTranscriptEvents } from "../../src/handlers/pre-tool-use/claude-transcript-events";
import { piContextEvents } from "../../../pi/rules-gate";

const DIRS = { rulesDir: "/rules", skillsDir: "/skills" };
const ARCH = "/rules/architecture.md";
const TS_RULES = "/rules/typescript-patterns.md";
const DEEPEN_SKILL = "/skills/deepen/SKILL.md";
const DISTILL_SKILL = "/skills/distill/SKILL.md";
const TARGET = "/repo/src/a.ts";
const files: Record<string, number> = { [ARCH]: 477, [TS_RULES]: 247, [DEEPEN_SKILL]: 215, [DISTILL_SKILL]: 120, [TARGET]: 40 };
const ports: GatePorts = {
  canonicalPath: (raw) => raw,
  lineCount: (p) => files[p] ?? Number.POSITIVE_INFINITY,
  exists: (p) => p in files,
};

/** `cutAfter`: the harness showed only that many lines of the read, by its own size limit. */
type Step =
  | { kind: "read"; path: string; offset?: number; limit?: number; failed?: true; pending?: true; cutAfter?: number }
  | { kind: "skill"; name: string }
  | { kind: "write"; path: string }
  | { kind: "edit"; path: string; failed?: true }
  | { kind: "text"; text: string }
  | { kind: "slash"; name: string }
  | { kind: "shell"; command: string; failed?: true }
  | { kind: "compact" };

const MARKER: Step = { kind: "text", text: "LOOM: applying architecture.md — FC/IS: pure core" };
const FULL: Step[] = [
  { kind: "read", path: ARCH }, { kind: "read", path: TS_RULES },
  { kind: "skill", name: "loom:deepen" }, { kind: "skill", name: "loom:distill" },
  { kind: "read", path: TARGET }, MARKER,
];
const SHELL_MARKER = ": 'LOOM: applying architecture.md — FC/IS: pure core'";
const without =(steps: Step[], pred: (s: Step) => boolean): Step[] => steps.filter((s) => !pred(s));
const withoutRead = (path: string): Step[] => without(FULL, (s) => s.kind === "read" && s.path === path);

// --- Claude Code rendering -------------------------------------------------
const claudeJsonl = (steps: Step[]): string =>
  steps.flatMap((s, i): string[] => {
    const id = `c${i}`;
    const msg = (content: unknown[]): string => JSON.stringify({ type: "assistant", message: { id: `m${i}`, content } });
    const res = (isError?: true): string =>
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, ...(isError ? { is_error: true } : {}) }] } });
    // The shape of a read Claude Code cut at its token limit, from a 2.1 transcript.
    const cutRes = (s: { path: string; offset?: number }, numLines: number): string =>
      JSON.stringify({
        type: "user", message: { content: [{ type: "tool_result", tool_use_id: id }] },
        toolUseResult: { type: "text", file: { filePath: s.path, startLine: s.offset ?? 1, numLines, totalLines: files[s.path], truncatedByTokenCap: true } },
      });
    switch (s.kind) {
      case "read": {
        const input = { file_path: s.path, ...(s.offset ? { offset: s.offset } : {}), ...(s.limit ? { limit: s.limit } : {}) };
        return [msg([{ type: "tool_use", id, name: "Read", input }]), ...(s.pending ? [] : [s.cutAfter === undefined ? res(s.failed) : cutRes(s, s.cutAfter)])];
      }
      case "skill": return [msg([{ type: "tool_use", id, name: "Skill", input: { skill: s.name } }]), res()];
      case "write": return [msg([{ type: "tool_use", id, name: "Write", input: { file_path: s.path } }]), res()];
      case "edit": return [msg([{ type: "tool_use", id, name: "Edit", input: { file_path: s.path } }]), res(s.failed)];
      case "text": return [msg([{ type: "text", text: s.text }])];
      case "slash": return [JSON.stringify({ type: "user", message: { content: `<command-name>/${s.name}</command-name>` } })];
      case "shell": return [msg([{ type: "tool_use", id, name: "Bash", input: { command: s.command } }]), res(s.failed)];
      case "compact": return [JSON.stringify({ type: "system", subtype: "compact_boundary" })];
    }
  }).join("\n");

// --- Pi rendering ----------------------------------------------------------
const piEntries = (steps: Step[]): SessionEntry[] => {
  const lastCompact = steps.map((s) => s.kind).lastIndexOf("compact");
  return steps.slice(lastCompact + 1).flatMap((s, i): unknown[] => {
    const id = `p${i}`;
    const asst = (content: unknown[]) => ({ type: "message", id: `e${i}`, message: { role: "assistant", content } });
    const res = (isError?: true) => ({ type: "message", id: `r${i}`, message: { role: "toolResult", toolCallId: id, isError: isError === true } });
    // The shape of a read Pi cut at 50 KB, from a 1.10 session.
    const cutRes = (outputLines: number) => ({
      type: "message", id: `r${i}`,
      message: { role: "toolResult", toolCallId: id, isError: false, details: { truncation: { truncated: true, truncatedBy: "bytes", outputLines, firstLineExceedsLimit: outputLines === 0 } } },
    });
    switch (s.kind) {
      case "read": {
        const args = { path: s.path, ...(s.offset ? { offset: s.offset } : {}), ...(s.limit ? { limit: s.limit } : {}) };
        return [asst([{ type: "toolCall", id, name: "read", arguments: args }]), ...(s.pending ? [] : [s.cutAfter === undefined ? res(s.failed) : cutRes(s.cutAfter)])];
      }
      // In Pi the skill arrives as a <skill> block in a user message.
      case "skill": return [{ type: "message", id: `u${i}`, message: { role: "user", content: `<skill name="${s.name.split(":").pop()}" location="/x/SKILL.md">…</skill>` } }];
      case "write": return [asst([{ type: "toolCall", id, name: "write", arguments: { path: s.path } }]), res()];
      case "edit": return [asst([{ type: "toolCall", id, name: "edit", arguments: { path: s.path } }]), res(s.failed)];
      case "text": return [asst([{ type: "text", text: s.text }])];
      case "slash": return [{ type: "message", id: `u${i}`, message: { role: "user", content: `<skill name="${s.name.split(":").pop()}" location="/x/SKILL.md">…</skill>` } }];
      case "shell": return [asst([{ type: "toolCall", id, name: "bash", arguments: { command: s.command } }]), res(s.failed)];
      case "compact": return [];
    }
  }) as SessionEntry[];
};

const claudeDecision = (steps: Step[]): GateDecision =>
  decideRulesGate({ target: TARGET, events: parseTranscriptEvents(claudeJsonl(steps)), pendingCallId: "edit-1", dirs: DIRS, scratchpad: NO_SCRATCHPAD }, ports);
const piDecision = (steps: Step[]): GateDecision =>
  decideRulesGate({ target: TARGET, events: piContextEvents(piEntries(steps)), pendingCallId: "edit-1", dirs: DIRS, scratchpad: NO_SCRATCHPAD }, ports);

const scenarios: ReadonlyArray<readonly [string, Step[], GateDecision["kind"]]> = [
  ["full context", FULL, "allow"],
  ["empty context", [], "missing-context"],
  ["partial rule read", [{ kind: "read", path: ARCH, limit: 60 }, ...without(FULL, (s) => s.kind === "read" && s.path === ARCH)], "missing-context"],
  ["rule read in complete slices", [{ kind: "read", path: ARCH, offset: 1, limit: 300 }, { kind: "read", path: ARCH, offset: 301, limit: 300 }, ...without(FULL, (s) => s.kind === "read" && s.path === ARCH)], "allow"],
  ["failed rule read", [{ kind: "read", path: ARCH, failed: true }, ...without(FULL, (s) => s.kind === "read" && s.path === ARCH)], "missing-context"],
  ["rule read with no result yet", [{ kind: "read", path: ARCH, pending: true }, ...without(FULL, (s) => s.kind === "read" && s.path === ARCH)], "missing-context"],
  ["target created by earlier write", [{ kind: "write", path: TARGET }, ...without(FULL, (s) => s.kind === "read" && s.path === TARGET)], "allow"],
  // #570: the gate let that edit through only after a full read, so a file the session made longer stays known.
  ["target read by exact range, then made longer by the session's own edit", [...withoutRead(TARGET), { kind: "read", path: TARGET, offset: 1, limit: 30 }, { kind: "edit", path: TARGET }], "allow"],
  ["target read by exact range, then a failed edit", [...withoutRead(TARGET), { kind: "read", path: TARGET, offset: 1, limit: 30 }, { kind: "edit", path: TARGET, failed: true }], "missing-context"],
  // #570: a read shows what it returned, not what it asked for.
  ["target read cut short by the harness", [...withoutRead(TARGET), { kind: "read", path: TARGET, cutAfter: 25 }], "missing-context"],
  ["target read cut short, then continued by offset", [...withoutRead(TARGET), { kind: "read", path: TARGET, cutAfter: 25 }, { kind: "read", path: TARGET, offset: 26 }], "allow"],
  ["rule read cut short by the harness", [...withoutRead(ARCH), { kind: "read", path: ARCH, cutAfter: 300 }], "missing-context"],
  ["SKILL.md read cut short by the harness", [...without(FULL, (s) => s.kind === "skill" && s.name === "loom:deepen"), { kind: "read", path: DEEPEN_SKILL, cutAfter: 100 }], "missing-context"],
  // Pi has no Skill tool: reading the SKILL.md in full is how a Pi agent loads a skill.
  ["skills via full SKILL.md reads", [{ kind: "read", path: DEEPEN_SKILL }, { kind: "read", path: DISTILL_SKILL }, ...without(FULL, (s) => s.kind === "skill")], "allow"],
  ["skill via SKILL.md read in complete slices", [{ kind: "read", path: DEEPEN_SKILL, offset: 1, limit: 100 }, { kind: "read", path: DEEPEN_SKILL, offset: 101, limit: 200 }, ...without(FULL, (s) => s.kind === "skill" && s.name === "loom:deepen")], "allow"],
  ["partial SKILL.md read", [{ kind: "read", path: DEEPEN_SKILL, limit: 40 }, ...without(FULL, (s) => s.kind === "skill" && s.name === "loom:deepen")], "missing-context"],
  ["skill via slash command", [{ kind: "slash", name: "loom:deepen" }, ...without(FULL, (s) => s.kind === "skill" && s.name === "loom:deepen")], "allow"],
  ["missing marker", without(FULL, (s) => s === MARKER), "missing-marker"],
  ["marker names no rule", [...without(FULL, (s) => s === MARKER), { kind: "text", text: "LOOM: applying good vibes" }], "missing-marker"],
  ["marker via completed shell command", [...without(FULL, (s) => s === MARKER), { kind: "shell", command: SHELL_MARKER }], "allow"],
  ["marker via failed shell command", [...without(FULL, (s) => s === MARKER), { kind: "shell", command: SHELL_MARKER, failed: true }], "missing-marker"],
  ["evidence before compaction is discarded", [...FULL, { kind: "compact" }], "missing-context"],
  ["evidence re-established after compaction", [...FULL, { kind: "compact" }, ...FULL], "allow"],
];

describe("rules gate — Claude Code and Pi adapters agree", () => {
  it.each(scenarios)("%s", (_name, steps, expected) => {
    const claude = claudeDecision(steps);
    const pi = piDecision(steps);
    expect(claude.kind).toBe(expected);
    expect(pi).toEqual(claude);
  });
});

describe("rules gate — a line Pi can never show", () => {
  // Pi answers a read that starts on a line over 50 KB with no line at all. Counted
  // as unread, that line would keep the file from ever being known.
  it("counts as read, and the lines after it are still asked for", () => {
    const upTo = (steps: Step[]): GateDecision => piDecision([...withoutRead(TARGET), { kind: "read", path: TARGET, cutAfter: 0 }, ...steps]);
    expect(upTo([])).toMatchObject({ kind: "missing-context", missing: [{ path: TARGET, unread: [[2, 41]] }] });
    expect(upTo([{ kind: "read", path: TARGET, offset: 2 }])).toEqual({ kind: "allow" });
  });
});
