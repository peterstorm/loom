/**
 * The attesting Bash guard's shell (ADR-0127, loom#323), and its wiring into
 * the Claude Code `guard-subagent-authority` hook.
 *
 * The shell places the attempt's scope under the TaskGraph's project root, in
 * every spelling, and asks the pure `attestedBashRefusal`. It fails closed on
 * a caller whose binding is pending or refused, an unobservable Task and an
 * unresolvable root, and leaves a caller that is no rostered implementation
 * Agent alone. An implementing attempt may write files, but no Git state of
 * its project (ADR-0221): the shell says which directories are the project's,
 * from the Git directory every tree of a repository shares, and recognises the
 * one restore call the attempt's brief prints. The hook runs it after the
 * authority pass, so a command both refuse meets the authority refusal.
 */

import { attemptRootAt } from "../fixtures/attempt-code-root";
import { restoreFrom } from "../fixtures/restore-source";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { baselineRestoreCommand } from "../../src/core/i6-restore-scope";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { attestedBashBlock, type AttestedBashPorts } from "../../src/handlers/attested-bash-guard";
import {
  attestedBashPorts,
  runGuardSubagentAuthority,
} from "../../src/handlers/pre-tool-use/guard-subagent-authority";
import { claudeHookCallerAttempt } from "../../src/handlers/pre-tool-use/block-direct-edits";
import type { CallerAttempt, CallerWriteMode } from "../../src/core/block-direct-edits";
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
const bound = (caller: CallerWriteMode): CallerAttempt => ({ kind: "bound", caller });
const attesting = (): CallerAttempt => bound({
  taskId: "T3",
  mode: { kind: "attesting", scope: { kind: "held", paths: ["src/ledger.ts", "src/ledger.test.ts"] }, taskGraphPath: GRAPH },
});
const START = "d".repeat(40);
const implementing = (): CallerAttempt => bound({
  taskId: "T3",
  mode: { kind: "implementing", restorable: { startSha: START, files: ["src/ledger.ts"] }, taskGraphPath: GRAPH },
});

/** The production ports over this test's repository: the graph's project root is `root/repo`. */
const ports = (overrides: Partial<AttestedBashPorts> = {}): AttestedBashPorts => ({
  ...attestedBashPorts(() => []),
  attemptRoot: (statePath) => statePath === GRAPH ? { ok: true, root: attemptRootAt(join(root, "repo")) } : { ok: false, reason: "unknown graph" },
  ...overrides,
});

const repo = () => join(root, "repo");

