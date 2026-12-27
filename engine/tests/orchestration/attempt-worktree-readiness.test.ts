/**
 * Making an attempt's worktree ready from what its TaskGraph says (ADR-0167),
 * over registered attempts in real repositories: what is copied in, what a
 * retry continues, and that hooks asking at once prepare it once.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { attemptStateFile } from "../../src/attempt-graph-location";
import { attemptGraphAt } from "../../src/core/attempt-name";
import { attemptBaseRef } from "../../src/core/attempt-worktree";
import { parseIsoInstant, type ImplementationAttemptAuthority } from "../../src/core/implementation-completion";
import { CanonicalTaskGraphPath } from "../../src/core/implementation-sidecar-scope";
import { observeAttemptCodeRoot } from "../../src/orchestration/attempt-code-root";
import { readyAttemptWorktree, treeOfNextAttempt } from "../../src/orchestration/attempt-worktree-readiness";
import { StateManager } from "../../src/state-manager";
import { ARMED_ARTIFACT, armedClaudeImplementation, rearmClaudeImplementation, REGRESSION_ONLY, type ArmedClaudeImplementation } from "../fixtures/claude-implementation-attempt";
import { withEnvOverlaySync } from "../fixtures/env-overlay";
import { gitOnlyPath } from "../fixtures/git-only-path";
import { git, write } from "../fixtures/git-repository";
import { frozenDocument } from "../fixtures/manifest-documents";
import { settleAttemptFault } from "../../src/core/implementation-application";
import { environmentFault } from "../../src/core/attempt-fault";
import { value } from "../fixtures/parse-result";
import { EMPTY_EPOCH } from "../fixtures/problem-report";

const ENGINE = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const armed: ArmedClaudeImplementation[] = [];
afterEach(() => { for (const one of armed.splice(0).reverse()) one.dispose(); });

async function arm(use: "on" | "off", ignoredFiles: readonly string[] = []): Promise<ArmedClaudeImplementation> {
  const one = await armedClaudeImplementation({
    label: "readiness",
    verificationPolicy: REGRESSION_ONLY,
    seed: (graph) => ({ ...graph, verification_manifest: frozenDocument({ attemptWorktrees: { use, ignoredFiles } }) }),
  });
  armed.push(one);
  return one;
}

function worktree(root: string, name: string): string {
  const path = join(root, ".claude", "worktrees", name);
  git(root, ["worktree", "add", "--quiet", "--detach", path]);
  return path;
}

const managerOf = ({ statePath }: ArmedClaudeImplementation): StateManager => {
  const manager = StateManager.fromPath(statePath);
  if (manager === null) throw new Error("no graph");
  return manager;
};

const ready = (one: ArmedClaudeImplementation, directory: string, authority: ImplementationAttemptAuthority = one.authority) =>
  readyAttemptWorktree({ graph: managerOf(one), authority, directory, unconfinedReported: () => true });

const OK = { ok: true, value: null };

describe("readyAttemptWorktree", () => {
  it("prepares the worktree from the main tree, with the ignored files the project names, and leaves it alone after that", async () => {
    const one = await arm("on", ["gen"]);
    write(one.root, ".git/info/exclude", "gen/\n");
    write(one.root, "gen/client.ts", "generated\n");
    write(one.root, ARMED_ARTIFACT, "export const value = 2;\n");
    const path = worktree(one.root, "agent-1");

    expect(ready(one, join(path, "src"))).toEqual(OK);
    expect(readFileSync(join(path, ARMED_ARTIFACT), "utf8")).toBe("export const value = 2;\n");
    expect(readFileSync(join(path, "gen/client.ts"), "utf8")).toBe("generated\n");
    expect(observeAttemptCodeRoot(one.statePath, "T1")).toEqual({ ok: true, root: path });

    write(path, ARMED_ARTIFACT, "the agent's work\n");
    expect([ready(one, path), ready(one, one.root)]).toEqual([OK, OK]);
    expect(readFileSync(join(path, ARMED_ARTIFACT), "utf8")).toBe("the agent's work\n");
  });

  it("prepares it, and finds it again, where the main tree's Git directory is elsewhere", async () => {
    const one = await arm("on");
    git(one.root, ["init", "-q", "--separate-git-dir", join(one.root, ".claude", "elsewhere.git")]);
    write(one.root, ARMED_ARTIFACT, "uncommitted\n");
    const path = worktree(one.root, "agent-1");
    expect(ready(one, path)).toEqual(OK);
    expect(readFileSync(join(path, ARMED_ARTIFACT), "utf8")).toBe("uncommitted\n");
    expect(observeAttemptCodeRoot(one.statePath, "T1")).toEqual({ ok: true, root: path });
    expect(attemptStateFile(path)).toEqual({ ok: true, value: one.statePath });
  });

  it("has nothing to prepare while the project shares the main tree", async () => {
    const one = await arm("off");
    const path = worktree(one.root, "agent-1");
    write(path, "left.txt", "x\n");
    expect([ready(one, path), ready(one, one.root)]).toEqual([OK, OK]);
    expect(existsSync(join(path, "left.txt"))).toBe(true);
  });

  it("refuses an agent that runs in the main tree, and one whose Task has moved on", async () => {
    const one = await arm("on");
    expect(ready(one, one.root)).toEqual({ ok: false, error: expect.stringContaining("is not a worktree an attempt can use") });
    const other = await arm("on");
    expect(ready(one, worktree(one.root, "agent-1"), other.authority)).toEqual({ ok: false, error: "Task T1 has moved on to another attempt" });
  });

  it("refuses with a reason, never a throw, when the graph cannot be read or is no longer in a repository", async () => {
    const one = await arm("on");
    const graph = managerOf(one);
    const asking = { graph, authority: one.authority, directory: one.root, unconfinedReported: () => true };
    rmSync(join(one.root, ".git"), { recursive: true });
    expect(readyAttemptWorktree(asking)).toEqual({ ok: false, error: expect.stringContaining("the protected TaskGraph's repository root is unavailable") });
    rmSync(one.statePath);
    writeFileSync(one.statePath, "{");
    expect(readyAttemptWorktree(asking)).toEqual({ ok: false, error: expect.stringMatching(/./) });
  });

  it.runIf(process.platform === "linux")("reads the unconfined report only for a worktree without a sandbox, and refuses with the reason when it cannot", async () => {
    const [isolated, sharing] = [await arm("on"), await arm("off")];
    const unreadable = (): boolean => { throw new Error("the report cannot be read"); };
    const asked = (one: ArmedClaudeImplementation) => withEnvOverlaySync({ PATH: gitOnlyPath(join(one.root, ".claude", "git-only")) }, () =>
      readyAttemptWorktree({ graph: managerOf(one), authority: one.authority, directory: join(one.root, ".claude", "worktrees", "agent-1"), unconfinedReported: unreadable }));
    for (const one of [isolated, sharing]) worktree(one.root, "agent-1");
    expect(asked(isolated)).toEqual({ ok: false, error: expect.stringContaining("the report cannot be read") });
    expect(asked(sharing)).toEqual(OK);
  });
});

describe("the lock one attempt's preparation holds", () => {
  const previous = process.env.LOOM_SUBAGENT_DIR;
  afterEach(() => { process.env.LOOM_SUBAGENT_DIR = previous; });

  it("is kept in Loom's own directory, made when missing, and refuses when it cannot be taken", async () => {
    const one = await arm("on");
    const path = worktree(one.root, "agent-1");
    const directory = join(one.root, ".claude", "locks");
    process.env.LOOM_SUBAGENT_DIR = directory;
    mkdirSync(directory, { mode: 0o500 });
    expect(ready(one, path)).toEqual({ ok: false, error: expect.stringMatching(/EACCES|EPERM|permission/i) });
    rmdirSync(directory);
    expect(ready(one, path)).toEqual(OK);
    expect(existsSync(directory)).toBe(true);
  });
});

/** End the live attempt with an environment fault, and register the Task's next one. */
async function blockAndRearm(one: ArmedClaudeImplementation, live: ImplementationAttemptAuthority = one.authority): Promise<ImplementationAttemptAuthority> {
  await managerOf(one).update((state) => {
    const now = value(parseIsoInstant(new Date().toISOString(), "now"));
    const settled = settleAttemptFault(state, live, now, environmentFault("transcript-unavailable", "no transcript"), EMPTY_EPOCH);
    if (settled.kind !== "applied") throw new Error(JSON.stringify(settled));
    return settled.state;
  });
  return (await rearmClaudeImplementation(one)).authority;
}

