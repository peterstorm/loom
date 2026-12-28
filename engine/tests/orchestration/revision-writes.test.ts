/**
 * What one Contract Revision wrote, and putting it back (ADR-0215), over the
 * skeleton fixture repository. The handler's tests drive the same module
 * through whole revisions; these are the cases a whole revision cannot reach.
 */
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createReviseContractHandler } from "../../src/handlers/helpers/revise-contract";
import { openRevisionWrites } from "../../src/orchestration/revision-writes";
import type { PatchedFile } from "../../src/core/contract-patch";
import { unifiedDiff } from "../../src/core/unified-diff";
import { StateManager } from "../../src/state-manager";
import { parseCanonicalRepositoryRoot } from "../../src/utils/workspace-digest";
import { productionSourcesMatching } from "../fixtures/brand-minting";
import { value } from "../fixtures/parse-result";
import { preparedNameCleanup as cleanup } from "../fixtures/prepared-name-cleanup";
import { canonicalSkeletonOf, cleanupSkeletonRepos, graphOf, JAVA_CONTRACT, JAVA_TYPES_WITH_CURRENCY, PATHS, seededRecord, skeletonRepo } from "../fixtures/skeleton-repo";

vi.mock("../../src/utils/no-follow-fs", async (importOriginal) =>
  (await import("../fixtures/prepared-name-cleanup")).failingPreparedCleanup(await importOriginal()));

afterEach(() => {
  cleanup.failure = null;
  vi.restoreAllMocks();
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
    writes.patch([{ ...file, holds: "patched" }]);
    expect(writes.pending()).toBe(false);
    writes.patch([file]);
    expect(writes.pending()).toBe(true);
    expect(writes.putBack()).toEqual([]);
    expect(writes.leftBehind()).toEqual([]);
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

  it("names each prepared file it could not remove, of a patch, a refresh and putting back, and still puts the files back", () => {
    const { repo, file, writes } = opened();
    const left = (path: string) => expect.stringMatching(new RegExp(`^${path}: written.*\\.loom-skeleton-.*EBUSY`));
    cleanup.failure = Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
    writes.patch([file]);
    expect(writes.leftBehind()).toEqual([left(file.path)]);
    expect(repo.read(file.path)).toBe(file.patched);
    expect(writes.refreshSkeletons(graphOf(repo), JAVA_CONTRACT.id).ok).toBe(true);
    expect(writes.leftBehind()).toEqual([left(file.path), left(PATHS.javaPricing)]);

    expect(writes.putBack()).toEqual([]);
    expect(repo.read(file.path)).toBe(file.frozen);
    expect(repo.read(PATHS.javaPricing)).toBe(canonicalSkeletonOf(PATHS.javaPricing));
    expect(writes.leftBehind()).toEqual([file.path, PATHS.javaPricing, PATHS.javaPricing, file.path].map(left));
  });

  it.each([["recorded", false], ["failed", true]])("has the handler name them when the revision is %s", async (_label, fails) => {
    const { repo, file } = opened();
    repo.commit("the skeleton");
    repo.write("fix.patch", unifiedDiff(file.path, file.frozen, file.patched));
    const printed = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const real = StateManager.prototype.updateAndReturn;
    vi.spyOn(StateManager.prototype, "updateAndReturn").mockImplementationOnce(function (this: StateManager, transform) {
      return real.call(this, (locked) => {
        cleanup.failure = Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
        const changed = transform(locked);
        cleanup.failure = null;
        if (fails) throw new Error("disk full");
        return changed;
      }) as never;
    });
    const handler = createReviseContractHandler(undefined, async () => ({ collection: { kind: "loads" }, leftover: null }));

    const result = await handler("", ["--contract", JAVA_CONTRACT.id, "--reason", "why", "--apply", join(repo.root, "fix.patch")]);

    const said = result.kind === "error" ? result.message : printed.mock.calls.map(([text]) => String(text)).join("");
    expect(result.kind, said).toBe(fails ? "error" : "passthrough");
    expect(said).toMatch(new RegExp(`${file.path}: written.*\\.loom-skeleton-.*EBUSY`));
    expect(said).toContain(PATHS.javaPricing);
    expect(repo.read(file.path)).toBe(fails ? file.frozen : file.patched);
  });

  it("is the only module that imports the writer of a frozen path", () => {
    expect(productionSourcesMatching(/import[^;]*\breplaceRevisedFile\b/)).toEqual(["src/orchestration/revision-writes.ts"]);
  });
});