describe("attestedBashBlock", () => {
  it("leaves a caller that is no rostered implementation Agent, and an implementing attempt, alone", () => {
    expect(attestedBashBlock("rm src/ledger.ts", repo(), undefined, ports())).toBeNull();
    expect(attestedBashBlock("rm src/ledger.ts", repo(), implementing(), ports())).toBeNull();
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

  it("refuses every other command of an attempt whose scope is empty, saying so", () => {
    const empty = bound({ taskId: "T3", mode: { kind: "attesting", scope: { kind: "empty" }, taskGraphPath: GRAPH } });
    expect(attestedBashBlock("cat src/ledger.ts", repo(), empty, ports())).toContain("T3 is in attestation mode, but its attempt holds no file");
  });

  it("fails closed on an unobservable Task and on an unresolvable or relative project root, naming the cause", () => {
    expect(attestedBashBlock("cat src/ledger.ts", repo(), bound({ taskId: "T3", mode: { kind: "unobservable", reason: "corrupt graph" } }), ports()))
      .toMatch(/cannot check whether T3 is in attestation mode \(corrupt graph\); refusing the command/);
    expect(attestedBashBlock("cat src/ledger.ts", repo(), attesting(), ports({ attemptRoot: () => ({ ok: false, reason: "no git" }) })))
      .toContain("cannot be resolved: no git");
    expect(attestedBashBlock("cat src/ledger.ts", repo(), attesting(), ports({ attemptRoot: () => ({ ok: true, root: attemptRootAt("repo") }) })))
      .toContain("the project root repo is not an absolute path");
  });

  it("fails closed on a caller whose binding is pending, as retriable, or refused, as final (silent-failure-hunter-2)", () => {
    const pending = attestedBashBlock("cat src/ledger.ts", repo(), { kind: "unbound", binding: { kind: "pending", reason: "no prompt yet" } }, ports());
    expect(pending).toContain("binding not yet available for this agent — no prompt yet");
    expect(pending).toContain("This is retriable: retry the same call.");
    const refused = attestedBashBlock("cat src/ledger.ts", repo(), { kind: "unbound", binding: { kind: "refused", reason: "no task graph" } }, ports());
    expect(refused).toContain("binding refused for this agent — no task graph");
    expect(refused).toContain("Commands stay blocked; report this to the orchestrator.");
  });
});

describe("an implementing attempt changes no Git state of its project (ADR-0221, loom#590)", () => {
  const git = (directory: string, ...args: readonly string[]): void => {
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: directory, stdio: "pipe" });
  };
  const judge = (command: string, cwd: string = repo(), overrides: Partial<AttestedBashPorts> = {}) =>
    attestedBashBlock(command, cwd, implementing(), ports(overrides));
  const worktree = () => join(root, "attempt");
  const other = () => join(root, "other");

  beforeEach(() => {
    git(repo(), "init", "-q", "-b", "main");
    git(repo(), "add", ".");
    git(repo(), "commit", "-q", "-m", "base");
    git(repo(), "worktree", "add", "-q", "--detach", worktree());
    mkdirSync(other());
    git(other(), "init", "-q");
  });

  it("refuses a write in the main tree, in a subdirectory, through a symlink and in a linked worktree", () => {
    // Git finds no repository above the link itself, only above where it leads.
    symlinkSync(join(repo(), "src"), join(root, "sources"));
    for (const command of [
      `git -C ${join(root, "sources")} add .`,
      "git add .", "git commit -m x", "cd src && git stash", `git -C ${join(root, "link", "src")} reset`, `git -C ${worktree()} commit -m x`,
      `git -C ${other()}/../repo add .`, `git --git-dir=${join(repo(), ".git")} --work-tree=${other()} add .`,
    ]) {
      expect(judge(command), command).toMatch(/^BLOCKED: .*is not for an implementation attempt to run \(T3, ADR-0221\)/);
    }
    expect(judge("git commit -m x", worktree())).toContain("ADR-0221");
  });

  it("holds an attempt in a worktree of its own to the same rule, for its own tree and the main one", () => {
    const own = { attemptRoot: () => ({ ok: true as const, root: attemptRootAt(worktree()) }) };
    expect(judge("git add .", worktree(), own)).toContain("ADR-0221");
    expect(judge(`git -C ${repo()} stash`, worktree(), own)).toContain("ADR-0221");
  });

  it("counts a submodule as the project's, and a repository of its own inside the tree as another", () => {
    git(repo(), "-c", "protocol.file.allow=always", "submodule", "add", "-q", repo(), "vendor");
    mkdirSync(join(repo(), "fixture"));
    git(join(repo(), "fixture"), "init", "-q");
    expect(judge("git -C vendor checkout -- .")).toContain("ADR-0221");
    expect(judge("git -C fixture add .")).toBeNull();
  });

  it("allows reading, and any Git command in another repository or outside every one", () => {
    for (const command of ["git status", "git diff && git log -1", `git -C ${other()} commit -m x`, `cd ${other()} && git add .`, `git -C ${root} stash`]) {
      expect(judge(command), command).toBeNull();
    }
  });

  it("allows the restore its brief prints exactly as printed, from the attempt's own root, and nothing near it", () => {
    const restore = (directory: string, files: readonly string[] = ["src/ledger.ts"]) => baselineRestoreCommand(restoreFrom(START, files), directory);
    expect(judge(restore(repo()))).toBeNull();
    expect(judge(restore(join(root, "link")))).toBeNull();
    expect(judge(restore("."))).toBeNull();
    expect(judge(restore("."), join(repo(), "src"))).toContain("ADR-0221");
    expect(judge(restore(worktree()))).toContain("ADR-0221");
    expect(judge(restore(repo(), ["src/ledger.test.ts"]))).toContain("ADR-0221");
    expect(judge(`${restore(repo())} && git add .`)).toContain("ADR-0221");
  });

  it("asks for the project's root only when the command may write a repository", () => {
    const unresolvable = { attemptRoot: () => ({ ok: false as const, reason: "no git" }) };
    expect(judge("git status && npm test", repo(), unresolvable)).toBeNull();
    const refusal = judge("git add .", repo(), unresolvable);
    expect(refusal).toContain("cannot tell which repository");
    expect(refusal).toContain("no git");
  });

  it("refuses a write in a directory whose repository cannot be read, and allows all in a project outside Git", () => {
    const unreadable = { isInRepositoryOf: () => { throw new Error("EACCES"); } };
    const refusal = judge(`git -C ${other()} add .`, repo(), unreadable);
    expect(refusal).toContain("cannot tell which repository");
    expect(refusal).toContain(`(the repository of ${other()} cannot be read: EACCES.)`);
    const outside = { attemptRoot: () => ({ ok: true as const, root: attemptRootAt(root) }) };
    expect(judge(`git -C ${other()} add .`, root, outside)).toBeNull();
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
    const run = (attempt: CallerAttempt | undefined) => runGuardSubagentAuthority(subagent("rm src/ledger.ts"), () => [], () => attempt, ports());
    expect(await run(attesting())).toMatchObject({ kind: "block", message: expect.stringContaining("T3 is in attestation mode") });
    expect(await run(implementing())).toEqual({ kind: "passthrough" });
    expect(await run(undefined)).toEqual({ kind: "passthrough" });
  });

  it("answers an authority refusal first: a command both passes refuse meets the authority refusal", async () => {
    const result = await runGuardSubagentAuthority(
      subagent("loom helper orchestration submit --run x && rm src/ledger.ts"), () => [], attesting, ports(),
    );
    expect(result).toMatchObject({ kind: "block", message: expect.stringContaining("ADR-0067 D6") });
  });

  it("asks no attempt for a parent's call", async () => {
    let asked = false;
    const parent = JSON.stringify({ session_id: "s-1", tool_name: "Bash", tool_input: { command: "rm src/ledger.ts" }, cwd: repo() });
    expect(await runGuardSubagentAuthority(parent, () => [], () => { asked = true; return attesting(); }, ports()))
      .toEqual({ kind: "passthrough" });
    expect(asked).toBe(false);
  });

  it("blocks a rostered implementation subagent whose binding is refused, through the production probe", async () => {
    mkdirSync(join(root, "subagents"), { recursive: true });
    writeFileSync(join(root, "subagents", "s-1.active"), "agent-7\tcode-implementer-agent\n");
    const result = await runGuardSubagentAuthority(subagent("cat src/ledger.ts"), () => [], undefined, ports());
    expect(result).toMatchObject({ kind: "block", message: expect.stringContaining("implementation authority binding") });
  });
});

