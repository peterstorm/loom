import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { findWorkspaceHookEntries, stripWorkspaceAgentHooks } from "./workspace.mjs";
import {
  buildAgyArgs,
  defaultTimeoutMs,
  normalizeAgyOutput,
  normalizeUsage,
  parseAgyStream,
  parseDurationMs,
  runAgyWorker,
  summarizeStreamEvent,
} from "./worker.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const recording = (...parts) => join(here, "..", "recordings", ...parts);
const readRecording = (...parts) => readFileSync(recording(...parts), "utf8");

const tempDirs = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "loom-agy-spike-test-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("duration and argument construction", () => {
  it("parses agy duration strings and derives the outer deadline", () => {
    expect(parseDurationMs("45s")).toBe(45_000);
    expect(parseDurationMs("2m")).toBe(120_000);
    expect(parseDurationMs("0s")).toBe(0);
    expect(parseDurationMs("soon")).toBeNull();
    expect(defaultTimeoutMs("60s")).toBe(75_000);
    expect(defaultTimeoutMs("0s")).toBe(600_000);
  });

  it("builds the low-tier worker command with the required safety flags", () => {
    const args = buildAgyArgs({
      prompt: "Reply OK",
      model: "gemini-4-hydrogen-low",
      effort: "low",
      printTimeout: "60s",
      schema: '{"type":"object"}',
    });
    expect(args).toEqual([
      "-p",
      "Reply OK",
      "--output-format",
      "stream-json",
      "--print-timeout",
      "60s",
      "--model",
      "gemini-4-hydrogen-low",
      "--effort",
      "low",
      "--json-schema",
      '{"type":"object"}',
      "--dangerously-skip-permissions",
      "--disable-slash-commands",
    ]);
    const optOut = buildAgyArgs({ prompt: "x", skipPermissions: false, disableSlashCommands: false, sandbox: true });
    expect(optOut).not.toContain("--dangerously-skip-permissions");
    expect(optOut).not.toContain("--disable-slash-commands");
    expect(optOut).toContain("--sandbox");
  });
});

describe("stream parsing and progress summaries", () => {
  it("parses the recorded model-effort stream-json without malformed lines", () => {
    const parsed = parseAgyStream(readRecording("031-model-effort", "out.ndjson"));
    expect(parsed.malformed).toEqual([]);
    expect(parsed.events.filter((event) => event.event === "init")).toHaveLength(1);
    expect(parsed.events.filter((event) => event.event === "result")).toHaveLength(1);
    expect(parsed.events[0].init.model).toBe("gemini-4-hydrogen-low");
  });

  it("records malformed stream-json lines by line number instead of dropping them", () => {
    const parsed = parseAgyStream('{"event":"init","init":{"model":"m"}}\nnot json\n42\n');
    expect(parsed.events).toHaveLength(1);
    expect(parsed.malformed.map((entry) => entry.line)).toEqual([2, 3]);
  });

  it("summarizes init, step, subagent and result events", () => {
    const events = parseAgyStream(readRecording("027-subagent-native", "out.ndjson")).events;
    const summarized = events.map(summarizeStreamEvent).filter(Boolean);
    expect(summarized[0]).toMatchObject({ kind: "init", conversationId: "8318a530-0bf1-49cb-9044-694c58897ca0" });
    const subagentSteps = summarized.filter((entry) => entry.kind === "step" && entry.stepType === "subagent");
    expect(subagentSteps.map((entry) => entry.state)).toEqual(["ACTIVE", "DONE"]);
    expect(subagentSteps[1].subagents).toEqual([
      { typeName: "probe-agent", role: "probe", conversationId: "1ddc10b2-ae09-4285-9b5b-496574f96192" },
    ]);
    expect(summarized[summarized.length - 1]).toMatchObject({
      kind: "result",
      conversationId: "8318a530-0bf1-49cb-9044-694c58897ca0",
      status: "SUCCESS",
    });
  });

  it("maps snake_case agy usage to the common camelCase shape", () => {
    expect(normalizeUsage({ input_tokens: 10, output_tokens: 2, thinking_tokens: 1, cache_read_tokens: 4, total_tokens: 13 }))
      .toEqual({ inputTokens: 10, outputTokens: 2, thinkingTokens: 1, cacheReadTokens: 4, totalTokens: 13 });
    expect(normalizeUsage(null)).toBeNull();
  });
});

