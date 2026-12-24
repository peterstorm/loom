import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { afterEach, describe, expect, it } from "vitest";
import { createImplementationAttemptAuthority } from "../../../src/core/implementation-completion";
import { derivePendingTaskProof } from "../../../src/core/proof-obligations";
import { sha256Bytes } from "../../../src/core/digest";
import type { SkeletonRecord } from "../../../src/core/skeleton/types";
import {
  collectDiff,
  collectNewTestEvidence,
  observeTaskLocalCompletion,
  realDiffDepsAt,
  REAL_TASK_LOCAL_PORTS,
  type TaskLocalCompletionPorts,
} from "../../../src/handlers/helpers/task-local-completion";
import { captureDeclaredArtifactBaseline } from "../../../src/utils/declared-artifact-snapshot";
import { captureRepositoryChangeBaseline } from "../../../src/utils/repository-change-baseline";
import { taskFixture } from "../../fixtures/task-lifecycle";
import { readTestReportText, testRunSummary } from "../../../src/core/structured-test-report";
import { AGENT_COMMAND_EVIDENCE } from "../../../src/core/test-evidence-policy";
import { AGENT_COMMAND_ORIGIN } from "../../../src/machine/types";

const roots: string[] = [];

/** `seed` adds repository files to the seed commit, before the attempt's baselines. */
function repository(seed: Readonly<Record<string, string>> = {}) {
  const root = canonicalTempDir("loom-task-local-suite-");
  roots.push(root);
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  execFileSync("git", ["config", "user.email", "loom@example.test"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Loom Test"], { cwd: root });
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "sibling.ts"), "export const sibling = 1;\n");
  for (const [path, text] of Object.entries(seed)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "--quiet", "-m", "seed"], { cwd: root });
  const attemptBaseline = captureDeclaredArtifactBaseline(root, ["src/a.ts"]);
  const repositoryBaseline = captureRepositoryChangeBaseline(root);
  const created = createImplementationAttemptAuthority({
    taskId: "T1",
    wave: 1,
    semanticAttempt: 1,
    reservationId: "task-local-shell",
    headSha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
    reservedAt: "2026-08-24T00:00:00.000Z",
    taskScopeBaseline: attemptBaseline,
    dirtySetBaseline: repositoryBaseline,
  });
  if (!created.ok) throw new Error(created.error.errors.join("; "));
  const task = taskFixture({
    id: "T1",
    description: "observe",
    agent: "code-implementer-agent",
    wave: 1,
    status: "pending",
    depends_on: [],
    file_list: ["src/a.ts"],
    new_tests_required: false,
    proof: derivePendingTaskProof({ declaredArtifactExpectation: "changed", newTestsRequired: false, declaredArtifacts: ["src/a.ts"] }),
    artifact_baseline: attemptBaseline,
    attempt_artifact_baseline: attemptBaseline,
    attempt_repository_baseline: repositoryBaseline,
    repository_baseline: repositoryBaseline,
    active_implementation_attempt: created.value,
    reserved_at: created.value.reservedAt,
  });
  return { root, task, authority: created.value };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Task-local completion observation shell", () => {
  it("observes exact accepted Task bytes without running a Task command", () => {
    const fixture = repository();
    writeFileSync(join(fixture.root, "src/a.ts"), "export const a = 2;\n");
    const observed = observeTaskLocalCompletion({
      repositoryRoot: fixture.root,
      task: fixture.task,
      authority: fixture.authority,
      parserModifiedPaths: [join(fixture.root, "src/a.ts")],
      parserPathLabel: "test transcript paths",
      siblingOwnedPaths: [],
      engineSkeletons: [],
    });
    expect(observed.byteScope).toEqual({ kind: "accepted" });
    expect(observed.attributedAttemptChangedPaths).toEqual(["src/a.ts"]);
    expect(observed.cumulativeProofArtifactChanges).toEqual(["src/a.ts"]);
  });

  it("ignores an Agent write outside the repository instead of making bytes unobservable", () => {
    // Production regression: a lint-remediation Agent wrote a throwaway
    // tsconfig in its scratchpad, and the out-of-repository transcript path
    // settled the finished attempt infrastructure-blocked.
    const fixture = repository();
    const scratch = canonicalTempDir("loom-task-local-scratch-");
    roots.push(scratch);
    writeFileSync(join(fixture.root, "src/a.ts"), "export const a = 2;\n");
    writeFileSync(join(scratch, "tsconfig.json"), "{}\n");
    const observed = observeTaskLocalCompletion({
      repositoryRoot: fixture.root,
      task: fixture.task,
      authority: fixture.authority,
      parserModifiedPaths: [join(fixture.root, "src/a.ts"), join(scratch, "tsconfig.json")],
      parserPathLabel: "test transcript paths",
      siblingOwnedPaths: [],
      engineSkeletons: [],
    });
    expect(observed.byteScope).toEqual({ kind: "accepted" });
    expect(observed.attributedAttemptChangedPaths).toEqual(["src/a.ts"]);
  });

  // ADR-0116: a write the transcript spells through
  // a symlinked alias of the repository is the Task's write to that file,
  // not out-of-scope evidence and not an unsafe path.
  it("credits a write evidenced through a symlinked alias of the repository to the Task", () => {
    const fixture = repository();
    const aliasParent = canonicalTempDir("loom-task-local-alias-");
    roots.push(aliasParent);
    const alias = join(aliasParent, "repository");
    symlinkSync(fixture.root, alias, "dir");
    writeFileSync(join(fixture.root, "src/a.ts"), "export const a = 2;\n");
    const observed = observeTaskLocalCompletion({
      repositoryRoot: fixture.root,
      task: fixture.task,
      authority: fixture.authority,
      parserModifiedPaths: [join(alias, "src/a.ts")],
      parserPathLabel: "test transcript paths",
      siblingOwnedPaths: [],
      engineSkeletons: [],
    });
    expect(observed.byteScope).toEqual({ kind: "accepted" });
    expect(observed.attributedAttemptChangedPaths).toEqual(["src/a.ts"]);
  });

  it("keeps a foreign transcript path semantic even when it names an existing file", () => {
    const fixture = repository();
    const observed = observeTaskLocalCompletion({
      repositoryRoot: fixture.root,
      task: fixture.task,
      authority: fixture.authority,
      parserModifiedPaths: ["sibling.ts"],
      parserPathLabel: "test transcript paths",
      siblingOwnedPaths: [],
      engineSkeletons: [],
    });
    expect(observed.byteScope).toEqual({
      kind: "out-of-scope-writes",
      paths: ["sibling.ts"],
    });
  });

  it("does not conflate uncommitted sibling movement with Task invalidation", () => {
    const fixture = repository();
    writeFileSync(join(fixture.root, "sibling.ts"), "export const sibling = 2;\n");
    const observed = observeTaskLocalCompletion({
      repositoryRoot: fixture.root,
      task: fixture.task,
      authority: fixture.authority,
      parserModifiedPaths: [],
      parserPathLabel: "test transcript paths",
      siblingOwnedPaths: ["sibling.ts"],
      engineSkeletons: [],
    });
    expect(observed.byteScope).toEqual({ kind: "accepted" });
    expect(observed.attributedAttemptChangedPaths).toEqual([]);
    expect(observed.cumulativeProofArtifactChanges).toEqual([]);
    expect(observed.taskBytesChangedOrUnobservable).toBe(false);
    expect(observed.invalidationBytesChanged).toBe(false);
  });

  it("excludes the exact configured State File from Task attribution", () => {
    const fixture = repository();
    const statePath = join(fixture.root, ".custom", "state", "active_task_graph.json");
    mkdirSync(join(fixture.root, ".custom", "state"), { recursive: true });
    writeFileSync(statePath, "{\"revision\":1}\n");

    const observed = observeTaskLocalCompletion({
      repositoryRoot: fixture.root,
      task: fixture.task,
      authority: fixture.authority,
      parserModifiedPaths: [],
      parserPathLabel: "test transcript paths",
      siblingOwnedPaths: [],
      engineSkeletons: [],
      authoritativeStatePath: statePath,
    });

    expect(observed.byteScope).toEqual({ kind: "accepted" });
    expect(observed.attributedAttemptChangedPaths).toEqual([]);
  });

  it("excludes a State File at a canonical location that is not the one in use: no worktree received it", () => {
    const fixture = repository();
    for (const directory of [".custom/state", ".pi/state"]) {
      mkdirSync(join(fixture.root, directory), { recursive: true });
      writeFileSync(join(fixture.root, directory, "active_task_graph.json"), "{\"revision\":1}\n");
    }

    const observed = observeTaskLocalCompletion({
      repositoryRoot: fixture.root, task: fixture.task, authority: fixture.authority,
      parserModifiedPaths: [], parserPathLabel: "test transcript paths", siblingOwnedPaths: [], engineSkeletons: [],
      authoritativeStatePath: join(fixture.root, ".custom", "state", "active_task_graph.json"),
    });

    expect(observed.byteScope).toEqual({ kind: "accepted" });
    expect(observed.attributedAttemptChangedPaths).toEqual([]);
  });

  it("keeps an unowned review-namespace write as out-of-scope evidence", () => {
    const fixture = repository();
    mkdirSync(join(fixture.root, ".claude", "reviews"), { recursive: true });
    writeFileSync(join(fixture.root, ".claude", "reviews", "forged-authority.json"), "{}\n");

    const observed = observeTaskLocalCompletion({
      repositoryRoot: fixture.root,
      task: fixture.task,
      authority: fixture.authority,
      parserModifiedPaths: [],
      parserPathLabel: "test transcript paths",
      siblingOwnedPaths: [],
      engineSkeletons: [],
      authoritativeStatePath: join(fixture.root, ".claude", "state", "active_task_graph.json"),
    });

    expect(observed.byteScope).toEqual({
      kind: "out-of-scope-writes",
      paths: [".claude/reviews/forged-authority.json"],
    });
  });

  it("blocks on an unowned foreign delta until its bytes return to the retained baseline", () => {
    const fixture = repository();
    const carriedTask = fixture.task;
    writeFileSync(join(fixture.root, "sibling.ts"), "export const sibling = 2;\n");
    const persistent = observeTaskLocalCompletion({
      repositoryRoot: fixture.root,
      task: carriedTask,
      authority: fixture.authority,
      parserModifiedPaths: [],
      parserPathLabel: "retry transcript paths",
      siblingOwnedPaths: [],
      engineSkeletons: [],
    });
    expect(persistent.byteScope).toEqual({
      kind: "out-of-scope-writes",
      paths: ["sibling.ts"],
    });

    writeFileSync(join(fixture.root, "sibling.ts"), "export const sibling = 1;\n");
    const repaired = observeTaskLocalCompletion({
      repositoryRoot: fixture.root,
      task: carriedTask,
      authority: fixture.authority,
      parserModifiedPaths: [],
      parserPathLabel: "retry transcript paths",
      siblingOwnedPaths: [],
      engineSkeletons: [],
    });
    expect(repaired.byteScope).toEqual({ kind: "accepted" });
    expect(repaired.attributedAttemptChangedPaths).toEqual([]);
    expect(repaired.unresolvedRepositoryPaths).toEqual([]);
  });

  it("makes the byte scope unavailable when a foreign path is committed after attempt registration", () => {
    const fixture = repository();
    writeFileSync(join(fixture.root, "sibling.ts"), "export const sibling = 2;\n");
    execFileSync("git", ["add", "sibling.ts"], { cwd: fixture.root });
    execFileSync("git", ["commit", "--quiet", "-m", "foreign concurrent commit"], { cwd: fixture.root });

    const observed = observeTaskLocalCompletion({
      repositoryRoot: fixture.root,
      task: fixture.task,
      authority: fixture.authority,
      parserModifiedPaths: [],
      parserPathLabel: "test transcript paths",
      siblingOwnedPaths: [],
      engineSkeletons: [],
    });

    expect(observed.byteScope).toMatchObject({
      kind: "observation-unavailable",
      fault: { party: "environment", kind: "byte-observation-unavailable", detail: expect.stringContaining("does not equal attempt authority") },
    });
    expect(observed.cumulativeProofArtifactChanges).toEqual([]);
    expect(observed.taskBytesChangedOrUnobservable).toBe(true);
    expect(observed.invalidationBytesChanged).toBe(true);
  });

  it("makes the byte scope unavailable when HEAD drifts across the bounded observations", () => {
    const fixture = repository();
    const observedHeads = [
      { ok: true as const, headSha: fixture.authority.headSha },
      { ok: true as const, headSha: "f".repeat(40) },
    ];
    const observed = observeTaskLocalCompletion({
      repositoryRoot: fixture.root,
      task: fixture.task,
      authority: fixture.authority,
      parserModifiedPaths: [],
      parserPathLabel: "test transcript paths",
      siblingOwnedPaths: [],
      engineSkeletons: [],
    }, {
      ...REAL_TASK_LOCAL_PORTS,
      observeHead: () => observedHeads.shift() ?? { ok: false, error: "unexpected extra HEAD read" },
    });
    expect(observed.byteScope).toMatchObject({
      kind: "observation-unavailable",
      fault: { party: "environment", kind: "byte-observation-unavailable", detail: expect.stringContaining("after Task-local observation") },
    });
  });

  it("makes the byte scope unavailable when exact HEAD cannot be read", () => {
    const fixture = repository();
    const observed = observeTaskLocalCompletion({
      repositoryRoot: fixture.root,
      task: fixture.task,
      authority: fixture.authority,
      parserModifiedPaths: [],
      parserPathLabel: "test transcript paths",
      siblingOwnedPaths: [],
      engineSkeletons: [],
    }, { ...REAL_TASK_LOCAL_PORTS, observeHead: () => ({ ok: false, error: "git object database unreadable" }) });
    expect(observed.byteScope).toMatchObject({
      kind: "observation-unavailable",
      fault: { party: "environment", kind: "byte-observation-unavailable", detail: expect.stringContaining("git object database unreadable") },
    });
  });

  it("observes a declared directory artifact created during the attempt", () => {
    // Production regression: a Task declaring a directory that did not exist at
    // dispatch settled infrastructure-blocked (EISDIR), and once readable every
    // write below the directory was classified out-of-scope.
    const root = canonicalTempDir("loom-task-local-directory-");
    roots.push(root);
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["config", "user.email", "loom@example.test"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Loom Test"], { cwd: root });
    mkdirSync(join(root, "scripts"));
    writeFileSync(join(root, "scripts/x.ts"), "export const x = 1;\n");
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "--quiet", "-m", "seed"], { cwd: root });
    const declared = ["scripts/x.ts", "calibration/dir"];
    const attemptBaseline = captureDeclaredArtifactBaseline(root, declared);
    expect(attemptBaseline[1]?.snapshot).toEqual({ kind: "missing" });
    const repositoryBaseline = captureRepositoryChangeBaseline(root);
    const created = createImplementationAttemptAuthority({
      taskId: "T13",
      wave: 1,
      semanticAttempt: 1,
      reservationId: "task-local-directory",
      headSha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
      reservedAt: "2026-08-24T00:00:00.000Z",
      taskScopeBaseline: attemptBaseline,
      dirtySetBaseline: repositoryBaseline,
    });
    if (!created.ok) throw new Error(created.error.errors.join("; "));
    const task = taskFixture({
      id: "T13",
      description: "calibration pilot",
      agent: "code-implementer-agent",
      wave: 1,
      status: "pending",
      depends_on: [],
      file_list: declared,
      new_tests_required: false,
      proof: derivePendingTaskProof({ declaredArtifactExpectation: "changed", newTestsRequired: false, declaredArtifacts: declared }),
      artifact_baseline: attemptBaseline,
      attempt_artifact_baseline: attemptBaseline,
      attempt_repository_baseline: repositoryBaseline,
      repository_baseline: repositoryBaseline,
      active_implementation_attempt: created.value,
      reserved_at: created.value.reservedAt,
    });

    mkdirSync(join(root, "calibration/dir/runs"), { recursive: true });
    writeFileSync(join(root, "calibration/dir/manifest.json"), "{}\n");
    writeFileSync(join(root, "calibration/dir/runs/pilot.jsonl"), "{\"ok\":true}\n");
    writeFileSync(join(root, "scripts/x.ts"), "export const x = 2;\n");

    const observed = observeTaskLocalCompletion({
      repositoryRoot: root,
      task,
      authority: created.value,
      parserModifiedPaths: [
        join(root, "calibration/dir/manifest.json"),
        join(root, "calibration/dir/runs/pilot.jsonl"),
        join(root, "scripts/x.ts"),
      ],
      parserPathLabel: "test transcript paths",
      siblingOwnedPaths: [],
      engineSkeletons: [],
    });

    expect(observed.byteScope).toEqual({ kind: "accepted" });
    expect(observed.attributedAttemptChangedPaths).toEqual(["calibration/dir", "scripts/x.ts"]);
    expect(observed.cumulativeProofArtifactChanges).toEqual(["calibration/dir", "scripts/x.ts"]);
    expect(observed.cumulativeModifiedPaths).toEqual(["calibration/dir", "scripts/x.ts"]);
    expect(observed.unresolvedRepositoryPaths).toEqual([]);
  });

  it("proves a declared tracked symlink changed when the Task deletes it, never reading its target (ADR-0141)", () => {
    const root = canonicalTempDir("loom-task-local-leaf-symlink-");
    const outside = canonicalTempDir("loom-task-local-leaf-target-");
    roots.push(root, outside);
    mkdirSync(join(outside, "coach"));
    writeFileSync(join(outside, "coach", "SKILL.md"), "outside\n");
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["config", "user.email", "loom@example.test"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Loom Test"], { cwd: root });
    mkdirSync(join(root, "skills"));
    symlinkSync(join(outside, "coach"), join(root, "skills", "coach"));
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "--quiet", "-m", "seed"], { cwd: root });
    const declared = ["skills/coach"];
    const attemptBaseline = captureDeclaredArtifactBaseline(root, declared);
    expect(attemptBaseline[0]?.snapshot).toEqual({ kind: "symlink", digest: sha256Bytes(Buffer.from(join(outside, "coach"))) });
    const repositoryBaseline = captureRepositoryChangeBaseline(root);
    const created = createImplementationAttemptAuthority({
      taskId: "T9",
      wave: 1,
      semanticAttempt: 1,
      reservationId: "task-local-leaf-symlink",
      headSha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
      reservedAt: "2026-08-24T00:00:00.000Z",
      taskScopeBaseline: attemptBaseline,
      dirtySetBaseline: repositoryBaseline,
    });
    if (!created.ok) throw new Error(created.error.errors.join("; "));
    const task = taskFixture({
      id: "T9",
      description: "remove the coach skill link",
      agent: "code-implementer-agent",
      wave: 1,
      status: "pending",
      depends_on: [],
      file_list: declared,
      new_tests_required: false,
      proof: derivePendingTaskProof({ declaredArtifactExpectation: "changed", newTestsRequired: false, declaredArtifacts: declared }),
      artifact_baseline: attemptBaseline,
      attempt_artifact_baseline: attemptBaseline,
      attempt_repository_baseline: repositoryBaseline,
      repository_baseline: repositoryBaseline,
      active_implementation_attempt: created.value,
      reserved_at: created.value.reservedAt,
    });

    rmSync(join(root, "skills", "coach"));

    const observed = observeTaskLocalCompletion({
      repositoryRoot: root,
      task,
      authority: created.value,
      parserModifiedPaths: [join(root, "skills", "coach")],
      parserPathLabel: "test transcript paths",
      siblingOwnedPaths: [],
      engineSkeletons: [],
    });

    expect(observed.byteScope).toEqual({ kind: "accepted" });
    expect(observed.attributedAttemptChangedPaths).toEqual(["skills/coach"]);
    expect(observed.cumulativeProofArtifactChanges).toEqual(["skills/coach"]);
  });

  it.each([
    ["missing baseline", { attempt_artifact_baseline: undefined }],
    ["unsafe parser path", null],
  ])("maps %s uncertainty to infrastructure unavailable", (_name, mutation) => {
    const fixture = repository();
    const task = mutation === null ? fixture.task : taskFixture({ ...fixture.task, ...mutation });
    const observed = observeTaskLocalCompletion({
      repositoryRoot: fixture.root,
      task,
      authority: fixture.authority,
      parserModifiedPaths: mutation === null ? ["../escape.ts"] : [],
      parserPathLabel: "test transcript paths",
      siblingOwnedPaths: [],
      engineSkeletons: [],
    });
    expect(observed.byteScope).toMatchObject({ kind: "observation-unavailable" });
    expect(observed.taskBytesChangedOrUnobservable).toBe(true);
  });
});

