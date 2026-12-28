import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { afterEach, describe, expect, it } from "vitest";
import { withEnvOverlay } from "../../fixtures/env-overlay";
import { graphOfUnknownProject, repositoryElsewhere, unknownProjectOf } from "../../fixtures/graph-project";
import repairTaskGraph, { prepareTaskGraphRepair } from "../../../src/handlers/helpers/repair-task-graph";
import type { PlanBindingDeps } from "../../../src/handlers/helpers/validate-model-bindings";
import { parseTaskGraph, StateManager } from "../../../src/state-manager";
import { preI6DefaultVerificationManifest } from "../../../src/core/verification-manifest";

const ENGINE = fileURLToPath(new URL("../../../", import.meta.url));
const CLI = join(ENGINE, "src", "cli.ts");
const cleanup: string[] = [];

const originalCwd = process.cwd();

afterEach(() => {
  process.chdir(originalCwd);
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function graph(taskFields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    current_phase: "execute",
    verification_manifest: preI6DefaultVerificationManifest(),
    phase_artifacts: {},
    skipped_phases: [],
    plan_title: "Repair plan",
    plan_file: ".claude/plans/repair.md",
    spec_file: ".claude/specs/repair.md",
    current_wave: 1,
    executing_tasks: [],
    tasks: [{
      id: "T2",
      description: "repair state",
      agent: "code-implementer-agent",
      wave: 1,
      status: "pending",
      depends_on: [],
      review_status: "pending",
      ...taskFields,
    }],
    wave_gates: {
      "1": {
        impl_complete: false,
        tests_passed: null,
        reviews_complete: false,
        blocked: false,
      },
    },
  };
}

function corruptEvidencePair(): Record<string, unknown> {
  return graph({
    review_status: "pending",
    review_error: "stale reviewer failure",
    review_evidence_failures: ["code-reviewer"],
  });
}

/** A plan declaring no model sections — the genuine opt-out, so the binding
 *  gate passes and these cases exercise the structural repair alone. */
const NO_MODELS_PLAN = "# Repair plan\n\nNothing to bind.\n";

/** A plan whose LC-1 declares no machine file: a descriptive model, which the
 *  executable-models policy refuses. Not structurally fixable. */
const UNBOUND_MODEL_PLAN = "# Repair plan\n\n## Lifecycles\n\n### LC-1: Order\n\nNo machine file.\n";

const planDeps = (content: string): PlanBindingDeps => ({
  baseDir: "/the/project",
  readFile: () => ({ ok: true, content }),
  readPlan: () => ({ ok: true, bytes: Buffer.from(content) }),
  pathPresence: () => ({ kind: "absent" }),
});

function fixtureState(
  raw: string,
  plan: string = NO_MODELS_PLAN,
): { readonly root: string; readonly statePath: string } {
  const root = canonicalTempDir("loom-repair-task-graph-");
  cleanup.push(root);
  const statePath = join(root, ".claude", "state", "active_task_graph.json");
  mkdirSync(join(root, ".claude", "state"), { recursive: true });
  writeFileSync(statePath, raw);
  chmodSync(statePath, 0o444);
  // The repair path enforces executable-model bindings, so the graph's
  // plan_file must actually exist for the CLI cases to reach the structural
  // assertions they are about.
  mkdirSync(join(root, ".claude", "plans"), { recursive: true });
  writeFileSync(join(root, ".claude", "plans", "repair.md"), plan);
  return { root, statePath };
}

function runRepair(root: string, statePath: string) {
  return spawnSync("bun", [CLI, "helper", "repair-task-graph"], {
    cwd: root,
    encoding: "utf-8",
    env: { ...process.env, LOOM_STATE_PATH: statePath },
  });
}

describe("prepareTaskGraphRepair", () => {
  const repair = (raw: unknown, plan = NO_MODELS_PLAN) => prepareTaskGraphRepair(raw, planDeps(plan));

  it("restores the review evidence-failure biconditional and is idempotent", () => {
    expect(parseTaskGraph(corruptEvidencePair()).ok).toBe(false);

    const once = repair(corruptEvidencePair());
    expect(once.ok).toBe(true);
    if (!once.ok) return;
    expect(once.state.tasks[0]).toMatchObject({ review_status: "pending" });
    expect(once.state.tasks[0]?.review_error).toBeUndefined();
    expect(once.state.tasks[0]?.review_evidence_failures).toBeUndefined();

    const twice = repair(once.state);
    expect(twice).toEqual({ ok: true, state: once.state, notes: [] });
  });

  // Each case is WRAPPED in its own array because `it.each` spreads an array
  // case into the callback's arguments. The `[]` case therefore used to call
  // this with zero arguments, which makes the runner read the declared `entry`
  // parameter as a `done` callback and time the case out after 5s — so the
  // whole table failed for a reason unrelated to anything it asserts.
  it.each([[null], [42], ["task"], [[]], [true]])(
    "returns a typed refusal instead of throwing for malformed task entry %j",
    (entry) => {
      const malformed = { ...graph(), tasks: [entry] };
      expect(() => repair(malformed)).not.toThrow();
      const prepared = repair(malformed);
      expect(prepared.ok).toBe(false);
      if (!prepared.ok) expect(prepared.errors.join("\n")).toContain("tasks[0] must be an object");
    },
  );

  it("removes corrupt orphan reservations explicitly and produces a loadable graph", () => {
    const orphaned = { ...graph(), executing_tasks: ["T404"] };
    expect(parseTaskGraph(orphaned).ok).toBe(false);

    const prepared = repair(orphaned);

    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.state.executing_tasks).toEqual([]);
    expect(prepared.notes).toContain(
      "removed orphan execution reservation T404; no Task with that id exists",
    );
  });

  it("refuses a fixFull repair that would discard finding data", () => {
    const prepared = repair(graph({
      findings: [{ severity: "critical" }],
      critical_findings: [],
      advisory_findings: [],
    }));

    expect(prepared.ok).toBe(false);
    if (!prepared.ok) expect(prepared.errors.join("\n")).toContain("Refusing lossy repair");
  });

  // This helper installs through StateManager.replace, bypassing load() — so it
  // is the second path that writes tasks into the active graph. `validateFull`
  // is structural and carries no binding check, so without an explicit gate a
  // structurally-repairable graph could be installed with its executable-model
  // bindings never verified.
  it("refuses a structurally repairable graph whose executable-model bindings are invalid", () => {
    const prepared = repair(corruptEvidencePair(), UNBOUND_MODEL_PLAN);

    expect(prepared.ok).toBe(false);
    if (prepared.ok) return;
    expect(prepared.errors.join("\n")).toContain("Executable-model binding");
    expect(prepared.errors.join("\n")).toContain("LC-1");
  });

  it("refuses a repair whose plan_file cannot be read rather than skipping the check", () => {
    const prepared = prepareTaskGraphRepair(corruptEvidencePair(), {
      baseDir: "/the/project",
      readFile: () => ({ ok: false as const, error: "ENOENT" }),
      readPlan: () => ({ ok: false as const, error: "ENOENT" }),
      pathPresence: () => ({ kind: "absent" }),
    });

    expect(prepared.ok).toBe(false);
    if (!prepared.ok) expect(prepared.errors.join("\n")).toContain("Executable-model binding");
  });
});

