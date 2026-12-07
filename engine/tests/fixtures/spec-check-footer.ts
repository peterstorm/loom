/**
 * A well-formed spec-check footer, as the spec-check-invoker writes it: the
 * Wave marker, an optional override, one line per finding, each count derived
 * from those lines, then the verdict. A suite that needs a captured spec-check
 * to pass (or to block on its CRITICAL lines) builds it here, so adding a
 * marker to the footer contract is one edit, and no footer can carry a count
 * its own lines contradict. A suite that tests the footer parser itself keeps
 * its literal, deliberately malformed footers.
 */

export type SpecCheckFooterInput = Readonly<{
  /** The Wave marker's value; null leaves the marker out. Default 1. */
  wave?: number | null;
  critical?: readonly string[];
  high?: readonly string[];
  medium?: readonly string[];
  /** The `SPEC_CHECK_OVERRIDE:` reason, when the footer records one. */
  override?: string;
  /** Default: BLOCKED exactly when a CRITICAL line is present. */
  verdict?: "PASSED" | "BLOCKED";
}>;

export function specCheckFooter(input: SpecCheckFooterInput = {}): string {
  const { wave = 1, critical = [], high = [], medium = [], override } = input;
  const verdict = input.verdict ?? (critical.length > 0 ? "BLOCKED" : "PASSED");
  return [
    ...(wave === null ? [] : [`SPEC_CHECK_WAVE: ${wave}`]),
    ...(override === undefined ? [] : [`SPEC_CHECK_OVERRIDE: ${override}`]),
    ...critical.map((claim) => `CRITICAL: ${claim}`),
    ...high.map((claim) => `HIGH: ${claim}`),
    ...medium.map((claim) => `MEDIUM: ${claim}`),
    `SPEC_CHECK_CRITICAL_COUNT: ${critical.length}`,
    `SPEC_CHECK_HIGH_COUNT: ${high.length}`,
    `SPEC_CHECK_MEDIUM_COUNT: ${medium.length}`,
    `SPEC_CHECK_VERDICT: ${verdict}`,
  ].join("\n");
}
