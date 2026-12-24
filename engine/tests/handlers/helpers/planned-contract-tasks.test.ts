/**
 * The contract Tasks a plan's contracts resolve to, and what they mean for the
 * collection question (ADR-0175): a writer's acceptance tests must stay red
 * and run under the acceptance runner, so the affected runner may leave them out.
 */
import { describe, expect, it } from "vitest";
import { parsePlanModels } from "../../../src/core/parse-plan-models";
import { collectingRunnerOf, declaredTests } from "../../../src/core/test-collection";
import { plannedContractTasks } from "../../../src/handlers/helpers/validate-model-bindings";
import { i6RunnerManifest } from "../../fixtures/i6-runner-manifest";

const contract = (id: string, stem: string): string => [
  `### ${id}: ${stem}`, "", `**Types file:** \`src/${stem}-contract.ts\``, "**Acceptance tests:**",
  `- \`tests/${stem}.acceptance.test.ts\` — AS-003`, "**Statement:** One valid call wins.", "",
].join("\n");
const MODELS = parsePlanModels(`## Contracts\n\n${contract("CT-1", "payload")}\n${contract("CT-2", "unwritten")}`);
const NEW_TESTS = { verification_policy: { regression: { kind: "required" }, new_tests: { kind: "required" } } };
const TASKS = [
  { id: "T1", wave: 1, file_list: ["src/payload-contract.ts", "tests/payload.acceptance.test.ts", "src/payload.ts"], ...NEW_TESTS },
  { id: "T2", wave: 2, file_list: ["src/other.ts", "tests/other.test.ts"], ...NEW_TESTS },
];

describe("plannedContractTasks", () => {
  it("names each contract with its one writer, and none for a contract nobody writes", () => {
    expect(plannedContractTasks(MODELS, TASKS)).toEqual([{ id: "CT-1", contractTask: "T1" }]);
  });

  it("lets the affected runner leave out a contract writer's acceptance tests, and no other Task's new tests", () => {
    const collecting = collectingRunnerOf(i6RunnerManifest(), plannedContractTasks(MODELS, TASKS));
    if (collecting === null) throw new Error("the fixture manifest declares an affected runner");
    expect(declaredTests(TASKS, collecting).map(({ taskId, mustRun }) => [taskId, mustRun])).toEqual([["T1", false], ["T2", true]]);
  });
});
