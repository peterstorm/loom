/** A handover of a Problem Report for tests (ADR-0193), minted through its production parser. */
import { parseProblemReportHandover, type ProblemReportHandover, type ProblemReportRecord } from "../../src/core/problem-report-record";
import { labelledValue } from "./parse-result";

export const handoverOf = (record: ProblemReportRecord, taskId: string, reason = "its Wave owns the file"): ProblemReportHandover =>
  labelledValue("problem report handover", parseProblemReportHandover({ schemaVersion: 1, reportId: record.id, taskId, reason }, [record]));
