/**
 * The parts of a v6 payload with whatever citations a test gives them, well
 * formed or not (ADR-0182): the suites that test the citations themselves
 * share these. A suite that only needs citations that hold uses `cited-review.ts`.
 */
import { REVIEWER_WIRE_CONTRACT_EXAMPLE_V6 } from "../../src/core/reviewer-contract";
import { present as found } from "./parse-result";

export const fixedV6 = (...fixedAt: readonly unknown[]) => ({ verdict: "resolved_by_remediation", reason: "Fixed.", fixedAt });
export const presentV6 = (...counterEvidence: readonly unknown[]) => ({ verdict: "still_present", reason: "Still there.", counterEvidence });

const CRITICAL = found("the v6 wire example's first finding", REVIEWER_WIRE_CONTRACT_EXAMPLE_V6.findings[0]);
const BASIS = found("its basis", CRITICAL.basis);

/** A critical in `src/a.ts` whose two references are the given citations. */
export const criticalV6 = (evidence: unknown, contract: unknown = { kind: "unanchored", source: "Task" }) => ({
  ...CRITICAL, file: "src/a.ts", line: 1,
  basis: { ...BASIS, evidence: { ...BASIS.evidence, reference: evidence }, violatedContract: { ...BASIS.violatedContract, reference: contract } },
});