describe("engine skeleton observation at the Task-local observation seam (FR-012)", () => {
  // Another Task's engine-written contract stub, outside this Task's scope:
  // only bytes still equal to the engine's record are subtracted from the
  // repository changes, so the digest observation decides out-of-scope.
  const STUB = "contracts/order-stub.ts";
  const ENGINE_BYTES = "export const priceOrder = () => {\n  throw new Error(\"unimplemented: priceOrder\");\n};\n";

  const engineRecord = (path: string): SkeletonRecord => ({
    path,
    contract: "CT-1",
    language: "typescript",
    origin: "contract-stub",
    engineSha256: sha256Bytes(Buffer.from(ENGINE_BYTES)),
    typesSha256: "0".repeat(64),
    stale: null,
  });

  const observeWith = (
    fixture: ReturnType<typeof repository>,
    records: readonly SkeletonRecord[],
    ports: TaskLocalCompletionPorts = REAL_TASK_LOCAL_PORTS,
  ) => observeTaskLocalCompletion({
    repositoryRoot: fixture.root,
    task: fixture.task,
    authority: fixture.authority,
    parserModifiedPaths: [],
    parserPathLabel: "test transcript paths",
    siblingOwnedPaths: [],
    engineSkeletons: records,
  }, ports);

  it("subtracts a recorded path whose regular file still holds the engine's bytes", () => {
    const fixture = repository();
    mkdirSync(join(fixture.root, "contracts"));
    writeFileSync(join(fixture.root, STUB), ENGINE_BYTES);

    const observed = observeWith(fixture, [engineRecord(STUB)]);

    expect(observed.byteScope).toEqual({ kind: "accepted" });
    expect(observed.attributedAttemptChangedPaths).toEqual([]);
    expect(observed.unresolvedRepositoryPaths).toEqual([]);
  });

  it.each([
    ["ENOENT: no file at the path", "contracts/never-written.ts"],
    ["ENOTDIR: a parent is a regular file", "sibling.ts/order-stub.ts"],
  ])("%s yields no digest and keeps the observation available", (_name, path) => {
    const fixture = repository();

    const observed = observeWith(fixture, [engineRecord(path)]);

    expect(observed.byteScope).toEqual({ kind: "accepted" });
    expect(observed.attributedAttemptChangedPaths).toEqual([]);
  });

  it("gives a deleted engine skeleton no digest, so its deletion stays an out-of-scope write", () => {
    const fixture = repository({ [STUB]: ENGINE_BYTES });
    rmSync(join(fixture.root, STUB));

    const observed = observeWith(fixture, [engineRecord(STUB)]);

    expect(observed.byteScope).toEqual({ kind: "out-of-scope-writes", paths: [STUB] });
  });

  it("gives a symlink no digest even when its target holds the engine's bytes, so it is never subtracted", () => {
    const fixture = repository();
    const outside = canonicalTempDir("loom-task-local-skeleton-target-");
    roots.push(outside);
    writeFileSync(join(outside, "order-stub.ts"), ENGINE_BYTES);
    mkdirSync(join(fixture.root, "contracts"));
    symlinkSync(join(outside, "order-stub.ts"), join(fixture.root, STUB));

    const observed = observeWith(fixture, [engineRecord(STUB)]);

    expect(observed.byteScope).toEqual({ kind: "out-of-scope-writes", paths: [STUB] });
  });

  // The leaf reader's own failure arms (an lstat or no-follow read failing
  // with anything but ENOENT/ENOTDIR), reported through the seam.
  it.each([
    ["the lstat fails", "cannot observe it (EIO: i/o error, lstat)"],
    ["the no-follow read fails", "cannot read it without following a link (EIO: i/o error, read)"],
  ])("makes the observation unavailable when %s with any error but ENOENT or ENOTDIR", (_name, error) => {
    const fixture = repository();
    mkdirSync(join(fixture.root, "contracts"));
    writeFileSync(join(fixture.root, STUB), ENGINE_BYTES);
    const readPaths: string[] = [];

    const observed = observeWith(fixture, [engineRecord(STUB)], {
      ...REAL_TASK_LOCAL_PORTS,
      readSkeletonLeaf: (_realRoot, path) => {
        readPaths.push(path);
        return { ok: false, error };
      },
    });

    expect(readPaths).toEqual([STUB]);
    expect(observed.byteScope).toMatchObject({
      kind: "observation-unavailable",
      fault: { party: "environment", kind: "byte-observation-unavailable", detail: expect.stringContaining(`engine skeleton ${STUB}: ${error}`) },
    });
    expect(observed.taskBytesChangedOrUnobservable).toBe(true);
  });
});