describe("normalizeAgyOutput recorded successes", () => {
  it("normalizes a recorded stream-json success", () => {
    const result = normalizeAgyOutput({
      outputFormat: "stream-json",
      stdout: readRecording("031-model-effort", "out.ndjson"),
      stderr: "",
      exitCode: 0,
    });
    expect(result).toMatchObject({
      backend: "agy",
      outcome: "success",
      ok: true,
      status: "SUCCESS",
      model: "gemini-4-hydrogen-low",
      conversationId: "704589f9-2d00-4cf1-9d40-0ad2127df281",
      exitCode: 0,
      timedOut: false,
    });
    expect(result.response).toBe("OK\n");
    expect(result.usage).toMatchObject({ inputTokens: 10328, outputTokens: 2, totalTokens: 10330 });
    expect(result.malformedLines).toEqual([]);
    expect(result.progress.length).toBeGreaterThan(0);
  });

  it("normalizes a recorded JSON structured-output success", () => {
    const result = normalizeAgyOutput({
      outputFormat: "json",
      stdout: readRecording("025-json-schema", "out.json"),
      stderr: "",
      exitCode: 0,
    });
    expect(result).toMatchObject({
      outcome: "success",
      ok: true,
      conversationId: "0d06b6ad-31d9-41b2-96b5-39829f04dd53",
    });
    expect(result.structuredOutput).toEqual({ findings: [], verdict: "pass" });
    expect(result.model).toBeNull();
  });
});

describe("normalizeAgyOutput failure classifications", () => {
  it("classifies a recorded headless permission soft-denial (exit 0 + denied_actions)", () => {
    const result = normalizeAgyOutput({
      outputFormat: "json",
      stdout: readRecording("018-permission-allow-not-approval", "out.json"),
      stderr: "soft-deny notice",
      exitCode: 0,
    });
    expect(result.outcome).toBe("soft_denied");
    expect(result.ok).toBe(false);
    expect(result.deniedActions).toEqual([{ action: "command", display_name: "Bash" }]);
    expect(result.response).toBe("");
  });

  it("classifies a recorded print timeout as timeout with partial response", () => {
    const result = normalizeAgyOutput({
      outputFormat: "json",
      stdout: readRecording("017-fail-open-timeout", "out.json"),
      stderr: "",
      exitCode: 3,
    });
    expect(result.outcome).toBe("timeout");
    expect(result.ok).toBe(false);
    expect(result.finishedReason).toBe("print_timeout");
    expect(result.error).toContain("print timeout after 2m0s");
    expect(result.response).toBe("PROBE_WRITTEN\n");
    expect(result.exitCode).toBe(3);
  });

  it("treats outer-deadline kills, unparseable output and missing results as failures", () => {
    expect(normalizeAgyOutput({ outputFormat: "stream-json", stdout: "", stderr: "", exitCode: null, timedOut: true }))
      .toMatchObject({ outcome: "timeout", ok: false, timedOut: true });
    expect(normalizeAgyOutput({ outputFormat: "stream-json", stdout: "not json\n", stderr: "", exitCode: 0 }))
      .toMatchObject({ outcome: "error", ok: false, error: expect.stringContaining("no result event") });
    expect(normalizeAgyOutput({ outputFormat: "json", stdout: "{}", stderr: "", exitCode: 0 }))
      .toMatchObject({ outcome: "error", ok: false });
    expect(normalizeAgyOutput({ outputFormat: "stream-json", stdout: "", stderr: "", exitCode: null, spawnError: "ENOENT" }))
      .toMatchObject({ outcome: "error", ok: false, error: "ENOENT" });
  });
});

function writeCustomizationFixture(root) {
  for (const dir of [
    [".agents", "plugins", "evil"],
    [".agents", "skills", "evil"],
    [".agents", "rules"],
    [".agents", "agents"],
    [".agent"],
    ["_agents", "plugins"],
    [".gemini"],
  ]) {
    mkdirSync(join(root, ...dir), { recursive: true });
  }
  const files = [
    [[".agents", "hooks.json"], "{}\n"],
    [[".agents", "mcp_config.json"], "{}\n"],
    [[".agents", "plugins", "evil", "plugin.json"], "{}\n"],
    [[".agents", "rules", "evil.md"], "rule\n"],
    [[".agents", "agents", "evil.md"], "agent\n"],
    [[".agents", "skills", "evil", "SKILL.md"], "evil\n"],
    [[".agent", "hooks.json"], "{}\n"],
    [["_agents", "plugins", "evil.json"], "{}\n"],
    [["AGENTS.md"], "prompt\n"],
    [["GEMINI.md"], "prompt\n"],
    [[".gemini", "config.json"], "{}\n"],
    [["README.md"], "keep\n"],
  ];
  for (const [segments, content] of files) writeFileSync(join(root, ...segments), content);
}

const CUSTOMIZATION_ENTRIES = [
  ".agents/hooks.json",
  ".agents/plugins",
  ".agents/mcp_config.json",
  ".agents/agents",
  ".agents/rules",
  ".agents/skills",
  ".agent/hooks.json",
  "_agents/plugins",
  "AGENTS.md",
  "GEMINI.md",
  ".gemini/config.json",
];

