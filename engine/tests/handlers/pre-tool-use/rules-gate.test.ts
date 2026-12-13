/**
 * rules-gate handler — the shell around the pure core: payload parsing,
 * subagent/escape-hatch exemptions, fail-closed behaviour, and the real
 * filesystem adapter (symlink resolution, line counting) against temp files.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import handler, { filesystemPorts, gateDirs } from "../../../src/handlers/pre-tool-use/rules-gate";
import { REQUIRED_SKILLS } from "../../../src/core/rules-gate";

let dir: string;
let rules: string;
let skills: string;
let target: string;
let transcript: string;

const line = (o: unknown): string => JSON.stringify(o);
const use = (m: string, id: string, name: string, input: Record<string, unknown>): string =>
  line({ type: "assistant", message: { id: m, content: [{ type: "tool_use", id, name, input }] } });
const ok = (id: string): string =>
  line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id }] } });

const skillTool = (): string[] => [
  use("m3", "s1", "Skill", { skill: "loom:deepen" }), ok("s1"),
  use("m4", "s2", "Skill", { skill: "loom:distill" }), ok("s2"),
];
const skillFileReads = (): string[] => [
  use("m3", "s1", "Read", { file_path: join(skills, "deepen", "SKILL.md") }), ok("s1"),
  use("m4", "s2", "Read", { file_path: join(skills, "distill", "SKILL.md") }), ok("s2"),
];

const fullTranscript = (skillLoads: () => string[] = skillTool): string => [
  use("m1", "r1", "Read", { file_path: join(rules, "architecture.md") }), ok("r1"),
  use("m2", "r2", "Read", { file_path: join(rules, "typescript-patterns.md") }), ok("r2"),
  ...skillLoads(),
  use("m5", "r3", "Read", { file_path: target }), ok("r3"),
  line({ type: "assistant", message: { id: "m6", content: [{ type: "text", text: "LOOM: applying architecture.md — pure core" }] } }),
].join("\n");

const payload = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    session_id: "s", tool_name: "Edit", tool_input: { file_path: target }, tool_use_id: "edit-1",
    transcript_path: transcript, cwd: dir, ...over,
  });

const savedEnv = { gate: process.env["LOOM_GATE"], rules: process.env["LOOM_RULES_DIR"], skills: process.env["LOOM_SKILLS_DIR"] };

beforeAll(() => {
  dir = canonicalTempDir("rules-gate-");
  rules = join(dir, "rules");
  mkdirSync(rules);
  writeFileSync(join(rules, "architecture.md"), "a\nb\nc\n");
  writeFileSync(join(rules, "typescript-patterns.md"), "x\ny\n");
  skills = join(dir, "skills");
  for (const name of ["deepen", "distill"]) {
    mkdirSync(join(skills, name), { recursive: true });
    writeFileSync(join(skills, name, "SKILL.md"), `# ${name}\nstep one\nstep two\n`);
  }
  target = join(dir, "src.ts");
  writeFileSync(target, "export const a = 1;\n");
  transcript = join(dir, "t.jsonl");
  writeFileSync(transcript, fullTranscript());
  process.env["LOOM_RULES_DIR"] = rules;
  process.env["LOOM_SKILLS_DIR"] = skills;
  delete process.env["LOOM_GATE"];
});
afterEach(() => {
  delete process.env["LOOM_GATE"];
  writeFileSync(transcript, fullTranscript());
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const [k, v] of [["LOOM_GATE", savedEnv.gate], ["LOOM_RULES_DIR", savedEnv.rules], ["LOOM_SKILLS_DIR", savedEnv.skills]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

describe("rules-gate handler", () => {
  it("passes a code edit when the full context is in the transcript", async () => {
    expect((await handler(payload(), [])).kind).toBe("passthrough");
  });

  it("blocks a code edit on an empty transcript and names the missing rule", async () => {
    writeFileSync(transcript, "");
    const r = await handler(payload(), []);
    expect(r.kind).toBe("block");
    expect(r.kind === "block" && r.message).toContain("architecture.md");
  });

  it("passes when the skills were loaded by full Reads of their SKILL.md instead of the Skill tool", async () => {
    writeFileSync(transcript, fullTranscript(skillFileReads));
    expect((await handler(payload(), [])).kind).toBe("passthrough");
  });

  it("passes when the marker was stated through a completed Bash command instead of prose", async () => {
    const withoutProse = fullTranscript().split("\n").filter((l) => !l.includes('"m6"'));
    writeFileSync(transcript, [
      ...withoutProse,
      use("m6", "b1", "Bash", { command: ": 'LOOM: applying architecture.md — pure core'" }), ok("b1"),
    ].join("\n"));
    expect((await handler(payload(), [])).kind).toBe("passthrough");
  });

  it("names the Skill tool and the SKILL.md read alternative in a Claude Code block", async () => {
    writeFileSync(transcript, "");
    const r = await handler(payload(), []);
    expect(r.kind === "block" && r.message).toContain(`invoke the Skill tool with "deepen", or Read ${join(skills, "deepen", "SKILL.md")} in full`);
  });

  it("passes non-code targets and non-mutating tools without reading the transcript", async () => {
    writeFileSync(transcript, "");
    expect((await handler(payload({ tool_input: { file_path: join(dir, "notes.md") } }), [])).kind).toBe("passthrough");
    expect((await handler(payload({ tool_name: "Read" }), [])).kind).toBe("passthrough");
    expect((await handler(payload({ tool_name: "Bash", tool_input: { command: "ls -la" } }), [])).kind).toBe("passthrough");
  });

  it("gates a Bash redirect into a code file", async () => {
    writeFileSync(transcript, "");
    const r = await handler(payload({ tool_name: "Bash", tool_input: { command: `echo x > ${target}` } }), []);
    expect(r.kind).toBe("block");
    expect(r.kind === "block" && r.message).toContain("mutate code files via bash");
  });

  describe("the session's own scratchpad (#315)", () => {
    // The scratchpad sits directly under the OS temp directory, which the
    // handler reads from TMPDIR; here that is the suite's own directory.
    const savedTmpdir = process.env["TMPDIR"];
    let scratch = "";
    beforeAll(() => {
      process.env["TMPDIR"] = dir;
      scratch = join(dir, "claude-1000", "-home-u-repo", "session-1", "scratchpad");
      mkdirSync(scratch, { recursive: true });
      writeFileSync(join(scratch, "probe.ts"), "export {};\n");
    });
    afterAll(() => {
      if (savedTmpdir === undefined) delete process.env["TMPDIR"]; else process.env["TMPDIR"] = savedTmpdir;
    });
    const call = (session: string, over: Record<string, unknown>) => handler(payload({ ...over, session_id: session }), []);

    it("exempts an edit and a sed of an existing probe, by the payload's session_id, and gates every other session's", async () => {
      writeFileSync(transcript, "");
      const probe = join(scratch, "probe.ts");
      expect((await call("session-1", { tool_input: { file_path: probe } })).kind).toBe("passthrough");
      expect((await call("session-1", { tool_name: "Bash", tool_input: { command: `sed -i s/a/b/ ${probe}` } })).kind).toBe("passthrough");
      expect((await call("session-2", { tool_input: { file_path: probe } })).kind).toBe("block");
    });

    it("exempts a Write that creates a new file there", async () => {
      writeFileSync(transcript, "");
      const created = { tool_name: "Write", tool_input: { file_path: join(scratch, "new", "probe.ts") } };
      expect((await call("session-1", created)).kind).toBe("passthrough");
      expect((await call("session-2", created)).kind).toBe("block");
    });

    it("gates a new file under a scratchpad symlink that leads into the project", async () => {
      writeFileSync(transcript, "");
      symlinkSync(join(dir, "repo-src"), join(scratch, "escape"));
      mkdirSync(join(dir, "repo-src"));
      expect((await call("session-1", { tool_name: "Write", tool_input: { file_path: join(scratch, "escape", "new.ts") } })).kind).toBe("block");
    });

    it("gates a Bash command that writes a probe and then project code", async () => {
      writeFileSync(transcript, "");
      const command = `echo x > ${join(scratch, "probe.ts")} && sed -i s/a/b/ ${target}`;
      expect((await call("session-1", { tool_name: "Bash", tool_input: { command } })).kind).toBe("block");
    });

    it("does not take the scratchpad's shape inside a project for the scratchpad", async () => {
      writeFileSync(transcript, "");
      const lookalike = join(dir, "repo", "claude-1000", "x", "session-1", "scratchpad", "mod.ts");
      expect((await call("session-1", { tool_name: "Write", tool_input: { file_path: lookalike } })).kind).toBe("block");
    });
  });

  it("exempts subagents", async () => {
    writeFileSync(transcript, "");
    expect((await handler(payload({ agent_id: "agent-1" }), [])).kind).toBe("passthrough");
  });

  it("honours LOOM_GATE=off", async () => {
    writeFileSync(transcript, "");
    process.env["LOOM_GATE"] = "off";
    expect((await handler(payload(), [])).kind).toBe("passthrough");
  });

  it("blocks rather than dropping the rule requirements when the rules directory cannot be read", async () => {
    // Only ENOENT proves a rule is absent. A rules directory behind a symlink
    // loop is unreadable, not empty: the gate must not wave the edit through
    // with no rule required at all.
    const loop = join(dir, "rules-loop");
    symlinkSync("rules-loop", loop);
    process.env["LOOM_RULES_DIR"] = loop;
    try {
      expect((await handler(payload(), [])).kind).toBe("block");
    } finally {
      process.env["LOOM_RULES_DIR"] = rules;
      rmSync(loop, { force: true });
    }
  });

  it("fails closed on malformed input, a missing transcript_path, and an unreadable transcript", async () => {
    expect((await handler("not json", [])).kind).toBe("block");
    expect((await handler(payload({ transcript_path: undefined }), [])).kind).toBe("block");
    const r = await handler(payload({ transcript_path: join(dir, "missing.jsonl") }), []);
    expect(r.kind).toBe("block");
    expect(r.kind === "block" && r.message).toContain("failing closed");
  });
});

describe("gateDirs", () => {
  it("honours LOOM_RULES_DIR and LOOM_SKILLS_DIR", () => {
    expect(gateDirs()).toEqual({ rulesDir: rules, skillsDir: skills });
  });

  it("defaults to the package's own rules/ and skills/, which ship every required SKILL.md", () => {
    const saved = [process.env["LOOM_RULES_DIR"], process.env["LOOM_SKILLS_DIR"]] as const;
    delete process.env["LOOM_RULES_DIR"];
    delete process.env["LOOM_SKILLS_DIR"];
    try {
      const { rulesDir, skillsDir } = gateDirs();
      const ports = filesystemPorts(dir);
      expect(ports.exists(join(rulesDir, "architecture.md"))).toBe(true);
      // Without these files a Pi agent (no Skill tool) could never satisfy the gate.
      for (const skill of REQUIRED_SKILLS) expect(ports.exists(join(skillsDir, skill, "SKILL.md")), skill).toBe(true);
    } finally {
      process.env["LOOM_RULES_DIR"] = saved[0];
      process.env["LOOM_SKILLS_DIR"] = saved[1];
    }
  });
});

describe("filesystemPorts", () => {
  it("resolves relative paths against cwd and follows symlinks", () => {
    const link = join(dir, "link.ts");
    symlinkSync(target, link);
    const p = filesystemPorts(dir);
    expect(p.canonicalPath("link.ts")).toBe(p.canonicalPath(target));
  });

  it("counts lines without the trailing newline and reports unreadable files as infinite", () => {
    const p = filesystemPorts(dir);
    expect(p.lineCount(join(rules, "architecture.md"))).toBe(3);
    expect(p.lineCount(join(dir, "nope"))).toBe(Number.POSITIVE_INFINITY);
  });
});