describe("the worktree of a retry", () => {
  it("continues the unfinished attempt's files", async () => {
    const one = await arm("on");
    const first = worktree(one.root, "agent-1");
    expect(ready(one, first)).toEqual(OK);
    write(first, ARMED_ARTIFACT, "half finished\n");
    const retry = await blockAndRearm(one);

    const second = worktree(one.root, "agent-2");
    expect(ready(one, second, retry)).toEqual(OK);
    expect(readFileSync(join(second, ARMED_ARTIFACT), "utf8")).toBe("half finished\n");
  });

  it("continues the newest of two unfinished attempts, and the older one once that is gone", async () => {
    const one = await arm("on");
    const first = worktree(one.root, "agent-1");
    expect(ready(one, first)).toEqual(OK);
    write(first, ARMED_ARTIFACT, "first\n");
    const retry = await blockAndRearm(one);
    const second = worktree(one.root, "agent-2");
    expect(ready(one, second, retry)).toEqual(OK);
    write(second, ARMED_ARTIFACT, "second\n");
    const last = await blockAndRearm(one, retry);
    const third = worktree(one.root, "agent-3");
    expect(ready(one, third, last)).toEqual(OK);
    expect(readFileSync(join(third, ARMED_ARTIFACT), "utf8")).toBe("second\n");

    for (const gone of [second, third]) git(one.root, ["worktree", "remove", "--force", "--force", gone]);
    const again = worktree(one.root, "agent-4");
    expect(ready(one, again, last)).toEqual(OK);
    expect(readFileSync(join(again, ARMED_ARTIFACT), "utf8")).toBe("first\n");
  });

  it("starts from the main tree when the harness deleted the unfinished attempt's worktree, as it does when the agent changed nothing", async () => {
    const one = await arm("on");
    const first = worktree(one.root, "agent-1");
    expect(ready(one, first)).toEqual(OK);
    const retry = await blockAndRearm(one);
    git(one.root, ["worktree", "remove", "--force", "--force", first]);
    write(one.root, ARMED_ARTIFACT, "changed since\n");
    const second = worktree(one.root, "agent-2");
    expect(ready(one, second, retry)).toEqual(OK);
    expect(readFileSync(join(second, ARMED_ARTIFACT), "utf8")).toBe("changed since\n");
  });

  it("starts from the main tree when the earlier attempt was never prepared", async () => {
    const one = await arm("on");
    const retry = await blockAndRearm(one);
    const path = worktree(one.root, "agent-2");
    expect(ready(one, path, retry)).toEqual(OK);
    expect(readFileSync(join(path, ARMED_ARTIFACT), "utf8")).toBe("export const value = 1;\n");
  });

  it("reports an earlier attempt whose base cannot be read", async () => {
    const one = await arm("on");
    expect(ready(one, worktree(one.root, "agent-1"))).toEqual(OK);
    const retry = await blockAndRearm(one);
    const ref = attemptBaseRef({ graph: attemptGraphAt(CanonicalTaskGraphPath(one.statePath)), authorityDigest: one.authority.authorityDigest });
    git(one.root, ["update-ref", ref, "HEAD:.gitignore"]);
    expect(ready(one, worktree(one.root, "agent-2"), retry)).toEqual({ ok: false, error: expect.stringMatching(/^git /) });
  });
});

