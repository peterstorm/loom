/**
 * The relocation decision (ADR-0106), pure: which absolute Phase Artifact
 * paths a moved TaskGraph re-anchors, every refusal, the audit and its stored
 * grammar, and the brief's discovery message. The shell and the State File
 * round trip are pinned in tests/handlers/helpers/relocate-phase-artifacts.test.ts.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  foreignDocumentsRefusal,
  parsePhaseArtifactRelocation,
  parsePhaseArtifactRelocationArgs,
  relocatePhaseArtifacts,
  type PhaseArtifactRelocationContext,
  type PhaseArtifactRelocationRequest,
} from "../../src/core/phase-artifact-relocation";
import { parseArtifactDigest, parseOrchestrationRunId, type DomainResult } from "../../src/core/orchestration-contract";
import type { ActiveWaveGateRegistration, ActiveWaveGateTerminalOutcome, TaskGraph, WaveReviewEpochAuthority } from "../../src/types";

const FORMER = "/Users/someone/dev/java/alert-bridge";
const HERE = "/home/other/dev/java/alert-bridge-phase1";
const SPEC = ".claude/specs/2026-11-26-thing/spec.md";
const PLAN = ".claude/plans/2026-11-26-thing-no-mail.md";
const ALIGNMENT = ".claude/specs/2026-11-26-thing/plan-alignment.md";

function graphOf(overrides: Partial<TaskGraph> = {}): TaskGraph {
  return {
    current_phase: "execute",
    phase_artifacts: { architecture: `${FORMER}/${PLAN}`, "plan-alignment": ALIGNMENT, decompose: "task_graph" },
    skipped_phases: [],
    spec_dir: ".claude/specs/2026-11-26-thing",
    spec_file: SPEC,
    plan_file: `${FORMER}/${PLAN}`,
    tasks: [],
    wave_gates: {},
    ...overrides,
  };
}

const RUN_ID = parsed(parseOrchestrationRunId("run.seven"));
const DIGEST = parsed(parseArtifactDigest("a".repeat(64)));

function parsed<T>(result: DomainResult<T, unknown>): T {
  if (!result.ok) throw new Error(`fixture: ${JSON.stringify(result.error)}`);
  return result.value;
}

/** Wave 7's Wave Gate registration, live (`null`) or ended with `terminalOutcome`. */
function registration(terminalOutcome: ActiveWaveGateTerminalOutcome | null): ActiveWaveGateRegistration {
  const base = { schemaVersion: 1, kind: "active-wave-gate", runId: RUN_ID, wave: 7, authorityDigest: DIGEST, revision: 0 } as const;
  return terminalOutcome === null ? { ...base, terminalOutcome } : { ...base, terminalOutcome };
}

const epoch = (): WaveReviewEpochAuthority => ({ runId: RUN_ID, wave: 7, batchEpoch: DIGEST });

function requestOf(from: string = FORMER): PhaseArtifactRelocationRequest {
  const parsed = parsePhaseArtifactRelocationArgs(["--from", from, "--reason", "handed to another machine"]);
  if (!parsed.ok) throw new Error(`fixture: ${parsed.error}`);
  return parsed.value;
}

/** A checkout at `HERE` holding exactly `files`. */
const checkoutWith = (...files: readonly string[]): PhaseArtifactRelocationContext =>
  Object.freeze({ projectRoot: HERE, isFile: (path: string) => files.includes(path) });
const EVERY_ARTIFACT = checkoutWith(SPEC, PLAN, ALIGNMENT);

