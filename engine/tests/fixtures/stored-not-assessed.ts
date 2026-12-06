/**
 * A stored `not_assessed` record, as an engine before ADR-0128 wrote it for an
 * omitted prior (ADR-0110). The engine no longer mints one; history is read
 * back through the stored-ledger parse, so a test obtains the record the same
 * way stored evidence does.
 */
import { parseCompletedLedgerEntry } from "../../src/core/prior-assessment-ledger";
import { NOT_ASSESSED_REASON, type NotAssessedPriorFinding } from "../../src/types";

export function storedNotAssessed(findingId: string): NotAssessedPriorFinding {
  const entry = parseCompletedLedgerEntry({ finding_id: findingId, verdict: "not_assessed", reason: NOT_ASSESSED_REASON });
  if (entry === null || entry.verdict !== "not_assessed") throw new Error(`stored not_assessed record for ${findingId} did not parse`);
  return entry;
}