describe("the tree a Task's next attempt finds its files in", () => {
  it("is a reason, never a throw and never the main tree, when the graph is gone or no longer in a repository", async () => {
    const one = await arm("on");
    const [task] = managerOf(one).load().tasks;
    if (task === undefined) throw new Error("no Task");
    expect(treeOfNextAttempt(one.statePath, task)).toEqual(OK);
    rmSync(one.statePath);
    expect(treeOfNextAttempt(one.statePath, task)).toEqual({ ok: false, error: expect.stringContaining("ENOENT") });
    rmSync(join(one.root, ".git"), { recursive: true });
    expect(treeOfNextAttempt(one.statePath, task)).toEqual({ ok: false, error: expect.stringContaining("the protected TaskGraph's repository root is unavailable") });
  });
});

describe("hooks asking at the same moment", () => {
  it("all find it ready, and none starts over on another's work", async () => {
    const one = await arm("on");
    const path = worktree(one.root, "agent-1");
    const script = `
      import { readyAttemptWorktree } from ${JSON.stringify(join(ENGINE, "src/orchestration/attempt-worktree-readiness.ts"))};
      import { StateManager } from ${JSON.stringify(join(ENGINE, "src/state-manager.ts"))};
      import { appendFileSync } from "node:fs";
      const ready = readyAttemptWorktree({ graph: StateManager.fromPath(${JSON.stringify(one.statePath)}), authority: ${JSON.stringify(one.authority)}, directory: ${JSON.stringify(path)}, unconfinedReported: () => true });
      if (ready.ok) appendFileSync(${JSON.stringify(join(path, ARMED_ARTIFACT))}, "// written\\n");
      process.stdout.write(JSON.stringify(ready));`;
    const run = () => new Promise<string>((resolve) => {
      const child = spawn("bun", ["-e", script], { cwd: ENGINE });
      let output = "";
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { output += chunk; });
      child.on("close", () => resolve(output));
    });
    const outcomes = await Promise.all([run(), run(), run(), run()]);
    expect(outcomes).toEqual(Array(4).fill(JSON.stringify(OK)));
    expect(readFileSync(join(path, ARMED_ARTIFACT), "utf8").match(/written/g)).toHaveLength(4);
  }, 30_000);
});
