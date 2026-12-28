/**
 * The brief of an attempt that finds an unsettled predecessor's work
 * (ADR-0210), over a registered attempt in a real repository: which attempts
 * are told of it, that the call it prints takes the files back, and that red,
 * the work written back and green then prove I6.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { environmentFault } from "../../src/core/attempt-fault";
import { attemptBytesOf } from "../../src/core/attempt-bytes";
import { settleAttemptFault } from "../../src/core/implementation-application";
import { parseIsoInstant } from "../../src/core/implementation-completion";
import { redThenGreenScope } from "../../src/core/proof-obligations";
import { judgeRedThenGreen } from "../../src/core/red-then-green";
import { parseRunScope } from "../../src/core/run-scope";
import { pendingProofUnder } from "../../src/core/task-pending-proof";
import type { Evidence } from "../../src/machine/types";
import { renderTaskImplementationBrief } from "../../src/orchestration/implementation-brief";
import { captureNextAttemptBaseline, readyAttemptWorktree } from "../../src/orchestration/attempt-worktree-readiness";
import { StateManager } from "../../src/state-manager";
import type { Task, TaskGraph } from "../../src/types";
import { captureDeclaredArtifactBaseline } from "../../src/utils/declared-artifact-snapshot";
import { LOOM_PACKAGE_ROOT } from "../../src/utils/loom-package-root";
import { resolveBaseDirectory } from "../../src/utils/no-follow-fs";
import { ARMED_ARTIFACT, armedClaudeImplementation, rearmClaudeImplementation, type ArmedClaudeImplementation } from "../fixtures/claude-implementation-attempt";
import { classifiedFiles } from "../fixtures/classified-files";
import { git, write } from "../fixtures/git-repository";
import { frozenDocument } from "../fixtures/manifest-documents";
import { value } from "../fixtures/parse-result";
import { EMPTY_EPOCH } from "../fixtures/problem-report";

const TEST_FILE = "src/artifact.test.ts";
const CREATED = "src/created.ts";
const FILES = [TEST_FILE, ARMED_ARTIFACT, CREATED];
const AT_START = "export const value = 1;\n";
const FINISHED = "export const value = 2;\n";
const LEFT = "**Work an earlier attempt left";

const armed: ArmedClaudeImplementation[] = [];
afterEach(() => { for (const one of armed.splice(0).reverse()) one.dispose(); });

/** T1 registered in a real repository, owing I6 over a test file, a committed file and one it creates. */
async function arm(use: "on" | "off" = "off"): Promise<ArmedClaudeImplementation> {
  const one = await armedClaudeImplementation({
    label: "predecessor",
    fileList: FILES,
    verificationPolicy: { regression: { kind: "required" }, newTests: { kind: "required" } },
    seed: (graph) => {
      const verification_manifest = frozenDocument({ attemptWorktrees: { use, ignoredFiles: [] } });
      const scope = redThenGreenScope(verification_manifest, []);
      return { ...graph, verification_manifest, tasks: graph.tasks.map((task) => ({ ...task, status: "pending", proof: pendingProofUnder(task, scope), revalidation_required: undefined })) };
    },
  });
  armed.push(one);
  return one;
}

const managerOf = ({ statePath }: ArmedClaudeImplementation): StateManager => {
  const manager = StateManager.fromPath(statePath);
  if (manager === null) throw new Error("no graph");
  return manager;
};

const taskOf = (graph: TaskGraph): Task => {
  const [task] = graph.tasks;
  if (task === undefined) throw new Error("no Task");
  return task;
};

const rendered = ({ statePath }: ArmedClaudeImplementation) =>
  renderTaskImplementationBrief(statePath, LOOM_PACKAGE_ROOT, { taskId: "T1", operatorNotes: [] });

const briefOf = (one: ArmedClaudeImplementation): string => {
  const brief = rendered(one);
  if (!brief.ok) throw new Error(brief.error);
  return brief.value.prompt;
};

/** End the live attempt with an environment fault, which spends no semantic attempt. */
const block = (one: ArmedClaudeImplementation) => managerOf(one).update((state) => {
  const now = value(parseIsoInstant(new Date().toISOString(), "now"));
  const settled = settleAttemptFault(state, one.authority, now, environmentFault("transcript-unavailable", "no transcript"), EMPTY_EPOCH);
  if (settled.kind !== "applied") throw new Error(JSON.stringify(settled));
  return settled.state;
});

function finish(root: string): void {
  write(root, TEST_FILE, "test\n");
  write(root, ARMED_ARTIFACT, FINISHED);
  write(root, CREATED, "created\n");
}