describe("relocatePhaseArtifacts", () => {
  it("re-anchors every absolute artifact path under --from and leaves relative ones and the sentinel alone", () => {
    const decided = relocatePhaseArtifacts(graphOf(), requestOf(), EVERY_ARTIFACT);
    expect(decided.ok).toBe(true);
    if (!decided.ok || decided.value.kind !== "relocated") throw new Error("expected a relocation");
    const { graph, audit } = decided.value;
    expect(graph.plan_file).toBe(PLAN);
    expect(graph.spec_file).toBe(SPEC);
    expect(graph.phase_artifacts).toEqual({ architecture: PLAN, "plan-alignment": ALIGNMENT, decompose: "task_graph" });
    expect(audit).toEqual({
      schemaVersion: 1,
      kind: "phase-artifacts-relocated",
      from: FORMER,
      reason: "handed to another machine",
      rewrites: [
        { field: "plan_file", before: `${FORMER}/${PLAN}`, after: PLAN },
        { field: "phase_artifacts.architecture", before: `${FORMER}/${PLAN}`, after: PLAN },
      ],
    });
    expect(graph.phase_artifact_relocations).toEqual([audit]);
  });

  it("appends to an earlier relocation's audit", () => {
    const first = relocatePhaseArtifacts(graphOf(), requestOf(), EVERY_ARTIFACT);
    if (!first.ok || first.value.kind !== "relocated") throw new Error("expected a relocation");
    const movedAgain = graphOf({ phase_artifact_relocations: first.value.graph.phase_artifact_relocations ?? [] });
    const second = relocatePhaseArtifacts(movedAgain, requestOf(), EVERY_ARTIFACT);
    if (!second.ok || second.value.kind !== "relocated") throw new Error("expected a relocation");
    expect(second.value.graph.phase_artifact_relocations).toEqual([first.value.audit, second.value.audit]);
  });

  it("re-anchors an absolute path recorded inside this checkout, whatever --from names", () => {
    const inPlace = graphOf({ plan_file: `${HERE}/${PLAN}`, phase_artifacts: { architecture: `${HERE}/${PLAN}` } });
    const decided = relocatePhaseArtifacts(inPlace, requestOf("/somewhere/else"), EVERY_ARTIFACT);
    if (!decided.ok || decided.value.kind !== "relocated") throw new Error("expected a relocation");
    expect(decided.value.graph.plan_file).toBe(PLAN);
  });

  it("is unchanged when no artifact path is absolute, so a replay writes nothing", () => {
    const first = relocatePhaseArtifacts(graphOf(), requestOf(), EVERY_ARTIFACT);
    if (!first.ok || first.value.kind !== "relocated") throw new Error("expected a relocation");
    expect(relocatePhaseArtifacts(first.value.graph, requestOf(), EVERY_ARTIFACT))
      .toEqual({ ok: true, value: { kind: "unchanged" } });
  });

  it("is idempotent and lands every path on the same file under this checkout, for any former root", () => {
    const segment = fc.stringMatching(/^[a-z][a-z0-9-]{0,7}$/);
    fc.assert(fc.property(
      fc.array(segment, { minLength: 1, maxLength: 4 }),
      fc.array(segment, { minLength: 1, maxLength: 3 }),
      (rootSegments, planSegments) => {
        const former = `/${rootSegments.join("/")}`;
        const plan = `.claude/plans/${planSegments.join("/")}.md`;
        const graph = graphOf({ plan_file: `${former}/${plan}`, phase_artifacts: { architecture: `${former}/${plan}` } });
        const once = relocatePhaseArtifacts(graph, requestOf(former), checkoutWith(SPEC, plan));
        if (!once.ok || once.value.kind !== "relocated") return false;
        const twice = relocatePhaseArtifacts(once.value.graph, requestOf(former), checkoutWith(SPEC, plan));
        return once.value.graph.plan_file === plan &&
          once.value.graph.phase_artifacts.architecture === plan &&
          twice.ok && twice.value.kind === "unchanged";
      },
    ));
  });

  it("refuses a path under neither --from nor this checkout", () => {
    expect(relocatePhaseArtifacts(graphOf(), requestOf("/Users/someone/dev/java/other"), EVERY_ARTIFACT)).toMatchObject({
      ok: false,
      error: { kind: "outside-former-root", message: expect.stringContaining(`plan_file ${FORMER}/${PLAN}`) },
    });
  });

  it("refuses a sibling directory that only shares the former root's prefix", () => {
    const sibling = graphOf({ plan_file: `${FORMER}-old/${PLAN}`, phase_artifacts: {} });
    expect(relocatePhaseArtifacts(sibling, requestOf(), EVERY_ARTIFACT)).toMatchObject({
      ok: false, error: { kind: "outside-former-root" },
    });
  });

  it("refuses a relocated file this checkout does not hold", () => {
    expect(relocatePhaseArtifacts(graphOf(), requestOf(), checkoutWith(SPEC, ALIGNMENT))).toMatchObject({
      ok: false,
      error: { kind: "missing-in-checkout", message: expect.stringContaining(`relocates to ${PLAN}`) },
    });
  });

  it("refuses a plan_file that relocates outside the plans directory", () => {
    const misplaced = graphOf({ plan_file: `${FORMER}/notes/plan.md`, phase_artifacts: {} });
    expect(relocatePhaseArtifacts(misplaced, requestOf(), checkoutWith("notes/plan.md"))).toMatchObject({
      ok: false, error: { kind: "not-a-phase-artifact" },
    });
  });

  it("refuses a spec_file that relocates outside the run's spec_dir", () => {
    const sibling = graphOf({ spec_file: `${FORMER}/.claude/specs/other-run/spec.md` });
    expect(relocatePhaseArtifacts(sibling, requestOf(), checkoutWith(".claude/specs/other-run/spec.md", PLAN)))
      .toMatchObject({ ok: false, error: { kind: "not-a-phase-artifact" } });
  });

  it("refuses while a live Wave Gate run's epoch binds the recorded paths", () => {
    expect(relocatePhaseArtifacts(graphOf({ active_wave_gate: registration(null) }), requestOf(), EVERY_ARTIFACT)).toMatchObject({
      ok: false, error: { kind: "live-wave-gate", message: expect.stringContaining("run.seven is live") },
    });
    expect(relocatePhaseArtifacts(graphOf({ wave_review_epoch: epoch() }), requestOf(), EVERY_ARTIFACT)).toMatchObject({
      ok: false, error: { kind: "live-wave-gate" },
    });
  });

  it("relocates under an abandoned run's tombstone, whose epoch the successor install retires", () => {
    const abandoned = graphOf({
      active_wave_gate: registration({ kind: "terminal-abandoned", reason: "plan moved", supersededBy: null }),
      wave_review_epoch: epoch(),
    });
    const decided = relocatePhaseArtifacts(abandoned, requestOf(), EVERY_ARTIFACT);
    if (!decided.ok || decided.value.kind !== "relocated") throw new Error("expected a relocation");
    expect(decided.value.graph.plan_file).toBe(PLAN);
    expect(decided.value.graph.wave_review_epoch).toEqual(epoch());
  });
});

