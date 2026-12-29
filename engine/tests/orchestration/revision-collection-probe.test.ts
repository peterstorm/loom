/**
 * The revision's collection question over a real Git repository and a real
 * runner process (loom#376, ADR-0185): what the runner loads as the repository
 * is, and over the stubs the revised types describe.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { probeRevision } from "../../src/orchestration/revision-collection-probe";
import type { TaskGraph } from "../../src/types";
import { parseCanonicalRepositoryRoot } from "../../src/utils/workspace-digest";
import { LOADING_ACCEPTANCE_RUNNER, LOADING_RUNNER } from "../fixtures/loading-runner";
import { value } from "../fixtures/parse-result";
import { runnerWriting } from "../fixtures/second-toolchain";
import { canonicalSkeletonOf, cleanupSkeletonRepos, JAVA_CONTRACT, PATHS, seededRecord, skeletonRepo, TS_CONTRACT, TS_TYPES_TEXT } from "../fixtures/skeleton-repo";
import { protectedGraphFixture } from "../fixtures/task-lifecycle";
import { mutationManifest } from "../fixtures/task-mutation";

afterEach(cleanupSkeletonRepos);

const imports = (names: string, from: string) => `import { ${names} } from "${from}";\n`;
const PRICE_ONLY = 'export const priceOrder = () => ({ cents: 0 });\n';

/** The skeleton fixture with the loading runner; its claimant has written `priceOrder` and not yet `parseOrder`. */
function revised(test: string, files: Readonly<Record<string, string>> = {}, stubbed: readonly string[] = [PATHS.tsPricing]) {
  const repo = skeletonRepo({ skeletons: stubbed.map((path) => seededRecord(path, canonicalSkeletonOf(path))) });
  const contents = { "loading-runner.mjs": LOADING_RUNNER, [PATHS.tsPricing]: PRICE_ONLY, "tests/audit.acceptance.test.ts": "export {};\n",
    "tests/order/existing.test.ts": "export {};\n", [TS_CONTRACT.acceptance]: test, ...files };
  for (const [path, text] of Object.entries(contents)) repo.write(path, text);
  return repo;
}

const RUNNER = mutationManifest({ acceptanceRunner: LOADING_ACCEPTANCE_RUNNER });

/** The same runner in a manifest from before projects named their test files. */
const { testFiles: _unnamed, ...UNCLASSIFIED } = RUNNER;

function probeWhole(repo: ReturnType<typeof revised>, contract: string = TS_CONTRACT.id, manifest = RUNNER) {
  const graph: TaskGraph = { ...protectedGraphFixture(repo.rawState()), verification_manifest: manifest };
  return probeRevision(value(parseCanonicalRepositoryRoot(repo.root)), graph, contract);
}

