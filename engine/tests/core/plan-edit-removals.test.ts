/**
 * A plan edit keeps every Removal's references in scope (loom#365, ADR-0143):
 * the same rule as Decompose Admission, judged on the graph the edit writes,
 * refusing only what the edit introduces, and reading nothing for an edit
 * that cannot introduce anything.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { judgePlanEditRemovals, planEditReadScope, type PlanEditRemovalRefusal } from "../../src/core/plan-edit-removals";
import { removalSources, type RemovalSources } from "../../src/core/removals";
import { newWaveGate } from "../../src/core/wave-gate-model";
import type { Task, TaskGraph } from "../../src/types";
import { i6PlanTask } from "../fixtures/i6-plan-task";
import { i6RunnerManifest } from "../fixtures/i6-runner-manifest";
import { protectedGraphFixture } from "../fixtures/task-lifecycle";

/** Wave 1 of a strip: T8 deletes the core module; `src/infra/b.ts` imports it and a doc names it. */
const SOURCES = removalSources({ kind: "every-text-file" }, new Map([
  ["src/core/a.ts", "export const a = 1;\n"],
  ["src/infra/b.ts", "import { a } from '../core/a.js';\n"],
  ["src/infra/c.ts", "import { a } from '../core/a.js';\n"],
  ["src/legacy/old.ts", "export const old = 0;\n"],
  ["src/legacy/user.ts", "import { old } from './old.js';\n"],
  ["docs/architecture.md", "The `src/core/a.ts` module holds the counter.\n"],
]));
const UNREAD = removalSources({ kind: "families", families: new Set() }, new Map());

/** A graph in execute at `currentWave`, with a Wave Gate for every Wave up to it (at least Wave 2). */
const graph = (tasks: readonly Task[], currentWave = 1): TaskGraph => protectedGraphFixture({
  spec_trace_version: 2,
  current_phase: "execute",
  phase_artifacts: {},
  skipped_phases: [],
  spec_file: null,
  plan_file: null,
  current_wave: currentWave,
  executing_tasks: [],
  verification_manifest: i6RunnerManifest(),
  tasks: [...tasks],
  wave_gates: Object.fromEntries(Array.from({ length: Math.max(2, currentWave) }, (_, index) => [String(index + 1), newWaveGate()])),
});

/** The `deleted_files` field of a Task deleting `deleted`: absent when it deletes nothing. */
const deletedFiles = (deleted: readonly string[]): Partial<Task> =>
  (deleted.length === 0 ? {} : { deleted_files: [deleted[0]!, ...deleted.slice(1)] });

/** A Task of Wave 1, or of Wave 2 when it depends on one: a stored dependency is on an earlier Wave. */
const task = (id: string, fileList: readonly string[], deleted: readonly string[] = [], dependsOn: readonly string[] = []): Task =>
  i6PlanTask(id, dependsOn.length === 0 ? 1 : 2, fileList, { depends_on: [...dependsOn], ...deletedFiles(deleted) });

/** The strip as decompose admitted it: T8 deletes the module, holding every file that names it. */
const ADMITTED = graph([
  task("T8", ["src/core/a.ts", "src/infra/b.ts", "src/infra/c.ts", "docs/architecture.md"], ["src/core/a.ts"]),
  task("T9", ["src/legacy/old.ts", "src/legacy/user.ts"]),
]);

/** Why the edit is refused, or null when it is admitted. */
const refusalOf = (before: TaskGraph, after: TaskGraph, sources: RemovalSources): PlanEditRemovalRefusal | null => {
  const judged = judgePlanEditRemovals(before, after, sources);
  return judged.kind === "refused" ? judged.refusal : null;
};