describe("New-test evidence below a declared directory artifact", () => {
  const PILOT_TEST = [
    'import { expect, it } from "vitest";',
    'it("records the pilot decision", () => {',
    "  expect(1 + 1).toBe(2);",
    "});",
    "",
  ].join("\n");

  function seededRepository(): Readonly<{ root: string; head: string }> {
    const root = canonicalTempDir("loom-new-test-directory-");
    roots.push(root);
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["config", "user.email", "loom@example.test"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Loom Test"], { cwd: root });
    mkdirSync(join(root, "engine/tests"), { recursive: true });
    writeFileSync(join(root, "engine/tests/existing.test.ts"), "export {};\n");
    writeFileSync(join(root, ".gitignore"), "calibration/pilot/cache/\n");
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "--quiet", "-m", "seed"], { cwd: root });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    return { root, head };
  }

  it("proves a new test written inside an untracked directory artifact", () => {
    // Production regression: T13 declared calibration/grammar-constrained-decoding.
    // Cumulative attribution names the directory, and `git diff --no-index` on it
    // failed, so a finished attempt settled infrastructure-blocked.
    const { root, head } = seededRepository();
    mkdirSync(join(root, "calibration/pilot/cache"), { recursive: true });
    writeFileSync(join(root, "calibration/pilot/pilot.test.ts"), PILOT_TEST);
    writeFileSync(join(root, "calibration/pilot/cache/stale.test.ts"), PILOT_TEST);

    const evidence = collectNewTestEvidence(
      ["calibration/pilot"],
      { kind: "required" },
      head,
      realDiffDepsAt(root),
    );

    expect(evidence).toEqual({
      ok: true,
      value: { kind: "written", written: true, evidence: "1 new test methods, 1 assertions (ts: 1 it/test)" },
    });
    const observed = collectDiff(["calibration/pilot"], realDiffDepsAt(root), head);
    expect(observed.ok && observed.value.includes("calibration/pilot/cache/")).toBe(false);
  });

  it("proves a new untracked test inside an already-tracked directory artifact", () => {
    const { root, head } = seededRepository();
    writeFileSync(join(root, "engine/tests/added.test.ts"), PILOT_TEST);

    const evidence = collectNewTestEvidence(
      ["engine/tests"],
      { kind: "required" },
      head,
      realDiffDepsAt(root),
    );

    expect(evidence).toMatchObject({ ok: true, value: { kind: "written", written: true } });
  });
});

