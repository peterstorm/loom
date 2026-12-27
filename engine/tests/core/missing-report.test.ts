/** What a missing report's diagnostic says: what stands at the path instead, and what to do (loom#240). */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  describeMissingReport,
  parseFoundInstead,
  REPORT_REMEDY,
  type CommandEnd,
  type FoundInstead,
  type MissingReport,
} from "../../src/core/missing-report";

const PATH = ".loom/completion-reports/verify.junit.xml";
const CLEAN: CommandEnd = { exitCode: 0, signal: null };

describe("a missing report", () => {
  it.each<[string, FoundInstead | undefined]>([
    [`nothing is at ${PATH}`, "nothing"],
    [`the file at ${PATH} is from before the run`, "stale-file"],
    [`what is at ${PATH} is not a regular file`, "not-a-file"],
    [`no new report is at ${PATH}`, undefined],
  ])("is described by what stands at its path: %s", (fact, found) => {
    const missing: MissingReport = { kind: "missing", path: PATH, ...(found === undefined ? {} : { found }) };
    expect(describeMissingReport(missing, CLEAN)).toBe(`${fact}; ${REPORT_REMEDY}`);
  });

  it.each<[CommandEnd, string]>([
    [{ exitCode: 2, signal: null }, "the command ended with exit code 2, and its own output explains it"],
    [{ exitCode: null, signal: "SIGKILL" }, "the command was ended by SIGKILL, and its own output explains it"],
    [{ exitCode: 0, signal: "SIGTERM" }, "the command was ended by SIGTERM, and its own output explains it"],
    [{ exitCode: null, signal: null }, "how the command ended was not observed"],
  ])("comes with no remedy for the path when the command did not exit 0: %j", (end, why) => {
    expect(describeMissingReport({ kind: "missing", path: PATH, found: "nothing" }, end)).toBe(`nothing is at ${PATH}; ${why}`);
  });

  it("cannot be a report that was produced", () => {
    const produced = { kind: "produced", path: PATH } as const;
    // @ts-expect-error a produced report has a path too, and is not missing
    const missing: MissingReport = produced;
    expect(missing.path).toBe(PATH);
  });

  it("comes with a remedy that names a section docs/verification.md has", () => {
    const section = /docs\/verification\.md, "([^"]+)"/u.exec(REPORT_REMEDY)?.[1];
    expect(REPORT_REMEDY).toContain("exactly that path, which counts from the repository root");
    expect(readFileSync(join(import.meta.dirname, "../../../docs/verification.md"), "utf8")).toContain(`\n### ${section}\n`);
  });
});

describe("what stood at the path, as recorded", () => {
  it.each(["nothing", "stale-file", "not-a-file"])("is read back: %s", (found) => {
    expect(parseFoundInstead(found)).toBe(found);
  });

  it.each([{ raw: undefined }, { raw: null }, { raw: "" }, { raw: "empty" }, { raw: ["nothing"] }])("is refused when it is not one of these: %j", ({ raw }) => {
    expect(parseFoundInstead(raw)).toBeNull();
  });
});
