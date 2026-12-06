/**
 * The modified-file decision (ADR-0118), on its own: from an epoch's ledger,
 * the files the diff modified and the Task's `start_sha`, each file is either
 * compared by the first passing run that carries its comparison, or falls
 * back to source text with a typed reason. No verdict text is built here;
 * `new-test-observation.test.ts` pins how the verdict names each decision.
 */

import { describe, expect, it } from "vitest";
import type { GitSha } from "../../src/core/git-sha";
import { decideModifiedTestFiles, describeModifiedFileFallback, type ModifiedFileFallback } from "../../src/core/modified-test-file-decision";
import { modifiedDiffFiles } from "../../src/core/new-test-source-text";
import { compareArms, unobservedArm } from "../../src/core/testcase-comparison";
import type { Evidence } from "../../src/machine/types";
import { modifiedPatch } from "../fixtures/git-patch";
import { gitSha } from "../fixtures/git-sha";
import {
  arm,
  BASELINE_ROUTER,
  comparedRun,
  comparison,
  ENGINE,
  ENGINE_POLICY,
  EXISTING_TEST,
  JUPITER_ROUTER_XML,
  ROOT,
  ROUTER,
  routerXml,
  run,
  START_SHA,
  unreadableRun,
  write,
} from "../fixtures/modified-test-file";

const files = modifiedDiffFiles(modifiedPatch(EXISTING_TEST, "  void x() {}"));
const grown = arm("routesByTenant", "retries()[1]", "retries()[2]", "escalates");
const GROWN_XML = routerXml(["escalates", "passed"]);
const ledger = (events: readonly Evidence[]) => ({ events, repositoryRoot: ROOT, policy: ENGINE_POLICY });
const OTHER_SHA = gitSha("6".repeat(40));

describe("decideModifiedTestFiles: each modified file's decision and its typed fallback (ADR-0118)", () => {
  it("compares the file by the first passing run that carries its comparison, crediting what the run added", () => {
    const events = [run(JUPITER_ROUTER_XML, 0, ENGINE), comparedRun(GROWN_XML, [comparison(grown)])];
    expect(decideModifiedTestFiles(ledger(events), files, START_SHA)).toEqual([{
      kind: "run-compared",
      file: EXISTING_TEST,
      comparison: { newRan: [`${ROUTER}#escalates`], baselineRan: 3, currentRan: 4, growth: 1, credited: 1 },
    }]);
  });

  it("records a comparison that credits nothing as compared too: the run, not source text, decided the file", () => {
    const events = [comparedRun(JUPITER_ROUTER_XML, [comparison(BASELINE_ROUTER)])];
    const [decision] = decideModifiedTestFiles(ledger(events), files, START_SHA);
    expect(decision).toMatchObject({ kind: "run-compared", comparison: { credited: 0, newRan: [] } });
  });

  it("derives its credit only through compareArms", () => {
    const [decision] = decideModifiedTestFiles(ledger([comparedRun(GROWN_XML, [comparison(grown)])]), files, START_SHA);
    if (decision?.kind !== "run-compared" || grown.kind !== "observed" || BASELINE_ROUTER.kind !== "observed") throw new Error("compared");
    expect(decision.comparison).toEqual(compareArms(BASELINE_ROUTER.testcases, grown.testcases));
  });

  it("reads past a passing run whose comparisons are unreadable to a later one that carries the file's", () => {
    const events = [unreadableRun(JUPITER_ROUTER_XML), comparedRun(GROWN_XML, [comparison(grown)])];
    expect(decideModifiedTestFiles(ledger(events), files, START_SHA)).toMatchObject([{ kind: "run-compared", comparison: { credited: 1 } }]);
  });

  it.each<[string, readonly Evidence[], GitSha | null, ModifiedFileFallback]>([
    ["no trusted run passed it", [], START_SHA, { kind: "no-trusted-passing-run" }],
    ["only a run before the last write to it compared it",
      [comparedRun(GROWN_XML, [comparison(grown)]), write(`${ROOT}/${EXISTING_TEST}`)], START_SHA, { kind: "no-trusted-passing-run" }],
    ["a run passed it but compared nothing", [run(JUPITER_ROUTER_XML, 0, ENGINE)], START_SHA, { kind: "no-baseline-arm" }],
    ["a run passed it but compared another file only",
      [comparedRun(GROWN_XML, [comparison(grown, { file: "src/test/java/dk/acme/alert/OtherTest.java" })])], START_SHA, { kind: "no-baseline-arm" }],
    ["the only passing run's comparisons could not be read from the ledger", [unreadableRun(GROWN_XML)], START_SHA, { kind: "comparisons-unreadable" }],
    ["one passing run compared nothing and another's comparisons are unreadable",
      [run(JUPITER_ROUTER_XML, 0, ENGINE), unreadableRun(GROWN_XML)], START_SHA, { kind: "comparisons-unreadable" }],
    ["the Task records no start_sha", [comparedRun(GROWN_XML, [comparison(grown)])], null, { kind: "no-baseline-revision" }],
    ["the arm ran another revision", [comparedRun(GROWN_XML, [comparison(grown, { baselineRevision: OTHER_SHA })])],
      START_SHA, { kind: "baseline-revision-mismatch", revision: OTHER_SHA }],
    ["the baseline arm did not collect it", [comparedRun(GROWN_XML, [comparison(grown, { baseline: unobservedArm("not-collected") })])],
      START_SHA, { kind: "arm-unobserved", arm: "baseline", reason: "not-collected" }],
    ["the current arm reported no identities", [comparedRun(GROWN_XML, [comparison(unobservedArm("identities-unreported"))])],
      START_SHA, { kind: "arm-unobserved", arm: "current", reason: "identities-unreported" }],
  ])("falls back to source text when %s", (_label, events, revision, fallback) => {
    expect(decideModifiedTestFiles(ledger(events), files, revision)).toEqual([{ kind: "source-text", file: EXISTING_TEST, fallback }]);
  });

  it("falls back for every file without a ledger", () => {
    expect(decideModifiedTestFiles(null, files, START_SHA)).toEqual([{ kind: "source-text", file: EXISTING_TEST, fallback: { kind: "no-trusted-passing-run" } }]);
  });
});

describe("describeModifiedFileFallback: each fallback as a verdict names it", () => {
  it.each<[ModifiedFileFallback, string]>([
    [{ kind: "no-trusted-passing-run" }, "no trusted run passed it"],
    [{ kind: "no-baseline-arm" }, "no passing run ran its baseline"],
    [{ kind: "comparisons-unreadable" }, "a passing run's baseline comparisons could not be read from the ledger"],
    [{ kind: "no-baseline-revision" }, "the Task records no start_sha"],
    [{ kind: "baseline-revision-mismatch", revision: OTHER_SHA }, `its baseline arm ran ${OTHER_SHA}, not the Task's start_sha`],
    [{ kind: "arm-unobserved", arm: "baseline", reason: "run-failed" }, "its baseline arm did not finish with a report"],
    [{ kind: "arm-unobserved", arm: "current", reason: "over-budget" }, "its current arm reported more than 1000 testcases"],
  ])("names %j", (fallback, text) => {
    expect(describeModifiedFileFallback(fallback)).toBe(text);
  });
});