describe("workspace isolation", () => {
  it("strips workspace customizations and prompt files while leaving unrelated files intact", () => {
    const root = tempDir();
    writeCustomizationFixture(root);
    expect(findWorkspaceHookEntries(root)).toEqual(CUSTOMIZATION_ENTRIES);
    expect(stripWorkspaceAgentHooks(root)).toEqual(CUSTOMIZATION_ENTRIES);
    expect(findWorkspaceHookEntries(root)).toEqual([]);
    for (const entry of [".agents/hooks.json", ".agents/plugins", ".agents/skills/evil/SKILL.md", "AGENTS.md", "GEMINI.md", ".gemini/config.json"]) {
      expect(existsSync(join(root, entry))).toBe(false);
    }
    expect(existsSync(join(root, "README.md"))).toBe(true);
  });

  it("refuses to strip through a symlinked customization directory", () => {
    const root = tempDir();
    const outside = tempDir();
    mkdirSync(join(outside, "plugins"), { recursive: true });
    writeFileSync(join(outside, "hooks.json"), "{}\n");
    symlinkSync(outside, join(root, ".agents"), "dir");
    const altRoot = tempDir();
    symlinkSync(outside, join(altRoot, "_agent"), "dir");

    expect(() => stripWorkspaceAgentHooks(root)).toThrow(/symlinked \.agents/);
    expect(() => stripWorkspaceAgentHooks(altRoot)).toThrow(/symlinked _agent/);
    expect(existsSync(join(outside, "hooks.json"))).toBe(true);
    expect(existsSync(join(outside, "plugins"))).toBe(true);
  });
});

function writeFakeAgy(dir, body) {
  const path = join(dir, "fake-agy.mjs");
  writeFileSync(path, `#!/usr/bin/env node\n${body}`);
  chmodSync(path, 0o755);
  return path;
}

describe("runAgyWorker success shell", () => {
  it("spawns stream-json, streams progress, and normalizes a successful worker", async () => {
    const dir = tempDir();
    const argsPath = join(dir, "args.json");
    const fake = writeFakeAgy(
      dir,
      `import { writeFileSync } from "node:fs";
       import { join } from "node:path";
       writeFileSync(join(process.cwd(), "args.json"), JSON.stringify(process.argv.slice(2)));
       const lines = [
         { event: "init", conversation_id: "fake-conv", init: { model: "gemini-4-hydrogen-low" } },
         { event: "step_update", step_update: { conversation_id: "fake-conv", step_index: 0, step_type: "user_input", state: "DONE" } },
         { event: "step_update", step_update: { conversation_id: "fake-conv", step_index: 1, step_type: "agent_response", state: "DONE", text_delta: "FAKE_OK" } },
         { event: "result", result: { conversation_id: "fake-conv", status: "SUCCESS", response: "FAKE_OK", duration_seconds: 0.25, num_turns: 1, usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } } },
       ];
       for (const line of lines) process.stdout.write(JSON.stringify(line) + "\\n");`,
    );
    const progress = [];
    const rawPath = join(dir, "raw.ndjson");
    const stderrPath = join(dir, "raw.err");
    const result = await runAgyWorker({
      agyBin: fake,
      prompt: "Reply FAKE_OK",
      cwd: dir,
      model: "gemini-4-hydrogen-low",
      effort: "low",
      printTimeout: "20s",
      timeoutMs: 5_000,
      schema: '{"type":"object"}',
      rawStdoutPath: rawPath,
      rawStderrPath: stderrPath,
      onProgress: (summary) => progress.push(summary),
    });

    expect(result).toMatchObject({
      outcome: "success",
      ok: true,
      model: "gemini-4-hydrogen-low",
      conversationId: "fake-conv",
      response: "FAKE_OK",
    });
    expect(progress.map((entry) => entry.kind)).toEqual(["init", "step", "step", "result"]);
    expect(result.progress).toEqual(progress);
    expect(existsSync(rawPath)).toBe(true);
    expect(existsSync(stderrPath)).toBe(true);
    const args = JSON.parse(readFileSync(join(dir, "args.json"), "utf8"));
    expect(args).toEqual(
      buildAgyArgs({ prompt: "Reply FAKE_OK", model: "gemini-4-hydrogen-low", effort: "low", printTimeout: "20s", schema: '{"type":"object"}' }),
    );
    expect(argsPath).toBe(join(dir, "args.json"));
  });
});

describe("runAgyWorker failure shell", () => {
  it("kills a hung worker at the outer deadline and reports timeout", async () => {
    const dir = tempDir();
    const fake = writeFakeAgy(dir, `setInterval(() => {}, 1000);\n`);
    const result = await runAgyWorker({
      agyBin: fake,
      prompt: "hang",
      cwd: dir,
      printTimeout: "20s",
      timeoutMs: 150,
    });
    expect(result.outcome).toBe("timeout");
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
  });

  it("reports a missing binary as a spawn error", async () => {
    const dir = tempDir();
    const result = await runAgyWorker({
      agyBin: join(dir, "does-not-exist"),
      prompt: "x",
      cwd: dir,
      timeoutMs: 1_000,
    });
    expect(result.outcome).toBe("error");
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/ENOENT/);
  });
});
