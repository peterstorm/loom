/**
 * loom#379, ADR-0152: the I6 brief section names a Task's Test Support Files
 * apart from the implementation files whose first write the order binds, and
 * reads exactly as before for a Task under a classification with no root.
 */

import { describe, expect, it } from "vitest";
import { i6PlanTask } from "../fixtures/i6-plan-task";
import { renderI6Brief } from "../fixtures/i6-brief";
import { i6RunnerManifest, operatorManifest } from "../fixtures/i6-runner-manifest";

const IMPL = "src/ledger.ts";
const FIXTURE = "test/fixtures/ledger-rows.ts";
const TEST = "src/ledger.test.ts";
const SUPPORT_HEADING = "Test support files (fixtures and helpers under a test root, ADR-0152)";

const sectionAfter = (prompt: string, heading: string): string => prompt.split(heading)[1]?.split("\n\n")[0] ?? "";

describe("the I6 brief section over Test Support Files", () => {
  it("lists a fixture under a frozen support root apart, never among the implementation files", () => {
    const prompt = renderI6Brief(i6PlanTask("T1", 1, [IMPL, FIXTURE, TEST]), {
      verificationManifest: operatorManifest({ schemaVersion: 2, testSupportRoots: ["test/fixtures"] }),
    });
    expect(sectionAfter(prompt, "Implementation files:\n")).toBe(`- ${IMPL}`);
    expect(sectionAfter(prompt, SUPPORT_HEADING)).toContain(`- ${FIXTURE}`);
    expect(prompt).toContain("writing a test file, or a test support file listed below, never does.");
  });

  it("leaves a fixture the Task deletes out of the files to change freely, and the section out when it deletes them all (loom#392)", () => {
    const ROWS = "test/fixtures/ledger-totals.ts";
    const deleting = (deleted_files: readonly [string, ...string[]]): string =>
      renderI6Brief(i6PlanTask("T1", 1, [IMPL, FIXTURE, ROWS, TEST], { deleted_files }), {
        verificationManifest: operatorManifest({ schemaVersion: 2, testSupportRoots: ["test/fixtures"] }),
      });
    const one = deleting([FIXTURE]);
    expect(sectionAfter(one, SUPPORT_HEADING).split("\n").slice(1)).toEqual([`- ${ROWS}`]);
    expect(one).toContain(`${FIXTURE} — delete this file`);
    expect(deleting([FIXTURE, ROWS])).not.toContain(SUPPORT_HEADING);
  });

  it("names no support section, and keeps the fixture an implementation file, under a classification with no root", () => {
    const prompt = renderI6Brief(i6PlanTask("T1", 1, [IMPL, FIXTURE, TEST]), { verificationManifest: i6RunnerManifest() });
    expect(prompt).not.toContain(SUPPORT_HEADING);
    expect(sectionAfter(prompt, "Implementation files:\n")).toBe(`- ${IMPL}\n- ${FIXTURE}`);
  });
});
