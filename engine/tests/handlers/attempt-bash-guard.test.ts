/**
 * The attempt Bash guard's shell (ADR-0127, ADR-0221), and its wiring into the
 * Claude Code `guard-subagent-authority` hook.
 *
 * The shell places an attesting attempt's scope under the TaskGraph's project
 * root, in every spelling, and asks the pure `attestedBashRefusal`. It fails
 * closed on a caller whose binding is pending or refused, an unobservable Task
 * and an unresolvable root, and leaves a caller that is no rostered
 * implementation Agent alone. No attempt, attesting or implementing, may
 * change Git state of its project: the shell says which directories are the
 * project's, from the Git directory every tree of a repository shares, says
 * why when it cannot, and recognises the restore call an implementing
 * attempt's brief prints. The hook runs it after the authority pass, so a
 * command both refuse meets the authority refusal.
 */

import { attemptRootAt } from "../fixtures/attempt-code-root";
import { committedRepository, git } from "../fixtures/git-repository";
import { renderI6Brief } from "../fixtures/i6-brief";
import { semanticAttemptReceipt } from "../fixtures/implementation-settlement";
import { frozenDocument } from "../fixtures/manifest-documents";
import { proofBaselineSource, restoreFrom } from "../fixtures/restore-source";
import { SPENDING_COMMAND } from "../fixtures/spending-command";
import { TOO_MUCH_ADVICE } from "../../src/core/shell-match-views";
import { taskFixture } from "../fixtures/task-lifecycle";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { taskWriteMode } from "../../src/core/attestation-writes";
import { baselineRestoreCommand } from "../../src/core/i6-restore-scope";
import { derivePendingTaskProof } from "../../src/core/proof-obligations";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { attemptBashBlock, type AttemptBashPorts } from "../../src/handlers/attempt-bash-guard";
import {
  attemptBashPorts,
  runGuardSubagentAuthority,
} from "../../src/handlers/pre-tool-use/guard-subagent-authority";
import { claudeHookCallerAttempt } from "../../src/handlers/pre-tool-use/block-direct-edits";
import type { CallerAttempt, CallerWriteMode } from "../../src/core/block-direct-edits";
import type { PreToolUseInput, Task } from "../../src/types";

let root: string;
let saved: string | undefined;