/** The answer alone, of a probe that left nothing behind. */
async function probe(...asked: Parameters<typeof probeWhole>) {
  const { collection, leftover } = await probeWhole(...asked);
  expect(leftover).toBeNull();
  return collection;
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

  it("tries what a patch is about to write, and leaves the repository without it (ADR-0215)", async () => {
    const asked = (repo: ReturnType<typeof revised>, planned: Readonly<Record<string, string>>) => {
      const graph: TaskGraph = { ...protectedGraphFixture(repo.rawState()), verification_manifest: RUNNER };
      return probeRevision(value(parseCanonicalRepositoryRoot(repo.root)), graph, TS_CONTRACT.id, new Map(Object.entries(planned)));
    };
    const works = imports("priceOrder", "../src/order/pricing");
    const broken = imports("refundOrder", "../src/order/pricing");

    const repo = revised(broken);
    expect((await asked(repo, { [TS_CONTRACT.acceptance]: works })).collection).toEqual({ kind: "loads" });
    expect(repo.read(TS_CONTRACT.acceptance)).toBe(broken);
    expect((await asked(revised(works), { [TS_CONTRACT.acceptance]: broken })).collection).toMatchObject({ kind: "broken" });

    // The stubs come from the planned types too: these bind an alias the patch takes away.
    const untyped = await asked(revised(broken), { [TS_CONTRACT.types]: TS_TYPES_TEXT.replaceAll("ParseOrderFn", "ReadOrderFn") });
    expect(untyped.collection).toMatchObject({ kind: "untold", reason: expect.stringContaining("ParseOrderFn") });
  });

  it("cannot tell when a planned file would be written through a link", async () => {
    const repo = revised(imports("priceOrder", "../src/order/pricing"));
    const directory = dirname(TS_CONTRACT.acceptance);
    renameSync(join(repo.root, directory), join(repo.root, "real-tests"));
    symlinkSync(join(repo.root, "real-tests"), join(repo.root, directory));
    const graph: TaskGraph = { ...protectedGraphFixture(repo.rawState()), verification_manifest: RUNNER };
    const { collection } = await probeRevision(value(parseCanonicalRepositoryRoot(repo.root)), graph, TS_CONTRACT.id, new Map([[TS_CONTRACT.acceptance, ""]]));
    expect(collection).toEqual({ kind: "untold", reason: expect.stringContaining("is a symbolic link") });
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

  it("does not blame the tests for a build's silence when no other test shows that the runner works", async () => {
    const test = imports("refundOrder", "../src/order/pricing");
    const alone = revised(test, { whole: "" });
    alone.remove("tests/order/existing.test.ts");
    expect(await probe(alone)).toEqual({ kind: "untold", reason: expect.stringContaining("the repository holds no other test") });
    expect(await probe(revised(test, { whole: "", nameless: "" }))).toEqual({ kind: "untold", reason: expect.stringContaining("the runner names no other test either") });
  });

  it("keeps a refusal when the copy cannot be removed, and says where the copy is", async () => {
    const repo = revised(imports("refundOrder", "../src/order/pricing"), { stuck: "" });
    const { collection, leftover } = await probeWhole(repo);
    const copy = /removing (\S+) failed/.exec(leftover ?? "")?.[1] ?? "";
    try {
      expect(collection).toMatchObject({ kind: "broken", faults: [expect.stringContaining("refundOrder is not exported")] });
      expect(leftover).toContain("the isolated copy could not be removed");
      expect(existsSync(join(copy, "locked/in"))).toBe(true);
    } finally {
      if (copy !== "") {
        chmodSync(join(copy, "locked"), 0o700);
        rmSync(copy, { recursive: true, force: true });
      }
    }
  });

  it("cannot tell when every bound file is someone else's", async () => {
    const theirs = { [PATHS.tsQuotes]: "export {};\n", [PATHS.tsLegacy]: "export {};\n" };
    expect(await probe(revised(imports("parseOrder", "../src/order/pricing"), theirs, []))).toEqual({ kind: "untold",
      reason: expect.stringContaining("Loom cannot try it over stubs: the engine wrote no stub for it") });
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
    const untyped = revised(test);
    untyped.remove(TS_CONTRACT.types);
    expect(await reasonOf(untyped)).toContain(`Loom cannot try it over stubs: the frozen types file ${TS_CONTRACT.types} cannot be read`);
    const testless = revised(test);
    testless.remove(TS_CONTRACT.acceptance);
    expect(await reasonOf(testless)).toMatch(new RegExp(`Loom cannot try it over stubs: .*${TS_CONTRACT.acceptance}`));
  });

  it("cannot tell when the runner cannot name the tests, or Git cannot list the repository", async () => {
    const repo = revised(imports("priceOrder", "../src/order/pricing"));
    const elsewhere = mutationManifest({ acceptanceRunner: { ...LOADING_ACCEPTANCE_RUNNER, cwd: "src" } });
    expect(await probe(repo, TS_CONTRACT.id, elsewhere)).toEqual({ kind: "untold",
      reason: expect.stringContaining(`the runner could not run: acceptanceRunner.cwd src does not contain ${TS_CONTRACT.acceptance}`) });
    repo.write(".git/index", "not an index");
    expect(await probe(repo)).toEqual({ kind: "untold", reason: expect.stringContaining("cannot list the repository's files") });
  });

  it("takes for its control only what the project calls a test, and the engine's default names when it says nothing", async () => {
    const test = imports("refundOrder", "../src/order/pricing");
    const specs = mutationManifest({ acceptanceRunner: LOADING_ACCEPTANCE_RUNNER, testFileSuffixes: [".spec.ts"] });
    expect(await probe(revised(test, { whole: "" }), TS_CONTRACT.id, specs)).toEqual({ kind: "untold", reason: expect.stringContaining("holds no other test") });
    expect(await probe(revised(test, { whole: "" }), TS_CONTRACT.id, UNCLASSIFIED)).toMatchObject({ kind: "broken" });
  });

  it("takes no test of another toolchain for its control: the acceptance runner need not run it (ADR-0207)", async () => {
    const elsewhere = () => {
      const repo = revised(imports("refundOrder", "../src/order/pricing"), { whole: "", "scripts/a.test.ts": "export {};\n" });
      repo.remove("tests/order/existing.test.ts");
      return repo;
    };
    const mixed = mutationManifest({
      acceptanceRunner: LOADING_ACCEPTANCE_RUNNER,
      toolchains: [{ directory: "scripts", testFileSuffixes: [".test.ts"], affectedRunner: runnerWriting("bun", "scripts.xml") }],
    });
    expect(await probe(elsewhere(), TS_CONTRACT.id, mixed)).toEqual({ kind: "untold", reason: expect.stringContaining("the repository holds no other test") });
    // The same file is a control when the one toolchain owns it.
    expect(await probe(elsewhere())).toMatchObject({ kind: "broken" });
  });

  it("cannot tell when a stub would be written through a link", async () => {
    // The Java stubs have a directory of their own: linking it leaves the types file readable.
    const repo = revised("", { [JAVA_CONTRACT.acceptance]: imports("gone", "./nowhere") });
    const directory = dirname(PATHS.javaPricing);
    renameSync(join(repo.root, directory), join(repo.root, "real-pricing"));
    symlinkSync(join(repo.root, "real-pricing"), join(repo.root, directory));
    expect(await probe(repo, JAVA_CONTRACT.id)).toEqual({ kind: "untold", reason: expect.stringContaining(`${directory}, above ${PATHS.javaPricing}, is a symbolic link`) });
    expect(repo.read("real-pricing/Pricing.java")).toBeNull();
  });
});
