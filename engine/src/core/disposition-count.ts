/**
 * How many `advisory_dispositions` records a Review Run's packets were
 * rendered over (ADR-0131): the run's `dispositions_seen`. The only mints of
 * `DispositionCount`. Pure.
 */

import type { AdvisoryDisposition } from "./advisory-disposition-shape";
import type { DispositionCount } from "./findings-shape";

const isCount = (raw: unknown): raw is number => typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 1;

/** A stored `dispositions_seen`, or null when `raw` is no positive safe integer. */
export const parseDispositionCount = (raw: unknown): DispositionCount | null =>
  isCount(raw) ? raw as DispositionCount : null;

/** The count a run installed over a TaskGraph's `advisory_dispositions` stamps, or null when there are none and the run carries no count. */
export const dispositionCountOf = (records: readonly AdvisoryDisposition[] | undefined): DispositionCount | null =>
  parseDispositionCount(records?.length ?? 0);
