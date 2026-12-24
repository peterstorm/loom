/**
 * The receipt failure kind each ProofFailure mints (`proofFailureKind`). The
 * table is keyed by every ProofFailure kind, so a new failure in the union is
 * a compile error here until its receipt label is pinned.
 */
import { lintFindingOf } from "../../src/core/changed-file-lint";
import { describe, expect, it } from "vitest";
import { proofFailureKind } from "../../src/core/implementation-completion";
import { contractViolatedFailureKind, parseProofFailure, type ProofFailure } from "../../src/core/proof-obligations";

type Case = Readonly<{ failure: ProofFailure; label: string }>;

const VIOLATED: Extract<ProofFailure, { kind: "declared-artifact-contract-violated" }> = {
  kind: "declared-artifact-contract-violated",
  artifact: "src/order.ts",
  violations: [{ subject: "priceOrder", reason: "still-unimplemented", remedy: null }],
};

const CASES: { readonly [Kind in ProofFailure["kind"]]: Case } = {
  "task-not-completed": { failure: { kind: "task-not-completed" }, label: "proof:task-not-completed" },
  "changed-files-fail-lint": {
    failure: { kind: "changed-files-fail-lint", findings: [lintFindingOf({ path: "src/a.ts", line: 3, rule: "no-nested-ternary", text: "x", fixHint: "y" })], skew: null },
    label: 'proof:changed-files-fail-lint {"omitted":0,"shown":["src/a.ts:3 [no-nested-ternary] x — y"],"skew":null}',
  },
  "test-result-missing": { failure: { kind: "test-result-missing" }, label: "proof:test-result-missing" },
  "regression-tests-failed": {
    failure: { kind: "regression-tests-failed", provenance: "ledger" },
    label: "proof:regression-tests-failed",
  },
  "untrusted-regression-tests-failed": {
    failure: { kind: "untrusted-regression-tests-failed", label: "pi-structured" },
    label: "proof:untrusted-regression-tests-failed",
  },
  "untrusted-regression-pass": {
    failure: { kind: "untrusted-regression-pass", label: "pi-structured" },
    label: "proof:untrusted-regression-pass",
  },
  "new-tests-not-observed": { failure: { kind: "new-tests-not-observed" }, label: "proof:new-tests-not-observed" },
  "red-then-green-unproven": {
    failure: { kind: "red-then-green-unproven", gap: { kind: "red-missing", untrustedOnly: false } },
    label: "proof:red-then-green-unproven:red-missing",
  },
  "attempt-scope-drifted": { failure: { kind: "attempt-scope-drifted" }, label: "proof:attempt-scope-drifted" },
  "declared-artifact-not-changed": {
    failure: { kind: "declared-artifact-not-changed", artifact: "src/order.ts" },
    label: "proof:declared-artifact-not-changed",
  },
  "declared-artifact-contract-violated": {
    failure: VIOLATED,
    label: contractViolatedFailureKind(VIOLATED, 4_096),
  },
  "declared-artifact-drifted": {
    failure: { kind: "declared-artifact-drifted", artifact: "src/order.ts" },
    label: "proof:declared-artifact-drifted",
  },
  "test-files-not-changed": { failure: { kind: "test-files-not-changed" }, label: "proof:test-files-not-changed" },
  "implementation-files-changed": {
    failure: { kind: "implementation-files-changed", artifacts: ["src/order.ts"] },
    label: "proof:implementation-files-changed",
  },
  "implementation-changes-beyond-comments": {
    failure: { kind: "implementation-changes-beyond-comments", artifacts: ["lua/review.lua"] },
    label: "proof:implementation-changes-beyond-comments",
  },
  "test-files-pass-unproven": {
    failure: { kind: "test-files-pass-unproven", gap: { kind: "test-file-failed", run: { index: 3, command: "run" }, file: "src/order.test.ts", failed: 1 } },
    label: "proof:test-files-pass-unproven:test-file-failed",
  },
  "implementation-not-changed": { failure: { kind: "implementation-not-changed" }, label: "proof:implementation-not-changed" },
  "green-baseline-unproven": {
    failure: { kind: "green-baseline-unproven", gap: { kind: "green-missing", untrustedOnly: false } },
    label: "proof:green-baseline-unproven:green-missing",
  },
  "distill-baseline-unproven": {
    failure: { kind: "distill-baseline-unproven", gap: { kind: "baseline-red", run: { index: 0, command: "run" }, files: ["src/order.test.ts"] } },
    label: 'proof:distill-baseline-unproven:baseline-red {"omitted":0,"shown":["src/order.test.ts"]}',
  },
};

describe("proofFailureKind", () => {
  it.each(Object.entries(CASES))("mints the receipt label for %s", (_kind, { failure, label }) => {
    expect(proofFailureKind(failure)).toBe(label);
  });

  it.each(Object.entries(CASES))("reads a stored %s back", (_kind, { failure }) => {
    expect(parseProofFailure(JSON.parse(JSON.stringify(failure)))).toEqual({ ok: true, value: failure });
  });

  it("reads a test-files-pass failure back with the exit of the run it names, and refuses exit 0", () => {
    const failure = (exit: number) => ({ kind: "test-files-pass-unproven", gap: { kind: "runner-exit-nonzero", run: { index: 3, command: "run" }, exit } });
    expect(parseProofFailure(failure(2))).toEqual({ ok: true, value: failure(2) });
    expect(parseProofFailure(failure(0))).toMatchObject({ ok: false });
  });

  it("names an I6 failure by its unmet step", () => {
    expect(proofFailureKind({ kind: "red-then-green-unproven", gap: { kind: "ledger-unavailable" } }))
      .toBe("proof:red-then-green-unproven:ledger-unavailable");
  });

  it("names a green-baseline failure by its gap", () => {
    expect(proofFailureKind({ kind: "green-baseline-unproven", gap: { kind: "implementation-write-missing" } }))
      .toBe("proof:green-baseline-unproven:implementation-write-missing");
    expect(proofFailureKind({ kind: "green-baseline-unproven", gap: { kind: "ledger-unavailable" } }))
      .toBe("proof:green-baseline-unproven:ledger-unavailable");
  });

  it("names a distill-baseline failure with no failing file by its gap alone", () => {
    expect(proofFailureKind({ kind: "distill-baseline-unproven", gap: { kind: "baseline-not-rerun", files: [] } }))
      .toBe("proof:distill-baseline-unproven:baseline-not-rerun");
    expect(proofFailureKind({ kind: "distill-baseline-unproven", gap: { kind: "baseline-run-failed", run: { index: 0, command: "npx vitest run" }, exit: 1 } }))
      .toBe("proof:distill-baseline-unproven:baseline-run-failed");
    expect(proofFailureKind({ kind: "distill-baseline-unproven", gap: { kind: "ledger-unavailable" } }))
      .toBe("proof:distill-baseline-unproven:ledger-unavailable");
  });

  it("names a test-files-pass failure by its gap", () => {
    expect(proofFailureKind({ kind: "test-files-pass-unproven", gap: { kind: "run-missing", untrustedOnly: true } }))
      .toBe("proof:test-files-pass-unproven:run-missing");
  });

  it("carries a contract-violated failure's artifact and violations behind its label prefix", () => {
    expect(proofFailureKind(VIOLATED).startsWith("proof:declared-artifact-contract-violated ")).toBe(true);
    expect(proofFailureKind(VIOLATED)).toContain("src/order.ts");
  });
});
