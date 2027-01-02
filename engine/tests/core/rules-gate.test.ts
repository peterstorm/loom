/**
 * decideRulesGate — the pure core. Filesystem facts arrive through fake ports,
 * the session through a hand-built Claude Code transcript.
 */
import { describe, expect, it } from "vitest";
import {
  claudeCodeScratchpad,
  decideRulesGate,
  inSessionScratchpad,
  NO_SCRATCHPAD,
  renderGateBlock,
  targetToGate,
  unreadLines,
  type GatePorts,
} from "../../src/core/rules-gate";
import { parseTranscriptEvents } from "../../src/handlers/pre-tool-use/claude-transcript-events";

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

// --- transcript builders ---------------------------------------------------
const line = (o: unknown): string => JSON.stringify(o);
const toolUse = (messageId: string, id: string, name: string, input: Record<string, unknown>): string =>
  line({ type: "assistant", message: { id: messageId, content: [{ type: "tool_use", id, name, input }] } });
const text = (messageId: string, t: string): string =>
  line({ type: "assistant", message: { id: messageId, content: [{ type: "text", text: t }] } });
const result = (id: string, isError?: true): string =>
  line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, ...(isError ? { is_error: true } : {}) }] } });
const boundary = (): string => line({ type: "system", subtype: "compact_boundary" });
const read = (m: string, id: string, path: string, extra: Record<string, unknown> = {}): string[] => [
  toolUse(m, id, "Read", { file_path: path, ...extra }),
  result(id),
];
const skill = (m: string, id: string, name: string): string[] => [toolUse(m, id, "Skill", { skill: name }), result(id)];
const MARKER = text("mk", "LOOM: applying architecture.md — FC/IS: pure core");

const fullContext = (): string[] => [
  ...read("m1", "r1", ARCH),
  ...read("m2", "r2", TS_RULES),
  ...skill("m3", "s1", "loom:deepen"),
  ...skill("m4", "s2", "loom:distill"),
  ...read("m5", "r3", TARGET),
  MARKER,
];

const decide = (lines: readonly string[], pendingCallId = "edit-1") =>
  decideRulesGate({ target: TARGET, events: parseTranscriptEvents(lines.join("\n")), pendingCallId, dirs: DIRS, scratchpad: NO_SCRATCHPAD }, ports);

