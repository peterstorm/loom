import { sha256Hex } from "../../src/core/digest";
import { parseArtifactDigest, type ArtifactDigest } from "../../src/core/orchestration-contract";
import type { AcceptanceReportFacts, FrozenPathObservation } from "../../src/core/acceptance-contract";
import { parseTestcaseName, type ReportTestcaseOutcome } from "../../src/core/structured-test-report";

/** A sha256 digest of one repeated hex character, minted by the real parser. */
export function digest(fill: string): ArtifactDigest {
  const parsed = parseArtifactDigest(fill.repeat(64));
  if (!parsed.ok) throw new Error(`fixture digest '${fill}' must parse`);
  return parsed.value;
}

/** The sha256 digest of some text, as the engine hashes file bytes. */
export function contentDigest(text: string): ArtifactDigest {
  const parsed = parseArtifactDigest(sha256Hex(text));
  if (!parsed.ok) throw new Error("content digest must parse");
  return parsed.value;
}

/** One check's facts: each named test of the acceptance file with its outcome, and no other failure. */
export const projectedFacts = (file: string, outcomes: Readonly<Record<string, ReportTestcaseOutcome>>, checkId = "project:verify"): AcceptanceReportFacts => ({
  kind: "projected", checkId, reportDigest: digest("c"), otherFailures: 0,
  testcases: Object.entries(outcomes).map(([raw, outcome]) => {
    const name = parseTestcaseName(raw);
    if (name === null) throw new Error("a fixture test needs a name");
    return { file, name, outcome, failureType: outcome === "failed" ? "AssertionError" : null, collectionError: false };
  }),
});

/** A frozen path the shell read and digested. */
export const seen = (sha256: ArtifactDigest, text = ""): FrozenPathObservation => ({ kind: "digest", sha256, text });