describe("judgePlanEditRemovals", () => {
  it("admits with the imports its read could not resolve, and with none for an edit that owed no read", () => {
    const aliased = removalSources({ kind: "every-text-file" }, new Map([
      ...SOURCES.texts,
      ["tsconfig.json", "{ broken"],
      ["src/app.ts", "import { old } from '@app/old';\n"],
    ]));
    const declaring = graph([ADMITTED.tasks[0]!, task("T9", ["src/legacy/old.ts", "src/legacy/user.ts"], ["src/legacy/old.ts"])]);
    expect(judgePlanEditRemovals(ADMITTED, declaring, aliased)).toEqual({
      kind: "admitted", notices: [expect.stringContaining("which file `@app/old` in src/app.ts names.")],
    });
    expect(judgePlanEditRemovals(ADMITTED, declaring, SOURCES)).toEqual({ kind: "admitted", notices: [] });
    expect(judgePlanEditRemovals(ADMITTED, ADMITTED, aliased)).toEqual({ kind: "admitted", notices: [] });
  });

  it("refuses a re-scope that takes a referencer off the deleting Task, naming it", () => {
    const after = graph([task("T8", ["src/core/a.ts", "src/infra/c.ts", "docs/architecture.md"], ["src/core/a.ts"]), ADMITTED.tasks[1]!]);
    expect(refusalOf(ADMITTED, after, SOURCES)).toEqual({
      kind: "references-out-of-scope",
      message: "the edit would leave a Removal's references out of scope: Task T8 deletes 'src/core/a.ts', but src/infra/b.ts " +
        "references it and is in no file_list of T8 or a pending Task it depends on, and deleted by no Task of Wave 1 or earlier: the " +
        "Task would leave that file broken outside its scope. Add each to T8's file_list (or to a pending Task T8 depends on), or, when " +
        "it goes too, declare it deleted in the deleted_files of a Task of Wave 1 or earlier that lists it",
    });
  });

  it("refuses an edit that moves a deleting Task to a later Wave, where its deletion no longer answers a holder's reference", () => {
    // T9 deletes both importers of T8's deleted module: in T8's Wave they integrate at its gate.
    const deleter = (wave: number): Task => i6PlanTask("T9", wave, ["src/infra/b.ts", "src/infra/c.ts"], { deleted_files: ["src/infra/b.ts", "src/infra/c.ts"] });
    const holder = task("T8", ["src/core/a.ts", "docs/architecture.md"], ["src/core/a.ts"]);
    const before = graph([holder, deleter(1)]);
    expect(refusalOf(before, before, SOURCES)).toBeNull();
    const after = graph([holder, deleter(2)]);
    expect(planEditReadScope(before, after)).toEqual({ kind: "every-text-file" });
    expect(refusalOf(before, after, SOURCES)).toEqual({
      kind: "references-out-of-scope",
      message: "the edit would leave a Removal's references out of scope: Task T8 deletes 'src/core/a.ts', but src/infra/b.ts, " +
        "src/infra/c.ts reference it and are in no file_list of T8 or a pending Task it depends on, and deleted by no Task of Wave 1 or " +
        "earlier: the Task would leave those files broken outside its scope. Add each to T8's file_list (or to a pending Task T8 depends " +
        "on), or, when it goes too, declare it deleted in the deleted_files of a Task of Wave 1 or earlier that lists it",
    });
    // Moved the other way, the deletion lands earlier still: nothing to refuse.
    expect(refusalOf(after, before, SOURCES)).toBeNull();
  });

  it("refuses a re-scope that declares a deletion whose referencer no Task owns, and admits it once the referencer goes too", () => {
    const declaring = graph([ADMITTED.tasks[0]!, task("T9", ["src/legacy/old.ts"], ["src/legacy/old.ts"])]);
    expect(refusalOf(ADMITTED, declaring, SOURCES)).toMatchObject({
      kind: "references-out-of-scope",
      message: expect.stringContaining("Task T9 deletes 'src/legacy/old.ts', but src/legacy/user.ts references it"),
    });
    const both = graph([ADMITTED.tasks[0]!, task("T9", ["src/legacy/old.ts", "src/legacy/user.ts"], ["src/legacy/old.ts", "src/legacy/user.ts"])]);
    expect(refusalOf(ADMITTED, both, SOURCES)).toBeNull();
  });

  it("refuses withdrawing the Task that held a referencer for its dependent", () => {
    const before = graph([
      task("T7", ["src/infra/b.ts", "src/infra/c.ts", "docs/architecture.md"]),
      task("T8", ["src/core/a.ts"], ["src/core/a.ts"], ["T7"]),
    ]);
    const withdrawn = graph([task("T8", ["src/core/a.ts"], ["src/core/a.ts"])]);
    expect(refusalOf(before, withdrawn, SOURCES)).toMatchObject({
      kind: "references-out-of-scope",
      message: expect.stringContaining("but docs/architecture.md, src/infra/b.ts, src/infra/c.ts reference it"),
    });
  });

  it("reads nothing for an edit that only grows a scope: an added Task, an added file, a new dependency", () => {
    const added = graph([...ADMITTED.tasks, task("T10", ["src/new.ts"])]);
    const addedFile = graph([task("T8", ["src/core/a.ts", "src/infra/b.ts", "src/infra/c.ts", "docs/architecture.md", "src/x.ts"], ["src/core/a.ts"]), ADMITTED.tasks[1]!]);
    const dependency = graph([task("T8", ["src/core/a.ts", "src/infra/b.ts", "src/infra/c.ts", "docs/architecture.md"], ["src/core/a.ts"], ["T9"]), ADMITTED.tasks[1]!]);
    for (const after of [added, addedFile, dependency]) {
      expect(planEditReadScope(ADMITTED, after)).toEqual({ kind: "families", families: new Set() });
      expect(refusalOf(ADMITTED, after, UNREAD)).toBeNull();
    }
  });

  it("never refuses what the graph already left out of scope: a graph populated before the rule still takes edits", () => {
    const legacy = graph([task("T8", ["src/core/a.ts", "docs/architecture.md"], ["src/core/a.ts"]), ADMITTED.tasks[1]!]);
    // An unrelated deletion with its referencer, and a removed path that references nothing, change nothing the rule judges.
    const unrelated = graph([legacy.tasks[0]!, task("T9", ["src/legacy/old.ts", "src/legacy/user.ts"], ["src/legacy/old.ts", "src/legacy/user.ts"])]);
    expect(refusalOf(legacy, unrelated, SOURCES)).toBeNull();
    // Taking one more referencer off T8 names only that one, not the two it already missed.
    const worse = graph([task("T8", ["src/core/a.ts"], ["src/core/a.ts"]), ADMITTED.tasks[1]!]);
    expect(refusalOf(legacy, worse, SOURCES)).toMatchObject({
      message: expect.stringContaining("Task T8 deletes 'src/core/a.ts', but docs/architecture.md references it"),
    });
  });

  it("refuses an edit whose read no longer covers the locked graph, never judging it on files it did not read", () => {
    const after = graph([task("T8", ["src/core/a.ts", "src/infra/c.ts", "docs/architecture.md"], ["src/core/a.ts"]), ADMITTED.tasks[1]!]);
    expect(refusalOf(ADMITTED, after, UNREAD)).toEqual({
      kind: "removal-read-stale",
      message: "the TaskGraph gained a Declared Deletion while the repository was read for it, so the read does not cover the edit; retry",
    });
  });

  describe("a dependency that already ran answers no removal a later edit declares (loom#373)", () => {
    /** The reclaw Wave 6 move: T24 deletes the old module, which the README still names. */
    const MOVE = removalSources({ kind: "every-text-file" }, new Map([
      ["src/core/agent-failure.ts", "export type AgentFailure = { kind: \"timeout\" };\n"],
      ["apps/assistant/src/domain/model/model-failure.ts", "export type ModelFailure = { kind: \"timeout\" };\n"],
      ["README.md", "Failures are typed in `src/core/agent-failure.ts`.\n"],
      ["CONTEXT.md", "A model failure is typed.\n"],
      ["src/legacy/old.ts", "export const old = 0;\n"],
      ["src/legacy/user.ts", "import { old } from './old.js';\n"],
    ]));
    const moved = ["src/core/agent-failure.ts", "apps/assistant/src/domain/model/model-failure.ts"];
    /** T24 depends on T32 (pending), on T19 (implemented), on T15 (completed), which lists the README. */
    const legacy = ["src/legacy/old.ts", "src/legacy/user.ts"];
    const wave6 = (t15: "pending" | "completed", t24Deleted: readonly string[], t32Deleted: readonly string[] = []) => graph([
      i6PlanTask("T15", 3, ["README.md", "CONTEXT.md"], { status: t15 }),
      i6PlanTask("T19", 4, ["src/core/types.ts"], { status: "implemented", depends_on: ["T15"] }),
      i6PlanTask("T32", 5, legacy, { depends_on: ["T19"], ...deletedFiles(t32Deleted) }),
      i6PlanTask("T24", 6, moved, { depends_on: ["T32"], ...deletedFiles(t24Deleted) }),
    ], 6);

    it("refuses a re-scope that declares a deletion only a completed dependency's file_list names, naming the README", () => {
      const before = wave6("completed", []);
      const after = wave6("completed", ["src/core/agent-failure.ts"]);
      expect(planEditReadScope(before, after)).toEqual({ kind: "every-text-file" });
      expect(refusalOf(before, after, MOVE)).toEqual({
        kind: "references-out-of-scope",
        message: "the edit would leave a Removal's references out of scope: Task T24 deletes 'src/core/agent-failure.ts', but " +
          "README.md references it and is in no file_list of T24 or a pending Task it depends on, and deleted by no Task of Wave 6 " +
          "or earlier: the Task would leave that file broken outside its scope. Add each to T24's file_list (or to a pending Task " +
          "T24 depends on), or, when it goes too, declare it deleted in the deleted_files of a Task of Wave 6 or earlier that lists it",
      });
    });

    it("admits the same edit while the dependency that lists the README is still pending, through the one that ran", () => {
      expect(refusalOf(wave6("pending", []), wave6("pending", ["src/core/agent-failure.ts"]), MOVE)).toBeNull();
    });

    it("never refuses an unrelated edit for a reference a dependency that ran already left out", () => {
      const stored = wave6("completed", ["src/core/agent-failure.ts"]);
      expect(refusalOf(stored, stored, MOVE)).toBeNull();
      const unrelated = wave6("completed", ["src/core/agent-failure.ts"], legacy);
      expect(planEditReadScope(stored, unrelated)).toEqual({ kind: "every-text-file" });
      expect(refusalOf(stored, unrelated, MOVE)).toBeNull();
    });
  });

  it("admits the unchanged graph, and refuses only references the edit took out of scope", () => {
    const paths = ["src/infra/b.ts", "src/infra/c.ts", "docs/architecture.md"] as const;
    fc.assert(fc.property(fc.subarray([...paths]), fc.subarray([...paths]), (kept, keptAfter) => {
      const holder = (held: readonly string[]) => graph([task("T8", ["src/core/a.ts", ...held], ["src/core/a.ts"]), ADMITTED.tasks[1]!]);
      const before = holder(kept);
      expect(refusalOf(before, before, SOURCES)).toBeNull();
      const lost = kept.filter((path) => !keptAfter.includes(path)).sort();
      const refusal = refusalOf(before, holder(keptAfter), SOURCES);
      if (lost.length === 0) expect(refusal).toBeNull();
      else expect(refusal?.message).toContain(`but ${lost.join(", ")} ${lost.length === 1 ? "references" : "reference"} it`);
    }));
  });
});
