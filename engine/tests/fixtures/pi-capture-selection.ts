import { selectCanonicalPayload, type IngestionSelection } from "../../src/core/emission-ingestion";
import { observeEmissionCalls } from "../../src/core/emission-observation";
import type { IssuedEmissionBinding } from "../../src/core/emission-tool";
import { finalMessageCandidates, type CaptureObservation } from "../../src/orchestration/harness-capture-runtime";
import { piEmissionCaptureObservation } from "../../../pi/review-capture";

/**
 * What the capture runtime selects from a settled Pi transcript: the adapter's
 * observation, folded as `captureSelectedEmission` folds it under emission
 * authority. A transcript the adapter refuses outright stays that refusal.
 */
export function piCaptureSelection(
  messages: unknown,
  issued: IssuedEmissionBinding,
): IngestionSelection | Exclude<CaptureObservation, { kind: "emission-observed" }> {
  const observed = piEmissionCaptureObservation(messages, issued);
  return observed.kind === "emission-observed"
    ? selectCanonicalPayload(issued, observeEmissionCalls(observed.frames), finalMessageCandidates(observed.finalMessage))
    : observed;
}
