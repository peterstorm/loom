/**
 * What an agent is told of Problem Reports (ADR-0178), and that a report
 * outlives the plan it was made under: re-population keeps both lists.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { distillPromptAppendix } from "../../src/core/distill-task";
import { PROBLEM_REPORT_KINDS } from "../../src/core/problem-report";
import { PROBLEM_REPORT_SECTION, problemReportSection } from "../../src/core/problem-report-brief";
import { parseAuthoredTaskRoster, populateTaskGraph } from "../../src/core/task-graph-population";
import { defaultVerificationManifest } from "../../src/core/verification-manifest";
import { isProblemReportCommand } from "../../src/machine/extract-evidence";
import { LOOM_PACKAGE_ROOT } from "../../src/utils/loom-package-root";
import type { TaskGraph } from "../../src/types";
import { renderI6Brief } from "../fixtures/i6-brief";
import { i6PlanTask } from "../fixtures/i6-plan-task";
import { loomCommandsAt } from "../fixtures/loom-package-root";
import { value } from "../fixtures/parse-result";
import { BUG, decisionOf, recordOf } from "../fixtures/problem-report";
import { distillTaskFixture } from "../fixtures/task-lifecycle";

const COMMANDS = loomCommandsAt("/loom");
const ENGINE_RUN = { kind: "engine-run" as const, manifestDigest: "0".repeat(64), adoptedBy: "population" as const };
const SECTION = problemReportSection("T3", COMMANDS);

describe("the brief's section", () => {
  it("prints the command with the Task's id, in the form the recorder counts", () => {
    const printed = SECTION.split("\n").find((line) => line.startsWith("`bun "))?.slice(1, -1) ?? "";
    expect(printed).toContain("helper report-problem --task 'T3' --kind <kind>");
    const filled = printed.replace("<kind>", "bug").replace("<path>", "src/a.ts");
    expect(isProblemReportCommand(filled, (word) => word.startsWith("/loom/"))).toBe(true);
  });

  it.each([
    ["without engine test runs", {}],
    ["with engine test runs", { testEvidence: ENGINE_RUN }],
  ])("is in the rendered brief of a Task, once, %s", (_label, input) => {
    const prompt = renderI6Brief(i6PlanTask("T3", 1, ["src/a.ts", "src/a.test.ts"]), input);
    expect(prompt.split(SECTION)).toHaveLength(2);
  });

  it("says that any other form is refused, and how to write an apostrophe", () => {
    expect(SECTION).toContain("Any other form is refused before it runs");
    expect(SECTION).toContain("write an apostrophe in it as `'\\''`");
  });

  it("names every kind, and what is not a report", () => {
    for (const kind of PROBLEM_REPORT_KINDS) expect(SECTION).toContain(`\`--kind ${kind}\``);
    expect(SECTION).toMatch(/Not a report: an opportunity you skipped, a remark on style.*tests that already failed when a distill pass began/su);
    expect(SECTION).toContain("changes neither your proof nor how this attempt settles");
    expect(SECTION).toContain("Say the same in your final message");
  });

  it("is what the distill appendix and the agent files point to", () => {
    expect(distillPromptAppendix(distillTaskFixture({ id: "T9", wave: 1, scope: ["src/a.ts"] }))).toContain(PROBLEM_REPORT_SECTION);
    for (const agent of ["code-implementer-agent.md", "distill-agent.md"]) {
      expect(readFileSync(join(LOOM_PACKAGE_ROOT, "agents", agent), "utf8"), agent).toContain(PROBLEM_REPORT_SECTION);
    }
  });
});

describe("re-population", () => {
  it("keeps every report and answer: a new plan answers nothing", () => {
    const existing: TaskGraph = {
      current_phase: "decompose", phase_artifacts: {}, skipped_phases: [], spec_file: null, plan_file: "plan.md", tasks: [], wave_gates: {},
      problem_reports: [recordOf(BUG)],
      problem_report_answers: [{ schemaVersion: 1, reportId: recordOf(BUG).id, ...decisionOf("fixed") }],
    };
    const populated = value(populateTaskGraph(existing, {
      planTitle: "Second plan",
      validatedPlanFile: "plan.md",
      tasks: value(parseAuthoredTaskRoster([{
        id: "T1", description: "another plan", agent: "code-implementer-agent", wave: 1, depends_on: [], spec_anchors: [], spec_contributions: [],
        verification_policy: { regression: { kind: "required" }, new_tests: { kind: "waived", reason: "existing-tests-sufficient" } }, file_list: ["src/a.ts"],
      }])),
      verificationManifest: defaultVerificationManifest(),
      specIndex: { kind: "unavailable", reason: { kind: "no-spec-file" } },
      observedSpecFile: null,
      force: false,
      proofBoundary: { kind: "absent", cause: "fixture: no Git repository root" },
      engineRevision: { kind: "not-observed", cause: "fixture" },
      contracts: [],
      invariants: [],
    })).state;
    expect(populated.problem_reports).toEqual(existing.problem_reports);
    expect(populated.problem_report_answers).toEqual(existing.problem_report_answers);
  });
});
