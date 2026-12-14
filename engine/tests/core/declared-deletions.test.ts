/**
 * Declared Deletions (loom#340, ADR-0134): the files a Task removes from the
 * repository, declared beside `file_list`. The decompose parse is pinned in
 * `decompose-payload.test.ts`; this file pins the stored field, the files a
 * Task keeps, and the tests-only reopening scope that leaves a deleted test
 * file out.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  declaredAsGone,
  declaredDeletions,
  deletedFilesField,
  parseStoredDeletedFiles,
  retainedFiles,
} from "../../src/core/declared-deletions";
import { classifyTestsOnlyScope, parseTestsOnlyScope, partitionsFileList } from "../../src/core/reopen-scope";
import { i6RunnerManifest } from "../fixtures/i6-runner-manifest";

const LABEL = "Task T38";

const path = fc.tuple(
  fc.stringMatching(/^[a-z]{1,6}(\/[a-z]{1,6}){0,2}$/),
  fc.constantFrom(".ts", ".test.ts", ".md"),
).map(([stem, suffix]) => `${stem}${suffix}`);
/** A file list and a subset of it, the subset in file_list order: a Task's declaration as it is stored. */
const listAndDeleted = fc.uniqueArray(path, { minLength: 1, maxLength: 8 })
  .chain((files) => fc.tuple(fc.constant(files), fc.subarray(files)));

describe("parseStoredDeletedFiles: the stored field is exactly what deletedFilesField writes", () => {
  it("round-trips every declaration through the field a Task record carries", () => {
    fc.assert(fc.property(listAndDeleted, ([fileList, deleted]) => {
      const field = deletedFilesField(deleted);
      expect(parseStoredDeletedFiles(field.deleted_files, fileList, LABEL)).toEqual({
        ok: true,
        value: deleted.length === 0 ? undefined : deleted,
      });
      expect(declaredDeletions(field)).toEqual(deleted);
    }));
  });

  it("writes no field for no deletion, so a Task that deletes nothing stores as it did before", () => {
    expect(deletedFilesField([])).toEqual({});
    expect(declaredDeletions({})).toEqual([]);
  });

  it.each<[string, unknown, string]>([
    ["an empty list", [], "must be a non-empty array of file_list paths when present"],
    ["a list that is no array", "src/a.test.ts", "must be a non-empty array of file_list paths when present"],
    ["a path that is no string", [7], "must be a non-empty array of file_list paths when present"],
    ["a path outside file_list", ["src/elsewhere.ts"], "names 'src/elsewhere.ts', which is not in file_list"],
    ["a path named twice", ["src/a.test.ts", "src/a.test.ts"], "must name each path once, in file_list order"],
    ["paths out of file_list order", ["src/b.ts", "src/a.test.ts"], "must name each path once, in file_list order"],
  ])("refuses %s, naming the Task", (_label, raw, problem) => {
    expect(parseStoredDeletedFiles(raw, ["src/a.test.ts", "src/b.ts"], LABEL)).toEqual({
      ok: false,
      error: `${LABEL}: deleted_files ${problem}`,
    });
  });
});

describe("retainedFiles: the declared files a Task keeps", () => {
  it("is file_list less its deletions, in file_list order, and the two together are file_list", () => {
    fc.assert(fc.property(listAndDeleted, ([fileList, deleted]) => {
      const kept = retainedFiles(fileList, deleted);
      expect(kept.every((file) => !deleted.includes(file))).toBe(true);
      expect(kept.length + deleted.length).toBe(fileList.length);
      expect(fileList.filter((file) => kept.includes(file))).toEqual(kept);
    }));
  });

  it("is idempotent: keeping the kept files again keeps them all", () => {
    fc.assert(fc.property(listAndDeleted, ([fileList, deleted]) => {
      const kept = retainedFiles(fileList, deleted);
      expect(retainedFiles(kept, deleted)).toEqual(kept);
    }));
  });
});

describe("the tests-only scope leaves a deleted test file out, and keeps a deleted implementation file off limits", () => {
  const isTest = (file: string): boolean => file.endsWith(".test.ts");

  it("classifies a scope the State File parser reads back, and that partitions file_list less its deleted test files", () => {
    fc.assert(fc.property(listAndDeleted, ([fileList, deleted]) => {
      const scope = classifyTestsOnlyScope(fileList, i6RunnerManifest(), 0, declaredAsGone({ deleted_files: deleted }));
      const liveTests = fileList.filter((file) => isTest(file) && !deleted.includes(file));
      if (liveTests.length === 0) {
        expect(scope).toEqual({ ok: false, error: { kind: "no-test-files" } });
        return;
      }
      if (!scope.ok) throw new Error(`expected a scope, got ${scope.error.kind}`);
      expect(scope.value.testFiles).toEqual(liveTests);
      expect(scope.value.implementationFiles).toEqual(fileList.filter((file) => !isTest(file)));
      expect(partitionsFileList(scope.value.testFiles, scope.value.implementationFiles, { fileList, deleted, support: [] })).toBe(true);
      expect(parseTestsOnlyScope(JSON.parse(JSON.stringify(scope.value)), { fileList, deleted, support: [] })).toEqual({ ok: true, value: scope.value });
    }));
  });

  it("refuses a stored scope that still names a deleted test file", () => {
    const fileList = ["src/a.ts", "src/old.test.ts", "src/new.test.ts"];
    const stale = { testFiles: ["src/old.test.ts", "src/new.test.ts"], implementationFiles: ["src/a.ts"], reopening: 0 };
    expect(partitionsFileList(stale.testFiles, stale.implementationFiles, { fileList, deleted: ["src/old.test.ts"], support: [] })).toBe(false);
    expect(parseTestsOnlyScope(stale, { fileList, deleted: ["src/old.test.ts"], support: [] })).toMatchObject({ ok: false });
    expect(parseTestsOnlyScope(stale, { fileList, deleted: [], support: [] })).toMatchObject({ ok: true });
  });

  it("keeps a deleted implementation file among the implementation files", () => {
    expect(classifyTestsOnlyScope(["src/legacy.ts", "src/new.test.ts"], i6RunnerManifest(), 2, declaredAsGone({ deleted_files: ["src/legacy.ts"] }))).toEqual({
      ok: true,
      value: { testFiles: ["src/new.test.ts"], implementationFiles: ["src/legacy.ts"], reopening: 2 },
    });
  });
});
