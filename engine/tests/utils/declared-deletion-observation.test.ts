/**
 * Which Declared Deletions are gone (loom#340, ADR-0134): observed with
 * lstat under the one absence rule, failing closed on any other refusal; and
 * a Task's files as a judged run reads them, only the observed-absent
 * deletions gone.
 */
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { declaredAsGone } from "../../src/core/declared-deletions";
import { classifyTaskFiles, ENGINE_DEFAULT_TEST_FILES } from "../../src/core/test-file-classification";
import { observeDeclaredDeletions, observeTaskFiles } from "../../src/utils/declared-deletion-observation";
import { declaredDeletionRoots } from "../fixtures/declared-deletion-roots";

const roots = declaredDeletionRoots("loom-declared-deletion-");
const KEPT = "src/kept.test.ts";
const GONE = "src/gone.test.ts";
/** root reads an unreadable directory anyway, so the fail-closed cases cannot be staged as root. */
const RUNS_AS_ROOT = process.getuid?.() === 0;

/** The observation's absent paths, as `ObservedAbsent` carries them. */
const absent = (...paths: readonly string[]) => ({ ok: true, absent: { kind: "observed-absent", paths } });

describe("observeDeclaredDeletions", () => {
  it("observes nothing when nothing is declared", () => {
    expect(observeDeclaredDeletions("/nonexistent-root", [])).toEqual(absent());
  });

  it("reads a declared path that is gone as absent, and one still on disk as present, in declaration order", () => {
    expect(observeDeclaredDeletions(roots.holding([KEPT]), [GONE, KEPT, "src/also-gone.ts"]))
      .toEqual(absent(GONE, "src/also-gone.ts"));
  });

  it("reads a path under a file (ENOTDIR) as absent", () => {
    expect(observeDeclaredDeletions(roots.holding([KEPT]), [`${KEPT}/inner.test.ts`])).toEqual(absent(`${KEPT}/inner.test.ts`));
  });

  it("reads a dangling symlink at a declared path as present: the link is still a tracked file", () => {
    const root = roots.holding([KEPT]);
    symlinkSync(join(root, "src/nowhere.ts"), join(root, "src/link.test.ts"));
    expect(observeDeclaredDeletions(root, ["src/link.test.ts"])).toEqual(absent());
  });

  it.skipIf(RUNS_AS_ROOT)("fails closed when a declared path cannot be observed, naming it", () => {
    const root = roots.holding([KEPT]);
    const observed = roots.whileUnreadable(join(root, "locked"), () => observeDeclaredDeletions(root, [GONE, "locked/old.test.ts"]));
    expect(observed).toMatchObject({ ok: false, error: expect.stringContaining("Declared Deletion locked/old.test.ts could not be observed") });
    expect(observed.ok ? "" : observed.error).toContain("EACCES");
  });
});

describe("observeTaskFiles: a Task's files as a judged run reads them", () => {
  const task = { file_list: ["src/kept.ts", KEPT, GONE], deleted_files: [KEPT, GONE] };

  it("reads as gone only the declarations observed absent: a declared file still on disk stays a test file", () => {
    expect(observeTaskFiles(roots.holding([KEPT]), task, ENGINE_DEFAULT_TEST_FILES)).toEqual({
      ok: true,
      classification: { testFiles: [KEPT], deletedTestFiles: [GONE], testSupportFiles: [], implementationFiles: ["src/kept.ts"], createdImplementationFiles: [] },
    });
  });

  it("differs from the instruction surfaces' reading exactly by the declarations still on disk", () => {
    const observed = observeTaskFiles(roots.holding([KEPT]), task, ENGINE_DEFAULT_TEST_FILES);
    const declared = classifyTaskFiles(task.file_list, ENGINE_DEFAULT_TEST_FILES, undefined, declaredAsGone(task));
    expect(declared.deletedTestFiles).toEqual([KEPT, GONE]);
    expect(observed.ok && observed.classification.testFiles).toEqual([KEPT]);
  });

  it("agrees with the declared reading once every declaration is gone", () => {
    expect(observeTaskFiles(roots.holding([]), task, ENGINE_DEFAULT_TEST_FILES)).toEqual({
      ok: true,
      classification: classifyTaskFiles(task.file_list, ENGINE_DEFAULT_TEST_FILES, undefined, declaredAsGone(task)),
    });
  });

  it.skipIf(RUNS_AS_ROOT)("classifies nothing when a declaration cannot be observed", () => {
    const root = roots.holding([]);
    const locked = { file_list: ["locked/old.test.ts", "src/kept.ts"], deleted_files: ["locked/old.test.ts"] };
    expect(roots.whileUnreadable(join(root, "locked"), () => observeTaskFiles(root, locked, ENGINE_DEFAULT_TEST_FILES)))
      .toEqual({ ok: false, error: expect.stringContaining("Declared Deletion locked/old.test.ts could not be observed") });
  });
});
