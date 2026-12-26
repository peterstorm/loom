/**
 * The revision's collection question over a real Git repository and a real
 * runner process (loom#376, ADR-0184): what the runner loads as the repository
 * is, and over the stubs the revised types describe.
 */
import { execFileSync } from "node:child_process";
import { renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { probeRevision } from "../../src/orchestration/revision-collection-probe";
import type { TaskGraph } from "../../src/types";
import { parseCanonicalRepositoryRoot } from "../../src/utils/workspace-digest";
import { LOADING_ACCEPTANCE_RUNNER, LOADING_RUNNER } from "../fixtures/loading-runner";
import { value } from "../fixtures/parse-result";
import { canonicalSkeletonOf, cleanupSkeletonRepos, PATHS, seededRecord, skeletonRepo, TS_CONTRACT, TS_TYPES_TEXT } from "../fixtures/skeleton-repo";
import { protectedGraphFixture } from "../fixtures/task-lifecycle";
import { mutationManifest } from "../fixtures/task-mutation";

afterEach(cleanupSkeletonRepos);

const imports = (names: string, from: string) => `import { ${names} } from "${from}";\n`;
const PRICE_ONLY = 'export const priceOrder = () => ({ cents: 0 });\n';

/** The skeleton fixture with the loading runner; its claimant has written `priceOrder` and not yet `parseOrder`. */
function revised(test: string, files: Readonly<Record<string, string>> = {}) {
  const repo = skeletonRepo({ skeletons: [seededRecord(PATHS.tsPricing, canonicalSkeletonOf(PATHS.tsPricing))] });
  const contents = { "loading-runner.mjs": LOADING_RUNNER, [PATHS.tsPricing]: PRICE_ONLY, "tests/audit.acceptance.test.ts": "export {};\n",
    "tests/order/existing.test.ts": "export {};\n", [TS_CONTRACT.acceptance]: test, ...files };
  for (const [path, text] of Object.entries(contents)) repo.write(path, text);
  return repo;
}

const RUNNER = mutationManifest({ acceptanceRunner: LOADING_ACCEPTANCE_RUNNER });

function probe(repo: ReturnType<typeof revised>, contract: string = TS_CONTRACT.id, manifest = RUNNER) {
  const graph: TaskGraph = { ...protectedGraphFixture(repo.rawState()), verification_manifest: manifest };
  return probeRevision(value(parseCanonicalRepositoryRoot(repo.root)), graph, contract);
}

const git = (root: string, ...args: readonly string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });

describe("probeRevision", { timeout: 60_000 }, () => {
  it("accepts tests that load as the repository is, without a stub", async () => {
    expect(await probe(revised(imports("priceOrder", "../src/order/pricing")))).toEqual({ kind: "loads" });
  });

  it.each([["one report per file", {}], ["a whole build", { whole: "" }]])("accepts tests that use what a claimant has yet to write (%s), and leaves the repository as it was", async (_, files) => {
    const repo = revised(imports("priceOrder, parseOrder", "../src/order/pricing") + imports("quote", "../src/order/quotes"), files);
    const before = git(repo.root, "status", "--porcelain");
    expect(await probe(repo)).toEqual({ kind: "loads" });
    expect(repo.read(PATHS.tsPricing)).toBe(PRICE_ONLY);
    expect(repo.read(PATHS.tsQuotes)).toBeNull();
    expect(git(repo.root, "status", "--porcelain")).toBe(before);
    expect(git(repo.root, "worktree", "list").trim().split("\n")).toHaveLength(1);
  });

  it("refuses tests that use what their own contract does not describe", async () => {
    expect(await probe(revised(imports("refundOrder", "../src/order/pricing")))).toEqual({ kind: "broken",
      faults: [`'${TS_CONTRACT.acceptance}' does not load: Error: refundOrder is not exported by ${PATHS.tsPricing}`] });
  });

  it("leaves a bound file someone else wrote in place", async () => {
    expect(await probe(revised(imports("quoteOrder", "../src/order/legacy"), { [PATHS.tsLegacy]: "export {};\n" })))
      .toMatchObject({ kind: "broken", faults: [expect.stringContaining(`quoteOrder is not exported by ${PATHS.tsLegacy}`)] });
  });

  it("blames the tests for a build's silence when it reports without them, and never when it stays silent", async () => {
    const test = imports("refundOrder", "../src/order/pricing");
    expect(await probe(revised(test, { whole: "" }))).toEqual({ kind: "broken", faults: [expect.stringContaining("stderr ends: refundOrder is not exported by")] });
    expect(await probe(revised(test, { whole: "", "tests/order/other.test.ts": imports("gone", "./nowhere") })))
      .toEqual({ kind: "untold", reason: expect.stringContaining("without its acceptance tests the runner wrote no report") });
  });

  it("cannot tell without a runner, without the contract's stubs, or when a binding does not resolve", async () => {
    const test = imports("refundOrder", "../src/order/pricing");
    const reasonOf = async (...asked: Parameters<typeof probe>) => {
      const seen = await probe(...asked);
      return seen.kind === "untold" ? seen.reason : seen.kind;
    };
    expect(await reasonOf(revised(test), TS_CONTRACT.id, mutationManifest())).toBe("the project declares no acceptanceRunner");
    expect(await reasonOf(revised(test), "CT-9")).toBe("the TaskGraph holds no CT-9");
    expect(await reasonOf(revised("", { "tests/audit.acceptance.test.ts": imports("gone", "./nowhere") }), "CT-3")).toContain("the contract has no types file");
    const unresolved = await reasonOf(revised(test, { [TS_CONTRACT.types]: TS_TYPES_TEXT.replaceAll("ParseOrderFn", "ReadOrderFn") }));
    expect(unresolved).toContain("Loom cannot try it over stubs: ");
    expect(unresolved).toContain("ParseOrderFn");
  });

  it("cannot tell when a stub would be written through a link", async () => {
    const repo = revised(imports("parseOrder", "../src/order/pricing"));
    repo.remove("tests/order/existing.test.ts");
    renameSync(join(repo.root, "src/order"), join(repo.root, "src/real"));
    symlinkSync("real", join(repo.root, "src/order"));
    expect(await probe(repo)).toMatchObject({ kind: "untold" });
  });
});