describe("New-test evidence for a Java Task over a real repository (loom#281, ADR-0112)", () => {
  const SUPPORT = "src/test/java/dk/acme/support/FastTest.java";
  const ROUTER_TEST = "src/test/java/dk/acme/alert/AlertRouterTest.java";
  const WINDOW_TEST = "src/test/java/dk/acme/alert/AlertWindowTest.java";

  const FAST_TEST = [
    "package dk.acme.support;",
    "",
    "import java.lang.annotation.*;",
    "import org.junit.jupiter.api.Tag;",
    "import org.junit.jupiter.api.Test;",
    "",
    "@Target({ElementType.METHOD, ElementType.ANNOTATION_TYPE})",
    "@Retention(RetentionPolicy.RUNTIME)",
    "@Tag(\"fast\")",
    "@Test",
    "public @interface FastTest {}",
    "",
  ].join("\n");

  const ROUTER_BEFORE = [
    "package dk.acme.alert;",
    "",
    "class AlertRouterTest {",
    "    @FastTest",
    "    void routesByTenant() {",
    "        assertThat(router.route(DK)).isEqualTo(EU);",
    "    }",
    "}",
    "",
  ].join("\n");

  /** T57's retry: jqwik `@Example` cases only, in a test class the Task creates. */
  const WINDOW_EXAMPLES = [
    "package dk.acme.alert;",
    "",
    "import net.jqwik.api.Example;",
    "",
    "class AlertWindowTest {",
    "    @Example",
    "    void oneSecondAfterTheWindowIsLate() {",
    "        assertThat(window.classify(Duration.ofMillis(1_000_4))).isEqualTo(LATE);",
    "    }",
    "}",
    "",
  ].join("\n");

  const SUREFIRE_WINDOW = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite version="3.0" name="AlertWindowTest" time="0.012" tests="1" errors="0" skipped="0" failures="0">
  <testcase name="oneSecondAfterTheWindowIsLate" classname="AlertWindowTest" time="0.004"/>
</testsuite>
`;

  function javaRepository(): Readonly<{ root: string; head: string }> {
    const root = canonicalTempDir("loom-new-test-java-");
    roots.push(root);
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["config", "user.email", "loom@example.test"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Loom Test"], { cwd: root });
    for (const [path, text] of [[SUPPORT, FAST_TEST], [ROUTER_TEST, ROUTER_BEFORE]] as const) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "--quiet", "-m", "seed"], { cwd: root });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    return { root, head };
  }

  it("resolves the repository's own meta-annotated @FastTest for a test added to an existing class", () => {
    const { root, head } = javaRepository();
    writeFileSync(join(root, ROUTER_TEST), ROUTER_BEFORE.replace(
      "}\n",
      "}\n\n    @FastTest\n    void routesUnknownTenantsToTheDefault() {\n        assertThat(router.route(XX)).isEqualTo(DEFAULT);\n    }\n",
    ));

    expect(collectNewTestEvidence([ROUTER_TEST], { kind: "required" }, head, realDiffDepsAt(root), null)).toEqual({
      ok: true,
      value: { kind: "written", written: true, evidence: "1 new test methods, 1 assertions (java: 1 test-defining annotations)" },
    });
  });

  it("reads a repository that declares no annotation type as no meta-annotation, not as a failure", () => {
    const { root, head } = javaRepository();
    execFileSync("git", ["rm", "--quiet", SUPPORT], { cwd: root });
    execFileSync("git", ["commit", "--quiet", "-m", "drop the support annotation"], { cwd: root });
    writeFileSync(join(root, ROUTER_TEST), ROUTER_BEFORE.replace(
      "}\n",
      "}\n\n    @FastTest\n    void routesUnknownTenantsToTheDefault() {\n        assertThat(router.route(XX)).isEqualTo(DEFAULT);\n    }\n",
    ));

    expect(collectNewTestEvidence([ROUTER_TEST], { kind: "required" }, head, realDiffDepsAt(root), null)).toEqual({
      ok: true,
      value: { kind: "not-written", written: false, evidence: "no test declarations found in modified files" },
    });
  });

  it.skipIf(process.getuid?.() === 0)("names an unreadable @FastTest declaration in the verdict instead of missing it silently (loom#287)", () => {
    const { root, head } = javaRepository();
    writeFileSync(join(root, ROUTER_TEST), ROUTER_BEFORE.replace(
      "}\n",
      "}\n\n    @FastTest\n    void routesUnknownTenantsToTheDefault() {\n        assertThat(router.route(XX)).isEqualTo(DEFAULT);\n    }\n",
    ));
    chmodSync(join(root, SUPPORT), 0o000);
    try {
      expect(collectNewTestEvidence([ROUTER_TEST], { kind: "required" }, head, realDiffDepsAt(root), null)).toEqual({
        ok: true,
        value: {
          kind: "not-written",
          written: false,
          evidence: "no test declarations found in modified files; annotation declarations left unread, so a test " +
            `annotation they declare is not counted: ${SUPPORT} (unreadable)`,
        },
      });
    } finally {
      chmodSync(join(root, SUPPORT), 0o644);
    }
  });

  it("decides a created jqwik class from its trusted Surefire run", () => {
    const { root, head } = javaRepository();
    writeFileSync(join(root, WINDOW_TEST), WINDOW_EXAMPLES);
    const report = testRunSummary(readTestReportText(SUREFIRE_WINDOW), "junit-xml");
    if (report === null) throw new Error("fixture must parse");

    const evidence = collectNewTestEvidence([WINDOW_TEST], { kind: "required" }, head, realDiffDepsAt(root), {
      events: [
        { kind: "FileWrite", path: join(root, WINDOW_TEST), via: "tool" },
        { kind: "TestRun", origin: AGENT_COMMAND_ORIGIN, command: "mvn -q test", exit: 0, report },
      ],
      repositoryRoot: root,
      policy: AGENT_COMMAND_EVIDENCE,
    });

    expect(evidence).toEqual({
      ok: true,
      value: {
        kind: "written",
        written: true,
        // The run decided the file, so its `@Example` line is not counted again from source text (ADR-0118).
        evidence: `1 new testcases ran and passed in a trusted run (${WINDOW_TEST}: 1), 1 assertions`,
      },
    });
  });
});
