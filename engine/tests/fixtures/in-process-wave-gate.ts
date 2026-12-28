/** What the suites that drive a Wave Gate in process share: an implemented Task, and the operator's diagnostic lines. */
import { vi } from "vitest";
import { parseNewTestEvidence, type Task } from "../../src/types";
import { taskFixture } from "./task-lifecycle";

/** Task `id` of wave 1, implemented in `file` with its tests trusted, and not yet reviewed. */
export const implementedTask = (id: string, file: string): Task => taskFixture({
  id, description: `${id} work`, agent: "code-implementer-agent", wave: 1, depends_on: [], status: "implemented",
  file_list: [file], files_modified: [file], spec_anchors: [], spec_contributions: [],
  test_result: { verdict: "trusted-pass" }, test_evidence: "fixture checks passed",
  new_test_observation: parseNewTestEvidence(true, "fixture tests present"),
  review_generation: 0, review_status: "pending", findings: [], critical_findings: [], advisory_findings: [],
});

/** Capture the diagnostic output; the returned reader parses its JSON lines. */
export function diagnosticLines(): () => readonly unknown[] {
  const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  return () => write.mock.calls.flatMap(([text]) => String(text).split("\n"))
    .filter((line) => line.startsWith("{")).map((line): unknown => JSON.parse(line));
}