describe("decideRulesGate", () => {
  it("allows when rules, skills, target and marker are all in context", () => {
    expect(decide(fullContext())).toEqual({ kind: "allow" });
  });

  it("does not gate non-code targets", () => {
    const d = decideRulesGate({ target: "/repo/README.md", events: [], pendingCallId: undefined, dirs: DIRS, scratchpad: NO_SCRATCHPAD }, ports);
    expect(d).toEqual({ kind: "allow" });
  });

  it("lists every missing requirement on an empty transcript", () => {
    const d = decide([]);
    expect(d.kind).toBe("missing-context");
    if (d.kind !== "missing-context") return;
    expect(d.missing.map((r) => (r.kind === "skill" ? r.name : r.path))).toEqual([ARCH, TS_RULES, "deepen", "distill", TARGET]);
  });

  it("points each skill requirement at its SKILL.md, and at nothing when the file is absent", () => {
    const d = decide([]);
    if (d.kind !== "missing-context") throw new Error("expected missing-context");
    expect(d.missing.filter((r) => r.kind === "skill")).toMatchObject([
      { name: "deepen", skillFile: DEEPEN_SKILL },
      { name: "distill", skillFile: DISTILL_SKILL },
    ]);
    const noSkillFiles = decideRulesGate(
      { target: TARGET, events: [], pendingCallId: undefined, dirs: { ...DIRS, skillsDir: "/elsewhere" }, scratchpad: NO_SCRATCHPAD },
      ports,
    );
    if (noSkillFiles.kind !== "missing-context") throw new Error("expected missing-context");
    expect(noSkillFiles.missing.filter((r) => r.kind === "skill").map((r) => r.kind === "skill" && r.skillFile)).toEqual([null, null]);
  });

  // Pi has no Skill tool: a full read of the skill's own SKILL.md must satisfy
  // the requirement on BOTH harnesses.
  it("accepts a skill loaded by a full read of its SKILL.md", () => {
    const lines = fullContext().filter((l) => !l.includes('"s1"') && !l.includes('"s2"'));
    expect(decide([...read("k1", "rk1", DEEPEN_SKILL), ...read("k2", "rk2", DISTILL_SKILL), ...lines])).toEqual({ kind: "allow" });
  });

  it("rejects a partial read of a SKILL.md", () => {
    const lines = fullContext().filter((l) => !l.includes('"s1"'));
    const d = decide([...read("k1", "rk1", DEEPEN_SKILL, { limit: 40 }), ...lines]);
    expect(d.kind).toBe("missing-context");
    if (d.kind === "missing-context") expect(d.missing).toMatchObject([{ kind: "skill", name: "deepen" }]);
  });

  it("does not let a SKILL.md read stand in for a different skill", () => {
    const lines = fullContext().filter((l) => !l.includes('"s2"'));
    expect(decide([...read("k1", "rk1", DEEPEN_SKILL), ...lines]).kind).toBe("missing-context");
  });

  it("rejects a partial read of a rule (limit skim)", () => {
    const lines = fullContext().filter((l) => !l.includes('"r1"'));
    const d = decide([...read("m1", "r1", ARCH, { limit: 60 }), ...lines]);
    expect(d.kind).toBe("missing-context");
  });

  it("accepts a rule read in complete offset slices", () => {
    const lines = fullContext().filter((l) => !l.includes('"r1"'));
    const d = decide([...read("a", "ra", ARCH, { offset: 1, limit: 300 }), ...read("b", "rb", ARCH, { offset: 301, limit: 300 }), ...lines]);
    expect(d).toEqual({ kind: "allow" });
  });

  it("rejects a read whose result errored", () => {
    const lines = fullContext().filter((l) => !l.includes('"r1"'));
    const d = decide([toolUse("m1", "r1", "Read", { file_path: ARCH }), result("r1", true), ...lines]);
    expect(d.kind).toBe("missing-context");
  });

  it("rejects a read with no result yet", () => {
    const lines = fullContext().filter((l) => !l.includes('"r1"'));
    expect(decide([toolUse("m1", "r1", "Read", { file_path: ARCH }), ...lines]).kind).toBe("missing-context");
  });

  it("does not count a read issued in the same assistant message as the gated call", () => {
    const lines = fullContext().filter((l) => !l.includes('"r3"'));
    const sameMessage = [...read("pending", "r3", TARGET), toolUse("pending", "edit-1", "Edit", { file_path: TARGET })];
    expect(decide([...lines, ...sameMessage]).kind).toBe("missing-context");
  });

  it("accepts a target created by an earlier successful Write", () => {
    const lines = fullContext().filter((l) => !l.includes('"r3"'));
    const d = decide([...lines, toolUse("w", "w1", "Write", { file_path: TARGET }), result("w1")]);
    expect(d).toEqual({ kind: "allow" });
  });

  it("accepts a skill loaded by the user's slash command", () => {
    const lines = fullContext().filter((l) => !l.includes('"s1"'));
    const command = line({ type: "user", message: { content: "<command-name>/loom:deepen</command-name>" } });
    expect(decide([command, ...lines])).toEqual({ kind: "allow" });
  });

  it("requires the adherence marker once everything else is in context", () => {
    expect(decide(fullContext().filter((l) => l !== MARKER))).toEqual({ kind: "missing-marker" });
  });

  it("rejects a marker that names no required rule or skill", () => {
    const vague = text("mk", "LOOM: applying good vibes");
    expect(decide([...fullContext().filter((l) => l !== MARKER), vague])).toEqual({ kind: "missing-marker" });
  });

  it("accepts the marker in the same assistant message as the gated call", () => {
    const lines = fullContext().filter((l) => l !== MARKER);
    expect(decide([...lines, text("pending", "LOOM: applying distill — one move at a time"), toolUse("pending", "edit-1", "Edit", { file_path: TARGET })])).toEqual({ kind: "allow" });
  });

  // A harness may persist a rewritten copy of assistant prose that drops the
  // marker line; a shell command is stored verbatim.
  const BASH_MARKER = ": 'LOOM: applying architecture.md — FC/IS: pure core'";

  it("accepts the marker stated through a completed Bash command", () => {
    const lines = fullContext().filter((l) => l !== MARKER);
    expect(decide([...lines, toolUse("b", "b1", "Bash", { command: BASH_MARKER }), result("b1")])).toEqual({ kind: "allow" });
  });

  it("does not count a Bash marker whose call failed or has no result", () => {
    const lines = fullContext().filter((l) => l !== MARKER);
    expect(decide([...lines, toolUse("b", "b1", "Bash", { command: BASH_MARKER }), result("b1", true)])).toEqual({ kind: "missing-marker" });
    expect(decide([...lines, toolUse("b", "b1", "Bash", { command: BASH_MARKER })])).toEqual({ kind: "missing-marker" });
  });

  it("rejects a Bash marker that names no rule", () => {
    const lines = fullContext().filter((l) => l !== MARKER);
    const vague = toolUse("b", "b1", "Bash", { command: ": 'LOOM: applying good vibes'" });
    expect(decide([...lines, vague, result("b1")])).toEqual({ kind: "missing-marker" });
  });

  it("discards all evidence before the last compaction boundary", () => {
    const d = decide([...fullContext(), boundary()]);
    expect(d.kind).toBe("missing-context");
    expect(decide([...fullContext(), boundary(), ...fullContext()])).toEqual({ kind: "allow" });
  });

  it("ignores torn and non-object transcript lines", () => {
    expect(decide(["{\"type\":\"assist", "42", "null", ...fullContext()])).toEqual({ kind: "allow" });
  });

  it("matches the namespace-stripped skill name", () => {
    const events = parseTranscriptEvents(skill("m", "s", "loom:distill").join("\n"));
    expect(events.find((e) => e.kind === "skill")).toMatchObject({ name: "distill" });
  });
});

