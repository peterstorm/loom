/**
 * The attesting Bash guard's shell (ADR-0127, loom#323), and its wiring into
 * the Claude Code `guard-subagent-authority` hook.
 *
 * The shell places the attempt's scope under the TaskGraph's project root, in
 * every spelling, and asks the pure `attestedBashRefusal`. It fails closed on
 * an unobservable Task or an unresolvable root, and leaves an implementing
 * attempt and an unbound caller alone. The hook runs it after the authority
 * pass, so a command both refuse meets the authority refusal.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { attestedBashBlock, type AttestedBashPorts } from "../../src/handlers/attested-bash-guard";
import {
  attestedBashPorts,
  runGuardSubagentAuthority,
} from "../../src/handlers/pre-tool-use/guard-subagent-authority";
import { claudeHookCallerWriteMode } from "../../src/handlers/pre-tool-use/block-direct-edits";
import type { CallerWriteMode } from "../../src/core/block-direct-edits";
import type { PreToolUseInput } from "../../src/types";

let root: string;
let saved: string | undefined;

beforeEach(() => {
  root = canonicalTempDir("loom-attested-bash-");
  saved = process.env.LOOM_SUBAGENT_DIR;
  process.env.LOOM_SUBAGENT_DIR = join(root, "subagents");
  mkdirSync(join(root, "repo", "src"), { recursive: true });
  writeFileSync(join(root, "repo", "src", "ledger.ts"), "export const debit = 1;\n");
  writeFileSync(join(root, "repo", "src", "ledger.test.ts"), "test('debit', () => {});\n");
  symlinkSync(join(root, "repo"), join(root, "link"));
});

afterEach(() => {
  if (saved === undefined) delete process.env.LOOM_SUBAGENT_DIR;
  else process.env.LOOM_SUBAGENT_DIR = saved;
  rmSync(root, { recursive: true, force: true });
});

const GRAPH = "/state/active_task_graph.json";
const attesting = (): CallerWriteMode => ({
  taskId: "T3",
  mode: { kind: "attesting", scope: ["src/ledger.ts", "src/ledger.test.ts"], taskGraphPath: GRAPH },
});

/** The production ports over this test's repository: the graph's project root is `root/repo`. */
const ports = (overrides: Partial<AttestedBashPorts> = {}): AttestedBashPorts => ({
  ...attestedBashPorts(() => []),
  projectRoot: (statePath) => statePath === GRAPH ? { ok: true, root: join(root, "repo") } : { ok: false, reason: "unknown graph" },
  ...overrides,
});

const repo = () => join(root, "repo");

describe("attestedBashBlock", () => {
  it("leaves a caller with no bound attempt, and an implementing attempt, alone", () => {
    expect(attestedBashBlock("rm src/ledger.ts", repo(), undefined, ports())).toBeNull();
    expect(attestedBashBlock("rm src/ledger.ts", repo(), { taskId: "T3", mode: { kind: "implementing" } }, ports())).toBeNull();
  });

  it("refuses an attesting attempt's write of a scope file, by relative, absolute and symlinked spelling", () => {
    for (const command of [
      "rm src/ledger.ts",
      `mv ${join(repo(), "src", "ledger.ts")} /tmp/aside.ts`,
      `cp /tmp/aside.ts ${join(root, "link", "src", "ledger.test.ts")}`,
    ]) {
      const block = attestedBashBlock(command, repo(), attesting(), ports());
      expect(block, command).toContain("T3 is in attestation mode");
    }
  });

  it("admits reading the scope, and a write outside it", () => {
    expect(attestedBashBlock("cat src/ledger.ts && cmp src/ledger.ts /tmp/x", repo(), attesting(), ports())).toBeNull();
    expect(attestedBashBlock("echo x > /tmp/notes.txt", repo(), attesting(), ports())).toBeNull();
  });

  it("admits the bare engine test run the recorder mints, recognised by the engine-CLI port", () => {
    const run = "bun /loom/engine/src/cli.ts helper run-tests --files src/ledger.test.ts";
    expect(attestedBashBlock(run, repo(), attesting(), ports({ isEngineCli: (_cwd, word) => word === "/loom/engine/src/cli.ts" }))).toBeNull();
  });

  it("fails closed on an unobservable Task and on an unresolvable project root, naming the cause", () => {
    expect(attestedBashBlock("cat src/ledger.ts", repo(), { taskId: "T3", mode: { kind: "unobservable", reason: "corrupt graph" } }, ports()))
      .toMatch(/cannot check whether T3 is in attestation mode \(corrupt graph\); refusing the command/);
    expect(attestedBashBlock("cat src/ledger.ts", repo(), attesting(), ports({ projectRoot: () => ({ ok: false, reason: "no git" }) })))
      .toContain("cannot be resolved: no git");
  });
});

describe("guard-subagent-authority runs the attestation pass (Claude Code)", () => {
  const subagent = (command: string): string => JSON.stringify({
    session_id: "s-1",
    agent_id: "agent-7",
    tool_name: "Bash",
    tool_input: { command },
    cwd: repo(),
  });

  it("blocks an attesting subagent's write of a scope file, and passes the same command for an implementing one", async () => {
    const run = (mode: CallerWriteMode | undefined) => runGuardSubagentAuthority(subagent("rm src/ledger.ts"), () => [], () => mode, ports());
    expect(await run(attesting())).toMatchObject({ kind: "block", message: expect.stringContaining("T3 is in attestation mode") });
    expect(await run({ taskId: "T3", mode: { kind: "implementing" } })).toEqual({ kind: "passthrough" });
    expect(await run(undefined)).toEqual({ kind: "passthrough" });
  });

  it("answers an authority refusal first: a command both passes refuse meets the authority refusal", async () => {
    const result = await runGuardSubagentAuthority(
      subagent("loom helper orchestration submit --run x && rm src/ledger.ts"), () => [], attesting, ports(),
    );
    expect(result).toMatchObject({ kind: "block", message: expect.stringContaining("ADR-0067 D6") });
  });

  it("asks no write mode for a parent's call", async () => {
    let asked = false;
    const parent = JSON.stringify({ session_id: "s-1", tool_name: "Bash", tool_input: { command: "rm src/ledger.ts" }, cwd: repo() });
    expect(await runGuardSubagentAuthority(parent, () => [], () => { asked = true; return attesting(); }, ports()))
      .toEqual({ kind: "passthrough" });
    expect(asked).toBe(false);
  });
});

describe("claudeHookCallerWriteMode", () => {
  const input = (extra: Partial<PreToolUseInput>): PreToolUseInput => ({
    session_id: "s-1", tool_name: "Bash", tool_input: { command: "ls" }, ...extra,
  } as PreToolUseInput);

  it("is undefined for an unparseable session, and for a caller no roster lists", () => {
    expect(claudeHookCallerWriteMode(input({ session_id: "../escape", agent_id: "agent-7" }))).toBeUndefined();
    expect(claudeHookCallerWriteMode(input({ agent_id: "agent-7" }))).toBeUndefined();
  });
});