describe("claudeHookCallerAttempt", () => {
  const input = (extra: Partial<PreToolUseInput>): PreToolUseInput => ({
    session_id: "s-1", tool_name: "Bash", tool_input: { command: "ls" }, ...extra,
  } as PreToolUseInput);

  it("is undefined for an unparseable session, and for a caller no roster lists", () => {
    expect(claudeHookCallerAttempt(input({ session_id: "../escape", agent_id: "agent-7" }))).toBeUndefined();
    expect(claudeHookCallerAttempt(input({ agent_id: "agent-7" }))).toBeUndefined();
  });

  it("is unbound for a rostered implementation Agent whose binding cannot be made, never undefined", () => {
    mkdirSync(join(root, "subagents"), { recursive: true });
    writeFileSync(join(root, "subagents", "s-1.active"), "agent-7\tcode-implementer-agent\n");
    expect(claudeHookCallerAttempt(input({ agent_id: "agent-7" }))).toMatchObject({ kind: "unbound", binding: { kind: expect.stringMatching(/^(?:pending|refused)$/) } });
  });

  it("is undefined for a rostered Agent that is no implementation Agent", () => {
    mkdirSync(join(root, "subagents"), { recursive: true });
    writeFileSync(join(root, "subagents", "s-1.active"), "agent-7\tcode-reviewer\n");
    expect(claudeHookCallerAttempt(input({ agent_id: "agent-7" }))).toBeUndefined();
  });
});