describe("the brief of an attempt whose predecessor never settled the Task", () => {
  it("names the files that hold its work, for a reservation not yet reclaimed and for a blocked attempt", async () => {
    const one = await arm();
    finish(one.root);
    const named = `the bytes your Task started from: \`${ARMED_ARTIFACT}\`, \`${CREATED}\`.`;
    expect(briefOf(one)).toContain(named);
    await block(one);
    expect(briefOf(one)).toContain(named);
  });

  it("says nothing when the predecessor changed no implementation file", async () => {
    const one = await arm();
    write(one.root, TEST_FILE, "test\n");
    expect(briefOf(one)).toContain("**I6 red-then-green");
    expect(briefOf(one)).not.toContain(LEFT);
  });

  it("finds the work in the predecessor's own worktree, which the main tree does not hold", async () => {
    const one = await arm("on");
    const path = join(one.root, ".claude", "worktrees", "agent-1");
    git(one.root, ["worktree", "add", "--quiet", "--detach", path]);
    expect(readyAttemptWorktree({ graph: managerOf(one), authority: one.authority, directory: path, unconfinedReported: () => true })).toEqual({ ok: true, value: null });
    write(path, ARMED_ARTIFACT, FINISHED);
    await block(one);
    expect(readFileSync(join(one.root, ARMED_ARTIFACT), "utf8")).toBe(AT_START);
    expect(briefOf(one)).toContain(`the bytes your Task started from: \`${ARMED_ARTIFACT}\`.`);

    await rearmClaudeImplementation(one);
    const registered = taskOf(managerOf(one).load()).attempt_artifact_baseline;
    expect(registered).toEqual(captureDeclaredArtifactBaseline(resolveBaseDirectory(path), FILES));
  });

  it("is refused when those bytes cannot be read, as registration would refuse", async () => {
    const one = await arm();
    const outside = join(one.root, ".claude", "outside");
    renameSync(join(one.root, "src"), outside);
    symlinkSync(outside, join(one.root, "src"));
    expect(rendered(one)).toEqual({ ok: false, error: expect.stringMatching(/^cannot render Task T1's implementation brief: .*symlink/) });
  });
});

describe("the call that brief prints", () => {
  type Scope = ReturnType<typeof parseRunScope>;
  const run = (scope: Scope, failed: number): Evidence => ({
    kind: "TestRun", command: "run-tests", exit: failed,
    origin: { kind: "engine-run", repositoryRoot: "/r", manifestDigest: "m", scope },
    report: { total: 1, failed, source: "junit-xml", files: { kind: "recorded", results: [{ file: TEST_FILE, executed: 1, failed, skipped: 0, collectionError: false }] } },
  }) as unknown as Evidence;

  it("takes the files back, and red, the work written back and green then prove I6 in that attempt", async () => {
    const one = await arm();
    finish(one.root);
    await block(one);
    const [, command] = /with one Bash call: `(.*?)`\. It runs/.exec(briefOf(one)) ?? [];
    if (command === undefined) throw new Error("the brief prints no call");
    await rearmClaudeImplementation(one);
    const root = resolveBaseDirectory(one.root);
    const shown = (): Scope => parseRunScope({ kind: "steady", artifacts: captureDeclaredArtifactBaseline(root, FILES) });

    const finished = shown();
    execFileSync("bash", ["-c", command]);
    expect(readFileSync(join(one.root, ARMED_ARTIFACT), "utf8")).toBe(AT_START);
    expect(() => readFileSync(join(one.root, CREATED))).toThrow(/ENOENT/);
    expect(readFileSync(join(one.root, TEST_FILE), "utf8")).toBe("test\n");
    const restored = shown();

    const attempt = attemptBytesOf(taskOf(managerOf(one).load()));
    const judged = (events: readonly Evidence[]) => judgeRedThenGreen(
      events, classifiedFiles(FILES, { created: [CREATED] }), "/r", false, { kind: "engine-run", repositoryRoot: "/r", manifestDigest: "m", attempt },
    );
    const written = { kind: "FileWrite", path: `/r/${ARMED_ARTIFACT}` } as unknown as Evidence;
    expect(judged([run(restored, 1), written, run(finished, 0)])).toMatchObject({ kind: "shown", implementationWrite: ARMED_ARTIFACT });
    // What the brief says of a shell copy: the finished bytes are the attempt's own baseline, so nothing shows a write.
    expect(judged([run(restored, 1), run(finished, 0)])).toEqual({ kind: "unproven", gap: { kind: "implementation-write-missing" } });
  });
});

describe("captureNextAttemptBaseline", () => {
  it("reads a Distill Task's files from the main tree although attempts have worktrees, and covers files the Task changed before", async () => {
    const one = await arm("on");
    rmSync(join(one.root, ".git"), { recursive: true });
    const graph = managerOf(one).load();
    const root = resolveBaseDirectory(one.root);
    const task: Task = { ...taskOf(graph), file_list: [ARMED_ARTIFACT], files_modified: [ARMED_ARTIFACT, TEST_FILE] };
    const distill = { ...task, agent: "distill-agent" } as Task;
    expect(captureNextAttemptBaseline(root, one.statePath, graph, distill).map(({ artifact }) => artifact)).toEqual([ARMED_ARTIFACT, TEST_FILE]);
    // An authored Task's come from the tree its predecessor left, which cannot be told without Git.
    expect(() => captureNextAttemptBaseline(root, one.statePath, graph, task)).toThrow("the protected TaskGraph's repository root is unavailable");
    expect(captureNextAttemptBaseline(root, one.statePath, {}, task)).toHaveLength(2);
  });
});