describe("repair-task-graph CLI", () => {
  it("loads rejected JSON directly, validates it, and atomically installs a loadable 0444 graph", () => {
    const { root, statePath } = fixtureState(JSON.stringify(corruptEvidencePair(), null, 2));
    expect(() => StateManager.fromPath(statePath)?.load()).toThrow(/Corrupt state file/);

    const result = runRepair(root, statePath);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("Repaired task graph atomically");
    const repaired = StateManager.fromPath(statePath)?.load();
    expect(repaired?.tasks[0]?.review_status).toBe("pending");
    expect(repaired?.tasks[0]?.review_error).toBeUndefined();
    expect(repaired?.tasks[0]?.review_evidence_failures).toBeUndefined();
    expect(statSync(statePath).mode & 0o777).toBe(0o444);
  });

  it("checks the plan of the graph's own project when run in another repository that holds a plan of the same name (loom#484)", async () => {
    const { statePath } = fixtureState(JSON.stringify(corruptEvidencePair()));
    const elsewhere = repositoryElsewhere(".claude/plans/repair.md");
    cleanup.push(elsewhere);
    process.chdir(elsewhere);

    const result = await withEnvOverlay({ LOOM_STATE_PATH: statePath, CLAUDE_PROJECT_DIR: elsewhere }, () => repairTaskGraph("", []));

    expect(result).toEqual({ kind: "passthrough" });
    expect(StateManager.fromPath(statePath)?.load().tasks[0]?.review_error).toBeUndefined();
  });

  it("refuses, naming the cause, when the graph's project cannot be known (loom#484)", async () => {
    const { dir, statePath } = graphOfUnknownProject(corruptEvidencePair());
    cleanup.push(dir);
    const before = readFileSync(statePath, "utf-8");

    const result = await withEnvOverlay({ LOOM_STATE_PATH: statePath }, () => repairTaskGraph("", []));

    expect(result).toMatchObject({
      kind: "error",
      message: expect.stringContaining(`Task graph repair refused; state was not modified: ${unknownProjectOf(statePath)}`),
    });
    expect(readFileSync(statePath, "utf-8")).toBe(before);
  });

  it("leaves malformed non-object task entries untouched and reports a typed refusal", () => {
    const raw = JSON.stringify({ ...graph(), tasks: [null] }, null, 2);
    const { root, statePath } = fixtureState(raw);

    const result = runRepair(root, statePath);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("tasks[0] must be an object");
    expect(readFileSync(statePath, "utf-8")).toBe(raw);
  });

  it("leaves the original bytes untouched when repair would lose evidence", () => {
    const raw = JSON.stringify(graph({
      findings: [{ severity: "critical" }],
      critical_findings: [],
      advisory_findings: [],
    }), null, 2);
    const { root, statePath } = fixtureState(raw);

    const result = runRepair(root, statePath);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Refusing lossy repair");
    expect(readFileSync(statePath, "utf-8")).toBe(raw);
    expect(statSync(statePath).mode & 0o777).toBe(0o444);
  });

  /**
   * ENOENT is the only absent answer: a PRESENT-but-unreadable graph
   * (self-referential symlink → ELOOP) used to be reported as "No active task
   * graph", steering an operator repairing a corrupt state file toward
   * re-population instead of the permissions/access repair. The fail-closed
   * probe assumes present, names the real cause, and the guarded read below
   * fails with the same attribution.
   */
  it("reports a present-but-unreadable graph as an access failure, not absence", () => {
    const root = canonicalTempDir("loom-repair-task-graph-unreadable-");
    cleanup.push(root);
    const statePath = join(root, ".claude", "state", "active_task_graph.json");
    mkdirSync(join(root, ".claude", "state"), { recursive: true });
    symlinkSync(statePath, statePath); // self-loop: stat throws ELOOP

    const result = runRepair(root, statePath);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("ELOOP");
    expect(result.stderr).not.toContain("No active task graph");
  });

  /**
   * The repair source is always the graph on disk. This helper sits beside
   * payload-driven installers whose invocations pipe JSON, so a piped payload
   * here used to vanish silently while the helper repaired from disk and
   * reported success — the operator had no way to know their bytes were never
   * read.
   */
  it("refuses non-empty stdin instead of silently repairing from disk", () => {
    const { root, statePath } = fixtureState(JSON.stringify(corruptEvidencePair(), null, 2));

    const result = spawnSync("bun", [CLI, "helper", "repair-task-graph"], {
      cwd: root,
      encoding: "utf-8",
      env: { ...process.env, LOOM_STATE_PATH: statePath },
      input: JSON.stringify({ "operator": "believed this would be installed" }),
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("accepts no stdin");
    expect(result.stderr).toContain("piped byte(s) would have been silently ignored");
    // The corrupt graph is untouched: the refusal happens before any repair.
    expect(readFileSync(statePath, "utf-8")).toBe(JSON.stringify(corruptEvidencePair(), null, 2));

    // An empty (whitespace-only) stdin stays the sanctioned no-arg invocation.
    const empty = spawnSync("bun", [CLI, "helper", "repair-task-graph"], {
      cwd: root,
      encoding: "utf-8",
      env: { ...process.env, LOOM_STATE_PATH: statePath },
      input: "\n",
    });
    expect(empty.status, empty.stderr).toBe(0);
    expect(empty.stderr).toContain("Repaired task graph atomically");
  });
});
