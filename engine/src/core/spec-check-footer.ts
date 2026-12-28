/**
 * The spec-check footer's grammar, in one place: the markers and finding
 * prefixes the parser reads (`spec-check.ts`), the count the stop hook waits
 * for (`store-spec-check-findings.ts`), the names their refusals print, and the
 * sentences a request states them in (ADR-0214). All are built from these
 * constants, so a marker renamed here is renamed for every reader and writer
 * in the engine. Agent and skill documents still spell the markers out.
 *
 * Pure leaf: no imports, no I/O.
 */

/** Every single-valued marker of the footer, by what it carries. */
export const SPEC_CHECK_MARKERS = Object.freeze({
  wave: "SPEC_CHECK_WAVE",
  criticalCount: "SPEC_CHECK_CRITICAL_COUNT",
  highCount: "SPEC_CHECK_HIGH_COUNT",
  mediumCount: "SPEC_CHECK_MEDIUM_COUNT",
  verdict: "SPEC_CHECK_VERDICT",
  /** An operator's by-hand evidence only; no request asks an agent for it. */
  override: "SPEC_CHECK_OVERRIDE",
} as const);

/** Every severity a finding line can have, in the order the parser tries them. */
export const SPEC_FINDING_SEVERITIES = ["critical", "high", "medium"] as const;
export type SpecFindingSeverity = (typeof SPEC_FINDING_SEVERITIES)[number];

/** The finding-line prefix of each severity. */
export const SPEC_FINDING_PREFIXES = Object.freeze({
  critical: "CRITICAL:", high: "HIGH:", medium: "MEDIUM:",
} as const satisfies Record<SpecFindingSeverity, string>);

/** The verdict word an agent writes, by whether it reported a CRITICAL finding. */
export const SPEC_CHECK_VERDICT_WORDS = Object.freeze({ clean: "PASSED", critical: "BLOCKED" } as const);

const { wave, criticalCount, highCount, mediumCount, verdict } = SPEC_CHECK_MARKERS;
const { critical, high, medium } = SPEC_FINDING_PREFIXES;

/** The footer a spec-check's final message ends in. The parser reads finding
 *  lines only inside the WAVE…VERDICT block, so findings written above
 *  `SPEC_CHECK_WAVE` never count and the totals cannot match. */
export const SPEC_CHECK_FOOTER_FORMAT = [
  "Emit the spec-check footer in exactly this order:",
  `${wave}: <wave>`,
  `then every ${critical}, ${high} and ${medium} finding line,`,
  `then ${criticalCount}, ${highCount}, ${mediumCount} and ${verdict} last, each as NAME: value.`,
  `Finding lines above ${wave} are not read, and each count must equal its finding lines.`,
  `${verdict} is ${SPEC_CHECK_VERDICT_WORDS.clean} when ${criticalCount} is 0, else ${SPEC_CHECK_VERDICT_WORDS.critical}.`,
  `Begin each ${critical} line you add yourself with the FR-, AS- or OOS- id it is about.`,
].join("\n");
