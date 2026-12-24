/**
 * What a Distill Task's starting code is judged against, read from its
 * TaskGraph (`distillBaselineQuestion`, ADR-0177).
 */

import { describe, expect, it } from "vitest";
import { distillBaselineQuestion } from "../../src/core/distill-baseline-question";
import type { Task, TaskGraph } from "../../src/types";
import { distillTaskFixture, siblingTaskFixture } from "../fixtures/task-lifecycle";

const PASS = distillTaskFixture({ id: "T9", wave: 1, scope: ["src/a.ts", "src/core/{x,y}.ts"], status: "pending" });
const T1 = siblingTaskFixture({ id: "T1", file_list: ["src/a.ts", "tests/a.test.ts"] });

const ask = (tasks: readonly Task[], contracts?: TaskGraph["acceptance_contracts"]) =>
  distillBaselineQuestion({ tasks: [...tasks, PASS], ...(contracts === undefined ? {} : { acceptance_contracts: contracts }) }, PASS);

describe("distillBaselineQuestion", () => {
  it("asks about the pass's own files and every file another Task of its Wave declares", () => {
    const T2 = siblingTaskFixture({ id: "T2", file_list: ["src/b.ts", "tests/*.test.ts", "tests/b.test.ts"] });
    const T3 = siblingTaskFixture({ id: "T3", wave: 2, file_list: ["src/c.ts", "tests/c.test.ts"] });

    expect(ask([T1, T2, T3])).toEqual({
      scope: ["src/a.ts"],
      waveFiles: ["src/a.ts", "tests/a.test.ts", "src/b.ts", "tests/b.test.ts"],
      pendingAcceptanceFiles: [],
      redBefore: null,
    });
  });

  it("leaves out a file its Task declares as deleted, however it is spelled, and keeps it where another Task keeps it", () => {
    const deleting = siblingTaskFixture({ id: "T2", file_list: ["src/b.ts", "./tests/a.test.ts"], deleted_files: ["tests/a.test.ts"] });

    expect(ask([deleting]).waveFiles).toEqual(["src/b.ts"]);
    expect(ask([T1, deleting]).waveFiles).toEqual(["src/a.ts", "tests/a.test.ts", "src/b.ts"]);
  });

  it("names the acceptance files of a contract the pass runs in the red window of", () => {
    const later = siblingTaskFixture({ id: "T4", wave: 2, spec_anchors: ["AS-001"], spec_contributions: [] });
    const question = ask([T1, later], [{
      schemaVersion: 1, id: "CT-1", title: "Pay", statement: "One call pays once.", contractTask: "T1",
      types: { kind: "file", path: "src/a.ts" }, acceptance: [{ path: "tests/pay.acceptance.test.ts", anchors: ["AS-001"] }],
      supportedDomain: null, freeze: { state: "awaiting-red" }, revisions: [],
    }]);

    expect(question.pendingAcceptanceFiles).toEqual(["tests/pay.acceptance.test.ts"]);
  });
});
