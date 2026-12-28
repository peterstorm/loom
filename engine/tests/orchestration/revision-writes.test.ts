/**
 * What one Contract Revision wrote, and putting it back (ADR-0215), over the
 * skeleton fixture repository. The handler's tests drive the same module
 * through whole revisions; these are the cases a whole revision cannot reach.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { openRevisionWrites } from "../../src/orchestration/revision-writes";
import type { PatchedFile } from "../../src/core/contract-patch";
import { parseCanonicalRepositoryRoot } from "../../src/utils/workspace-digest";
import { value } from "../fixtures/parse-result";
import { preparedNameCleanup as cleanup } from "../fixtures/prepared-name-cleanup";
import { canonicalSkeletonOf, cleanupSkeletonRepos, graphOf, JAVA_CONTRACT, JAVA_TYPES_WITH_CURRENCY, PATHS, seededRecord, skeletonRepo } from "../fixtures/skeleton-repo";

vi.mock("../../src/utils/no-follow-fs", async (importOriginal) =>
  (await import("../fixtures/prepared-name-cleanup")).failingPreparedCleanup(await importOriginal()));

afterEach(() => {
  cleanup.failure = null;
  cleanupSkeletonRepos();
});

/** A repository whose one recorded skeleton is untouched, and the patch of its types file. */
function opened() {
  const repo = skeletonRepo({ skeletons: [seededRecord(PATHS.javaPricing, canonicalSkeletonOf(PATHS.javaPricing))] });
  repo.write(PATHS.javaPricing, canonicalSkeletonOf(PATHS.javaPricing));
  const frozen = repo.read(JAVA_CONTRACT.types) ?? "";
  const file: PatchedFile = { path: JAVA_CONTRACT.types, frozen, patched: JAVA_TYPES_WITH_CURRENCY, holds: "frozen" };
  return { repo, file, writes: openRevisionWrites(value(parseCanonicalRepositoryRoot(repo.root))) };
}

describe("openRevisionWrites", () => {
  it("has nothing to put back until it writes, nor after it put everything back", () => {
    const { repo, file, writes } = opened();
    expect(writes.pending()).toBe(false);
    expect(writes.patch([{ ...file, holds: "patched" }])).toEqual([]);
    expect(writes.pending()).toBe(false);
    expect(writes.patch([file])).toEqual([]);
    expect(writes.pending()).toBe(true);
    expect(writes.putBack()).toEqual([]);
    expect(writes.pending()).toBe(false);
    expect(repo.read(file.path)).toBe(file.frozen);
  });

  it("counts a skeleton only when its refresh changed the bytes", () => {
    const { repo, file, writes } = opened();
    // The types are as they were, so the skeleton is refreshed to the bytes it holds.
    const same = value(writes.refreshSkeletons(graphOf(repo), JAVA_CONTRACT.id));
    expect([...same.settlements.values()].map(({ kind }) => kind)).toEqual(["refreshed"]);
    expect(writes.pending()).toBe(false);

    repo.write(file.path, file.patched);
    expect(writes.refreshSkeletons(graphOf(repo), JAVA_CONTRACT.id).ok).toBe(true);
    expect(repo.read(PATHS.javaPricing)).not.toBe(canonicalSkeletonOf(PATHS.javaPricing));
    expect(writes.putBack()).toEqual([]);
    expect(repo.read(PATHS.javaPricing)).toBe(canonicalSkeletonOf(PATHS.javaPricing));
  });

  it("names a prepared file it could not remove, and still puts the file back", () => {
    const { repo, file, writes } = opened();
    cleanup.failure = Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
    expect(writes.patch([file])).toEqual([expect.stringMatching(new RegExp(`^${file.path}: .*\\.loom-skeleton-.*EBUSY`))]);
    expect(repo.read(file.path)).toBe(file.patched);
    expect(writes.putBack()).toEqual([]);
    expect(repo.read(file.path)).toBe(file.frozen);
  });
});
