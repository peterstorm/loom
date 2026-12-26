/**
 * The advisory obligations of a Task nothing was deferred or handed to and none
 * of whose advisories is recorded fixed (ADR-0131, ADR-0193): what a brief built for a Task with
 * no decided advisory reads.
 */
import type { TaskAdvisoryObligations } from "../../src/core/advisory-disposition";

export const NO_TASK_ADVISORIES: TaskAdvisoryObligations = Object.freeze({ deferred: [], fixed: [], reports: [] });
