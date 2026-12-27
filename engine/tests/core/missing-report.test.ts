/** What a missing report's diagnostic says: what stands at the path instead, and what to do (loom#240). */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { describeMissingReport, parseFoundInstead, REPORT_REMEDY, type FoundInstead } from "../../src/core/missing-report";

const PATH = ".loom/completion-reports/verify.junit.xml";

describe("a missing report", () => {
  it.each<[string, FoundInstead | undefined]>([
    [`nothing is at ${PATH}`, "nothing"],
    [`the file at ${PATH} is from before the run`, "stale-file"],
    [`what is at ${PATH} is not a regular file`, "not-a-file"],
    [`no new report is at ${PATH}`, undefined],
  ])("is described by what stands at its path: %s", (fact, found) => {
    const missing = found === undefined ? { path: PATH } : { path: PATH, found };
    expect(describeMissingReport(missing)).toBe(`${fact}; ${REPORT_REMEDY}`);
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

  it.each([undefined, null, "", "empty", ["nothing"]])("is refused when it is %j", (raw) => {
    expect(parseFoundInstead(raw)).toBeNull();
  });
});