describe("parsePhaseArtifactRelocationArgs", () => {
  it("normalizes --from", () => {
    expect(requestOf(`${FORMER}/sub/../`).from).toBe(FORMER);
  });

  it.each([
    [["--reason", "why"], "--from must name"],
    [["--from", "relative/root", "--reason", "why"], "must be an absolute path"],
    [["--from", FORMER], "--reason must say"],
    [["--from", FORMER, "--reason", "   "], "--reason"],
    [["--from", FORMER, "--from", FORMER, "--reason", "why"], "--from is given twice"],
    [["--from", FORMER, "--reason", "why", "--force"], "unknown argument '--force'"],
    [["--from", "--reason", "why"], "--from needs a value"],
  ])("refuses %j", (args, problem) => {
    expect(parsePhaseArtifactRelocationArgs(args)).toMatchObject({ ok: false, error: expect.stringContaining(problem) });
  });
});

describe("parsePhaseArtifactRelocation", () => {
  const stored = (): Record<string, unknown> => ({
    schemaVersion: 1,
    kind: "phase-artifacts-relocated",
    from: FORMER,
    reason: "handed to another machine",
    rewrites: [{ field: "plan_file", before: `${FORMER}/${PLAN}`, after: PLAN }],
  });

  it("round-trips every audit a relocation writes", () => {
    const decided = relocatePhaseArtifacts(graphOf(), requestOf(), EVERY_ARTIFACT);
    if (!decided.ok || decided.value.kind !== "relocated") throw new Error("expected a relocation");
    const wire: unknown = JSON.parse(JSON.stringify(decided.value.audit));
    expect(parsePhaseArtifactRelocation(wire, "entry")).toEqual({ ok: true, value: decided.value.audit });
  });

  it.each<[string, (entry: Record<string, unknown>) => unknown]>([
    ["an unknown field", (entry) => ({ ...entry, extra: true })],
    ["another kind", (entry) => ({ ...entry, kind: "spec-amended" })],
    ["a relative from", (entry) => ({ ...entry, from: "dev/java" })],
    ["an unnormalized from", (entry) => ({ ...entry, from: `${FORMER}/../alert-bridge` })],
    ["a blank reason", (entry) => ({ ...entry, reason: " " })],
    ["no rewrites", (entry) => ({ ...entry, rewrites: [] })],
    ["a field no artifact has", (entry) => ({ ...entry, rewrites: [{ field: "phase_artifacts.ship", before: `${FORMER}/x`, after: "x" }] })],
    ["a relative before", (entry) => ({ ...entry, rewrites: [{ field: "plan_file", before: PLAN, after: PLAN }] })],
    ["an absolute after", (entry) => ({ ...entry, rewrites: [{ field: "plan_file", before: `${FORMER}/${PLAN}`, after: `/${PLAN}` }] })],
    ["an escaping after", (entry) => ({ ...entry, rewrites: [{ field: "plan_file", before: `${FORMER}/${PLAN}`, after: `../${PLAN}` }] })],
    ["one field twice", (entry) => ({
      ...entry,
      rewrites: [
        { field: "plan_file", before: `${FORMER}/${PLAN}`, after: PLAN },
        { field: "plan_file", before: `${FORMER}/${PLAN}`, after: PLAN },
      ],
    })],
  ])("refuses %s", (_label, corrupt) => {
    expect(parsePhaseArtifactRelocation(corrupt(stored()), "entry")).toMatchObject({ ok: false });
  });
});

describe("foreignDocumentsRefusal", () => {
  it("is null when the spec and plan resolve in this checkout", () => {
    expect(foreignDocumentsRefusal({ spec_file: SPEC, plan_file: PLAN }, HERE)).toBeNull();
    expect(foreignDocumentsRefusal({ spec_file: `${HERE}/${SPEC}`, plan_file: null }, HERE)).toBeNull();
  });

  it("names the foreign path and the relocation, suggesting the root before .claude/", () => {
    const message = foreignDocumentsRefusal({ spec_file: SPEC, plan_file: `${FORMER}/${PLAN}` }, HERE);
    expect(message).toContain(`plan_file ${FORMER}/${PLAN}`);
    expect(message).toContain(`helper orchestration relocate-phase-artifacts --from ${FORMER} --reason`);
  });

  it("asks for the former root when the path has no .claude/ segment", () => {
    expect(foreignDocumentsRefusal({ spec_file: null, plan_file: "/elsewhere/plan.md" }, HERE))
      .toContain("--from <former project root>");
  });
});