beforeEach(() => {
  root = canonicalTempDir("loom-attempt-bash-");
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
const ports = (overrides: Partial<AttemptBashPorts> = {}): AttemptBashPorts => ({
  ...attemptBashPorts(() => []),
  attemptRoot: (statePath) => statePath === GRAPH ? { ok: true, root: attemptRootAt(join(root, "repo")) } : { ok: false, reason: "unknown graph" },
  ...overrides,
});

const repo = () => join(root, "repo");

/** Lists the calling subagent `agent-7` of session `s-1` as a live Agent of this type. */
function rosterAgent(agentType: string): void {
  mkdirSync(join(root, "subagents"), { recursive: true });
  writeFileSync(join(root, "subagents", "s-1.active"), `agent-7\t${agentType}\n`);
}

describe("attemptBashBlock", () => {
  it("leaves a caller that is no rostered implementation Agent alone, and the plain file writes of an implementing attempt", () => {
    expect(attemptBashBlock("rm src/ledger.ts", repo(), undefined, ports())).toBeNull();
    expect(attemptBashBlock("rm src/ledger.ts", repo(), implementing(), ports())).toBeNull();
  });

  it("refuses an attesting attempt's write of a scope file, by relative, absolute and symlinked spelling", () => {
    for (const command of [
      "rm src/ledger.ts",
      `mv ${join(repo(), "src", "ledger.ts")} /tmp/aside.ts`,
      `cp /tmp/aside.ts ${join(root, "link", "src", "ledger.test.ts")}`,
    ]) {
      const block = attemptBashBlock(command, repo(), attesting(), ports());
      expect(block, command).toContain("T3 is in attestation mode");
    }
  });

  it("admits reading the scope, and a write outside it", () => {
    expect(attemptBashBlock("cat src/ledger.ts && cmp src/ledger.ts /tmp/x", repo(), attesting(), ports())).toBeNull();
    expect(attemptBashBlock("echo x > /tmp/notes.txt", repo(), attesting(), ports())).toBeNull();
  });

  it("admits the bare engine test run the recorder mints, recognised by the engine-CLI port", () => {
    const run = "bun /loom/engine/src/cli.ts helper run-tests --files src/ledger.test.ts";
    expect(attemptBashBlock(run, repo(), attesting(), ports({ isEngineCli: (_cwd, word) => word === "/loom/engine/src/cli.ts" }))).toBeNull();
  });

  it("resolves the CLI where the call runs, or in the attempt's root when the harness names no directory", () => {
    // An attempt whose scope is empty runs nothing but a recognised engine call.
    const empty = bound({ taskId: "T3", mode: { kind: "attesting", scope: { kind: "empty" }, taskGraphPath: GRAPH } });
    const run = "bun engine/src/cli.ts helper run-tests --files src/ledger.test.ts";
    for (const [cwd, resolvedIn] of [[join(repo(), "src"), join(repo(), "src")], [undefined, repo()]] as const) {
      expect(attemptBashBlock(run, cwd, empty, ports({ isEngineCli: (from) => from === resolvedIn })), resolvedIn).toBeNull();
      expect(attemptBashBlock(run, cwd, empty, ports({ isEngineCli: (from) => from !== resolvedIn })), resolvedIn).toContain("its attempt holds no file");
    }
  });

  it("refuses every other command of an attempt whose scope is empty, saying so", () => {
    const empty = bound({ taskId: "T3", mode: { kind: "attesting", scope: { kind: "empty" }, taskGraphPath: GRAPH } });
    expect(attemptBashBlock("cat src/ledger.ts", repo(), empty, ports())).toContain("T3 is in attestation mode, but its attempt holds no file");
  });

  it("fails closed on an unobservable Task and on an unresolvable or relative project root, naming the cause", () => {
    expect(attemptBashBlock("cat src/ledger.ts", repo(), bound({ taskId: "T3", mode: { kind: "unobservable", reason: "corrupt graph" } }), ports()))
      .toMatch(/cannot check whether T3 is in attestation mode \(corrupt graph\); refusing the command/);
    expect(attemptBashBlock("cat src/ledger.ts", repo(), attesting(), ports({ attemptRoot: () => ({ ok: false, reason: "no git" }) })))
      .toContain("cannot be resolved: no git");
    expect(attemptBashBlock("cat src/ledger.ts", repo(), attesting(), ports({ attemptRoot: () => ({ ok: true, root: attemptRootAt("repo") }) })))
      .toContain("the project root repo is not an absolute path");
  });

  it("fails closed on a caller whose binding is pending, as retriable, or refused, as final (silent-failure-hunter-2)", () => {
    const pending = attemptBashBlock("cat src/ledger.ts", repo(), { kind: "unbound", binding: { kind: "pending", reason: "no prompt yet" } }, ports());
    expect(pending).toContain("binding not yet available for this agent — no prompt yet");
    expect(pending).toContain("This is retriable: retry the same call.");
    const refused = attemptBashBlock("cat src/ledger.ts", repo(), { kind: "unbound", binding: { kind: "refused", reason: "no task graph" } }, ports());
    expect(refused).toContain("binding refused for this agent — no task graph");
    expect(refused).toContain("Commands stay blocked; report this to the orchestrator.");
  });
});

describe("a command too much to read (ADR-0199)", () => {
  it.each([
    ["an implementing attempt, by the Git rule", implementing, "ADR-0221"],
    ["an attesting one, by the rule of its scope", attesting, "T3 is in attestation mode"],
  ])("is refused to %s, saying to split it", (_label, attempt, rule) => {
    const block = attemptBashBlock(SPENDING_COMMAND, repo(), attempt(), ports());
    expect(block).toContain(rule);
    expect(block).toContain(TOO_MUCH_ADVICE);
    expect(block).not.toContain("may write, move, delete or restore");
  });
});

describe("an attempt changes no Git state of its project (ADR-0221, loom#590)", () => {
  const judge = (command: string, cwd: string = repo(), overrides: Partial<AttemptBashPorts> = {}) =>
    attemptBashBlock(command, cwd, implementing(), ports(overrides));
  const worktree = () => join(root, "attempt");
  const other = () => join(root, "other");

  beforeEach(() => {
    committedRepository(repo(), {});
    git(repo(), ["worktree", "add", "-q", "--detach", worktree()]);
    mkdirSync(other());
    git(other(), ["init", "-q"]);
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

  it("holds an attesting attempt to the same rule, under its own: it may read with Git and write no Git state", () => {
    const attest = (command: string) => attemptBashBlock(command, repo(), attesting(), ports());
    for (const command of ["git stash", "git reset --hard", "git commit -am x", "git switch -c topic", "git merge topic", "git ci", `git -C ${worktree()} commit -m x`]) {
      expect(attest(command), command).toMatch(/^BLOCKED: .*is not for an implementation attempt to run \(T3, ADR-0221\)/);
    }
    expect(attest("git checkout -- src/ledger.ts")).toContain("T3 is in attestation mode");
    for (const command of ["git status", "git diff", `git -C ${other()} commit -m x`]) expect(attest(command), command).toBeNull();
  });

  it("holds an attempt in a worktree of its own to the same rule, for its own tree and the main one", () => {
    const own = { attemptRoot: () => ({ ok: true as const, root: attemptRootAt(worktree()) }) };
    expect(judge("git add .", worktree(), own)).toContain("ADR-0221");
    expect(judge(`git -C ${repo()} stash`, worktree(), own)).toContain("ADR-0221");
  });

  it("counts a submodule as the project's, and a repository of its own inside the tree as another", () => {
    git(repo(), ["-c", "protocol.file.allow=always", "submodule", "add", "-q", repo(), "vendor"]);
    mkdirSync(join(repo(), "fixture"));
    git(join(repo(), "fixture"), ["init", "-q"]);
    expect(judge("git -C vendor checkout -- .")).toContain("ADR-0221");
    expect(judge("git -C fixture add .")).toBeNull();
  });

  it("allows reading, and any Git command in another repository or outside every one", () => {
    for (const command of ["git status", "git diff && git log -1", `git -C ${other()} commit -m x`, `cd ${other()} && git add .`, `git -C ${root} stash`]) {
      expect(judge(command), command).toBeNull();
    }
  });

  const restore = (directory: string, files: readonly string[] = ["src/ledger.ts"]) => baselineRestoreCommand(restoreFrom(START, files), directory);

  it("allows a restore call of the printed shape over the Task's own files, from the attempt's own root, and nothing near it", () => {
    expect(judge(restore(repo()))).toBeNull();
    expect(judge(restore(join(root, "link")))).toBeNull();
    expect(judge(restore("."))).toBeNull();
    for (const command of [restore(repo(), ["src/ledger.test.ts"]), `${restore(repo())} && git add .`]) {
      expect(judge(command)).toContain("ADR-0221");
      expect(judge(command)).not.toContain("the restore call your brief prints");
    }
    expect(attemptBashBlock(restore(repo()), repo(), attesting(), ports())).toContain("T3 is in attestation mode");
  });

  it("says that a restore call would run in the wrong directory, and from where to run it", () => {
    const inSource = judge(restore("."), join(repo(), "src"));
    expect(inSource).toContain("ADR-0221");
    expect(inSource).toContain(`the restore call your brief prints, which you may run, but here it would restore in ${join(repo(), "src")}. Your attempt's root is ${repo()}`);
    expect(judge(restore(worktree()))).toContain(`here it would restore in ${worktree()}.`);
    expect(judge(restore(repo()), repo(), { attemptRoot: () => ({ ok: false, reason: "no git" }) })).toMatch(/no git(?![\s\S]*your brief prints)/);
  });

  it("allows the restore call of a rendered retry brief, by the write mode its own TaskGraph gives, in the shared tree and in a worktree", () => {
    const files = ["src/ledger.ts", "src/ledger.test.ts"];
    const receipt = semanticAttemptReceipt("T3", 1, [], "redNeverShown");
    const retrying: Task = {
      ...taskFixture({ id: "T3", description: "ledger", agent: "code-implementer-agent", wave: 1, depends_on: [], status: "pending", file_list: files, start_sha: START,
        proof: derivePendingTaskProof({ declaredArtifactExpectation: "changed", newTestsRequired: true, declaredArtifacts: files, redThenGreen: "owed-if-new-tests" }) }),
      artifact_baseline: [...files].sort().map((artifact) => ({ artifact, snapshot: { kind: "sha256", digest: "e".repeat(64) } })),
      implementation_attempt_history: [receipt], implementation_retry_protocol: 2, implementation_retry_history_start: 0,
      failure_reason: `retry-required: ${receipt.failureKinds.join(", ")}`, retry_count: 1,
    } as Task;
    const mode = taskWriteMode({ ok: true, tasks: [retrying], graphPath: GRAPH }, "T3");
    for (const [use, tree] of [["off", repo()], ["on", worktree()]] as const) {
      const brief = renderI6Brief(retrying, {
        repositoryRoot: repo(),
        i6Repair: { kind: "after-i6-failure", failures: ["proof:red-then-green-unproven:red-missing"], source: proofBaselineSource(retrying) },
        verificationManifest: frozenDocument({ testFileSuffixes: [".test.ts"], attemptWorktrees: { use, ignoredFiles: [] } }),
      });
      const [, command] = /`(\(cd [^`]* git restore [^`]*\))`/.exec(brief) ?? [];
      if (command === undefined) throw new Error("the brief prints no restore call");
      const run = (text: string) => attemptBashBlock(text, tree, bound({ taskId: "T3", mode }), ports({ attemptRoot: () => ({ ok: true, root: attemptRootAt(tree) }) }));
      expect(command.startsWith("(cd '.'"), use).toBe(use === "on");
      expect(run(command), use).toBeNull();
      expect(run(command.replaceAll("ledger", "journal")), use).toContain("ADR-0221");
    }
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
    expect(refusal).toContain(`: the repository of ${other()} cannot be read: EACCES.`);
    const outside = { attemptRoot: () => ({ ok: true as const, root: attemptRootAt(root) }) };
    expect(judge(`git -C ${other()} add .`, root, outside)).toBeNull();
  });

  it("refuses a script that certainly writes where the repository could not be observed, saying why, and still allows one that only reads", () => {
    writeFileSync(join(repo(), "save.sh"), "git add -A\n");
    writeFileSync(join(repo(), "look.sh"), "git status\n");
    const unresolvable = { attemptRoot: () => ({ ok: false as const, reason: "no git" }) };
    expect(judge("bash save.sh", repo(), unresolvable)).toContain("cannot be resolved: no git");
    expect(judge("bash save.sh", repo(), { isInRepositoryOf: () => { throw new Error("EACCES"); } })).toContain("cannot be read: EACCES");
    expect(judge("bash look.sh", repo(), unresolvable)).toBeNull();
  });
});

describe("guard-subagent-authority runs the attempt's pass (Claude Code)", () => {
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
    rosterAgent("code-implementer-agent");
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
    rosterAgent("code-implementer-agent");
    expect(claudeHookCallerAttempt(input({ agent_id: "agent-7" }))).toMatchObject({ kind: "unbound", binding: { kind: expect.stringMatching(/^(?:pending|refused)$/) } });
  });

  it("is undefined for a rostered Agent that is no implementation Agent", () => {
    rosterAgent("code-reviewer");
    expect(claudeHookCallerAttempt(input({ agent_id: "agent-7" }))).toBeUndefined();
  });
});