describe("the lines a Claude Code read returned", () => {
  const returned = (file: Record<string, unknown>) =>
    parseTranscriptEvents(line({
      type: "user", message: { content: [{ type: "tool_result", tool_use_id: "r" }] }, toolUseResult: { type: "text", file },
    }));

  it("are counted when the read stopped before the end of the file", () => {
    expect(returned({ startLine: 1, numLines: 25, totalLines: 40 })).toEqual([{ kind: "result", callId: "r", ok: true, returnedLines: 25 }]);
    expect(returned({ startLine: 16, numLines: 25, totalLines: 40 })).toEqual([{ kind: "result", callId: "r", ok: true, returnedLines: null }]);
  });

  it.each(["startLine", "numLines", "totalLines"])("are unknown when %s is no number", (field) => {
    expect(returned({ startLine: 1, numLines: 2, totalLines: 40, [field]: "2" })).toMatchObject([{ returnedLines: null }]);
  });
});

// #315: the session's own scratchpad holds throwaway files, never project code.
describe("the session scratchpad", () => {
  const SESSION = "9673a20d-4d53-4eb1-a9a4-fcdd59a54424";
  const SCRATCH = `/tmp/claude-1000/-home-u-dev-repo/${SESSION}/scratchpad`;
  const TEMP_ROOTS = ["/tmp", "/private/tmp"];
  const scratchpad = claudeCodeScratchpad(SESSION, TEMP_ROOTS);
  const decideAt = (target: string, session = scratchpad) =>
    decideRulesGate({ target, events: [], pendingCallId: undefined, dirs: DIRS, scratchpad: session }, ports);

  it("requires nothing before a code file in the session's scratchpad is written", () => {
    expect(decideAt(`${SCRATCH}/probe.ts`)).toEqual({ kind: "allow" });
    expect(decideAt(`${SCRATCH}/deep/er/probe.mjs`)).toEqual({ kind: "allow" });
    expect(decideAt(`/private/tmp/claude-501/-Users-u-repo/${SESSION}/scratchpad/probe.ts`)).toEqual({ kind: "allow" });
  });

  it("still gates the project, another session's scratchpad, and look-alike paths", () => {
    expect(decideAt(TARGET).kind).toBe("missing-context");
    expect(decideAt(`/tmp/claude-1000/-home-u-dev-repo/another-session/scratchpad/probe.ts`).kind).toBe("missing-context");
    expect(decideAt(`/repo/${SESSION}/scratchpad/probe.ts`).kind).toBe("missing-context");
    expect(decideAt(`/tmp/claude-x/-home-u-dev-repo/${SESSION}/scratchpad/probe.ts`).kind).toBe("missing-context");
    expect(decideAt(`/tmp/claude-1000/-home-u-dev-repo/${SESSION}/probe.ts`).kind).toBe("missing-context");
  });

  it("recognises the scratchpad only directly under a temp root, never the same shape inside a project", () => {
    expect(decideAt(`/repo/claude-1/x/${SESSION}/scratchpad/mod.ts`).kind).toBe("missing-context");
    expect(decideAt(`/tmp/repo/claude-1000/x/${SESSION}/scratchpad/mod.ts`).kind).toBe("missing-context");
    expect(decideAt(`/tmpx/claude-1000/x/${SESSION}/scratchpad/mod.ts`).kind).toBe("missing-context");
    expect(decideAt(`/tmp/claude-1000//${SESSION}/scratchpad/mod.ts`).kind).toBe("missing-context");
  });

  it("gates a call on its first target outside the scratchpad", () => {
    expect(targetToGate([`${SCRATCH}/p.ts`, TARGET], scratchpad, ports)).toBe(TARGET);
    expect(targetToGate([TARGET, `${SCRATCH}/p.ts`], scratchpad, ports)).toBe(TARGET);
    expect(targetToGate([`${SCRATCH}/p.ts`, `${SCRATCH}/q.ts`], scratchpad, ports)).toBe(`${SCRATCH}/p.ts`);
    expect(targetToGate([`${SCRATCH}/p.ts`, TARGET], NO_SCRATCHPAD, ports)).toBe(`${SCRATCH}/p.ts`);
  });

  it("judges the canonical target, so a path that climbs out of the scratchpad is gated", () => {
    const resolving: GatePorts = { ...ports, canonicalPath: (raw) => raw.replace(/\/[^/]+\/\.\.\//g, "/").replace(`${SCRATCH}/repo`, "/repo") };
    const escaped = decideRulesGate(
      { target: `${SCRATCH}/repo/src/a.ts`, events: [], pendingCallId: undefined, dirs: DIRS, scratchpad },
      resolving,
    );
    expect(escaped.kind).toBe("missing-context");
  });

  it("names no scratchpad for a session id that cannot name one directory", () => {
    for (const id of [undefined, "", ".", "..", "a/b", 42, null]) {
      expect(claudeCodeScratchpad(id, TEMP_ROOTS)).toEqual(NO_SCRATCHPAD);
    }
    // Nor without a temp root to anchor it: relative roots and `/` itself name none.
    expect(claudeCodeScratchpad(SESSION, [])).toEqual(NO_SCRATCHPAD);
    expect(claudeCodeScratchpad(SESSION, ["tmp", "/"])).toEqual(NO_SCRATCHPAD);
    expect(claudeCodeScratchpad(SESSION, ["/tmp/", "/tmp"])).toEqual({ kind: "claude-code", sessionId: SESSION, tempRoots: ["/tmp"] });
    expect(inSessionScratchpad(`${SCRATCH}/probe.ts`, NO_SCRATCHPAD)).toBe(false);
  });

  it("holds the scratchpad directory itself out: only files inside it are exempt", () => {
    expect(inSessionScratchpad(SCRATCH, scratchpad)).toBe(false);
    expect(inSessionScratchpad(`${SCRATCH}/x.ts`, scratchpad)).toBe(true);
  });
});

describe("unreadLines", () => {
  it("leaves nothing of a file read in one default-limit read", () => {
    expect(unreadLines([[1, 2001]], 477)).toEqual([]);
  });
  it("names a one-line gap", () => {
    expect(unreadLines([[1, 10], [11, 478]], 477)).toEqual([[10, 11]]);
  });
  it("names the final line when the reads stop short of it", () => {
    expect(unreadLines([[1, 477]], 477)).toEqual([[477, 478]]);
  });
  it("never finishes an unreadable file", () => {
    expect(unreadLines([[1, 2001]], Number.POSITIVE_INFINITY)).toEqual([[2001, Number.POSITIVE_INFINITY]]);
  });
  it("leaves nothing of an empty file", () => {
    expect(unreadLines([], 0)).toEqual([]);
  });
});

describe("renderGateBlock", () => {
  const blocked = () => {
    const d = decide([]);
    if (d.kind === "allow") throw new Error("expected a block");
    return d;
  };

  it("Claude Code: names each requirement, the Skill tool, and the SKILL.md read alternative", () => {
    const out = renderGateBlock(blocked(), "edit /repo/src/a.ts", "claude-code");
    expect(out).toContain(ARCH);
    expect(out).toContain(`skill:deepen — invoke the Skill tool with "deepen", or Read ${DEEPEN_SKILL} in full`);
    expect(out).toContain("rules with the Read tool");
    expect(out).not.toContain("/skill:");
  });

  it("Pi: never mentions the Skill tool; names the SKILL.md read and the user's /skill: command", () => {
    const out = renderGateBlock(blocked(), "edit /repo/src/a.ts", "pi");
    expect(out).toContain(ARCH);
    expect(out).toContain(`skill:deepen — read ${DEEPEN_SKILL} in full (or ask the user to run /skill:deepen)`);
    expect(out).toContain("rules with the read tool");
    expect(out).not.toContain("Skill tool");
  });

  it("agy: names read_file, StartLine/EndLine (800 lines), and run_command", () => {
    const out = renderGateBlock(blocked(), "edit /repo/src/a.ts", "agy");
    expect(out).toContain(ARCH);
    expect(out).toContain(`skill:deepen — read ${DEEPEN_SKILL} in full with read_file`);
    expect(out).toContain("rules with the read_file tool");
    expect(out).toContain("StartLine`/`EndLine`");
    expect(out).toContain("800 lines");
    expect(out).not.toContain("Skill tool");
  });

  it("omits the SKILL.md alternative when the file is absent", () => {
    const d = decideRulesGate({ target: TARGET, events: [], pendingCallId: undefined, dirs: { ...DIRS, skillsDir: "/elsewhere" }, scratchpad: NO_SCRATCHPAD }, ports);
    if (d.kind === "allow") throw new Error("expected a block");
    expect(renderGateBlock(d, "edit x", "pi")).toContain("skill:deepen — ask the user to run /skill:deepen   (");
    expect(renderGateBlock(d, "edit x", "claude-code")).toContain(`skill:deepen — invoke the Skill tool with "deepen"   (`);
    expect(renderGateBlock(d, "edit x", "agy")).toContain(`skill:deepen — read the "deepen" SKILL.md in full   (`);
  });

  const blockAfter = (lines: readonly string[], gatePorts = ports): string => {
    const d = decideRulesGate({ target: TARGET, events: parseTranscriptEvents(lines.join("\n")), pendingCallId: "edit-1", dirs: DIRS, scratchpad: NO_SCRATCHPAD }, gatePorts);
    if (d.kind === "allow") throw new Error("expected a block");
    return renderGateBlock(d, "edit x", "pi");
  };
  const withoutTargetRead = (): string[] => fullContext().filter((l) => !l.includes('"r3"'));

  it("names the lines a partly read file still lacks", () => {
    const out = blockAfter([
      ...withoutTargetRead(),
      ...read("p1", "rp1", TARGET, { offset: 1, limit: 9 }),
      ...read("p2", "rp2", TARGET, { offset: 11, limit: 20 }),
    ]);
    expect(out).toContain(`1. ${TARGET} — still unread: line 10, lines 31-40   (target file in context`);
  });

  it("names the unread lines of a partly read rule and SKILL.md too", () => {
    const out = blockAfter([...read("p1", "rp1", ARCH, { limit: 60 }), ...read("p2", "rp2", DEEPEN_SKILL, { offset: 16 })]);
    expect(out).toContain(`${ARCH} — still unread: lines 61-477   (`);
    expect(out).toContain(`(or ask the user to run /skill:deepen) — still unread: lines 1-15   (`);
  });

  it("names no lines for a file no read has shown", () => {
    expect(blockAfter(withoutTargetRead())).not.toContain("— still unread:");
  });

  it("names an open end for a file whose length cannot be told", () => {
    const unreadable: GatePorts = { ...ports, lineCount: (p) => (p === TARGET ? Number.POSITIVE_INFINITY : ports.lineCount(p)) };
    expect(blockAfter(fullContext(), unreadable)).toContain(`${TARGET} — still unread: line 2001 to the end   (`);
  });

  it("shows the marker example for a missing marker", () => {
    for (const harness of ["claude-code", "pi", "agy"] as const) {
      expect(renderGateBlock({ kind: "missing-marker" }, "edit x", harness)).toContain("LOOM: applying");
    }
  });

  it("names the harness's shell tool as the verbatim fallback for a missing marker", () => {
    const claude = renderGateBlock({ kind: "missing-marker" }, "edit x", "claude-code");
    expect(claude).toContain("the Bash tool");
    expect(claude).toContain(": 'LOOM: applying");
    const pi = renderGateBlock({ kind: "missing-marker" }, "edit x", "pi");
    expect(pi).toContain("the bash tool");
    expect(pi).not.toContain("the Bash tool");
    const agy = renderGateBlock({ kind: "missing-marker" }, "edit x", "agy");
    expect(agy).toContain("the run_command tool");
  });
});
