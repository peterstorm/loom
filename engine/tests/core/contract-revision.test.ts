import { describe, expect, it } from "vitest";
import {
  holdsItsFreeze,
  parseContractRevisionArgs,
  repeatedRevision,
  reviseAcceptanceContract,
  revisionOutcomeMessage,
  type ContractRevisionRefusal,
  type ContractRevisionRequest,
} from "../../src/core/contract-revision";
import {
  acceptanceExpectation,
  frozenPathDrift,
  type AcceptanceContract,
  type FrozenPathObservation,
} from "../../src/core/acceptance-contract";
import { contentDigest, digest, seen } from "../fixtures/acceptance-fixtures";
import { createImplementationAttemptAuthority } from "../../src/core/implementation-completion";
import { labelledValue } from "../fixtures/parse-result";
import { newWaveGate } from "../../src/core/wave-gate-model";
import { parseTaskGraph } from "../../src/state-file-wire";
import type { Task, TaskGraph } from "../../src/types";
import {
  activeWaveGateFixture,
  completedWaveGateFixture,
  protectedGraphFixture,
  satisfiedProof,
  taskFixture,
  executingGraphFixture,
} from "../fixtures/task-lifecycle";

const TYPES = "src/payload-contract.ts";
const ACCEPTANCE = "tests/payload.acceptance.test.ts";

const task = (
  id: string,
  wave: number,
  status: "pending" | "implemented" | "completed",
  anchors: readonly string[],
  files: readonly string[],
): Task => taskFixture({
  id, description: id, agent: "code-implementer-agent", wave, depends_on: wave === 1 ? [] : ["T1"],
  file_list: [...files], spec_anchors: [...anchors], spec_contributions: [],
  status,
  ...(status === "pending" ? {} : { proof: satisfiedProof(files) }),
  review_status: status === "pending" ? "pending" : "passed",
  review_generation: 3,
});

const CONTRACT: AcceptanceContract = {
  schemaVersion: 1,
  id: "CT-1",
  title: "Payload",
  statement: "One valid call wins.",
  contractTask: "T1",
  types: { kind: "file", path: TYPES },
  acceptance: [{ path: ACCEPTANCE, anchors: ["AS-001", "FR-001"] }],
  supportedDomain: null,
  freeze: {
    state: "frozen",
    wave: 1,
    paths: [{ path: TYPES, sha256: digest("a") }, { path: ACCEPTANCE, sha256: digest("b") }],
    roster: [
      { file: ACCEPTANCE, name: "payload > AS-001: one call wins", anchors: ["AS-001"] },
      { file: ACCEPTANCE, name: "payload > FR-001: rejects a second call", anchors: ["FR-001"] },
    ],
  },
  revisions: [],
};

/** Wave 1 (the contract Wave) completed; Wave 2 current with an implemented
 *  claimant T2 and an implemented bystander T3; Wave 3 holds claimant T4. */
function populated(overrides: Partial<TaskGraph> = {}): TaskGraph {
  return protectedGraphFixture({
    spec_trace_version: 2,
    current_phase: "execute",
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: null,
    plan_file: null,
    current_wave: 2,
    executing_tasks: [],
    tasks: [
      task("T1", 1, "completed", [], [TYPES, ACCEPTANCE]),
      task("T2", 2, "implemented", ["AS-001"], ["src/payload.ts"]),
      task("T3", 2, "implemented", [], ["src/other.ts"]),
      task("T4", 3, "pending", ["FR-001"], ["src/second.ts"]),
    ],
    wave_gates: { "1": newWaveGate(), "2": { ...newWaveGate(), impl_complete: true, tests_passed: true } },
    wave_gate_history: [completedWaveGateFixture({ runId: "run.wave-1", wave: 1 })],
    acceptance_contracts: [CONTRACT],
    ...overrides,
  });
}

type Observations = ReadonlyMap<string, FrozenPathObservation>;
const observed = (types: FrozenPathObservation, acceptance: FrozenPathObservation): Observations =>
  new Map([[TYPES, types], [ACCEPTANCE, acceptance]]);

const REVISED = observed(seen(digest("c")), seen(digest("b")));
const REQUEST: ContractRevisionRequest = { contract: "CT-1", reason: "AS-001 asserted the wrong error variant" };

const revised = (graph: TaskGraph, digests = REVISED, request = REQUEST) => {
  const result = reviseAcceptanceContract(graph, request, digests);
  if (!result.ok) throw new Error(`expected a revision, got ${result.error.kind}: ${result.error.message}`);
  return result.value;
};

const refusal = (graph: TaskGraph, digests = REVISED, request = REQUEST): ContractRevisionRefusal => {
  const result = reviseAcceptanceContract(graph, request, digests);
  if (result.ok) throw new Error("expected a refusal");
  return result.error;
};

const taskById = (graph: TaskGraph, id: string): Task => graph.tasks.find((candidate) => candidate.id === id)!;

describe("reviseAcceptanceContract", () => {
  it("re-stamps the frozen bytes, records the revision, and clears the roster for the next gate to re-record green", () => {
    const { graph, revision } = revised(populated());
    const contract = graph.acceptance_contracts![0]!;
    const paths = [{ path: TYPES, sha256: digest("c") }, { path: ACCEPTANCE, sha256: digest("b") }];
    expect(contract.freeze).toEqual({ state: "revised", paths });
    expect(contract.revisions).toEqual([revision]);
    expect(revision).toEqual({
      revision: 1,
      reason: REQUEST.reason,
      previous: [{ path: TYPES, sha256: digest("a") }, { path: ACCEPTANCE, sha256: digest("b") }],
      paths,
      revalidatedTaskIds: ["T2"],
    });
    expect(frozenPathDrift(graph.acceptance_contracts!, REVISED)).toEqual([]);
    expect(acceptanceExpectation(graph.acceptance_contracts!, graph.tasks, 2).contracts[0]).toMatchObject({
      phase: "green", roster: null,
    });
  });

  it("returns the current Wave's implemented claimants to revalidation and leaves every other Task alone", () => {
    const before = populated();
    const { graph } = revised(before);
    expect(taskById(graph, "T2")).toMatchObject({
      status: "pending",
      revalidation_required: true,
      review_status: "pending",
      review_generation: 4,
    });
    expect(taskById(graph, "T2").proof).toEqual(taskById(before, "T2").proof);
    for (const id of ["T1", "T3", "T4"]) expect(taskById(graph, id)).toEqual(taskById(before, id));
    expect(graph.wave_gates["2"]).toMatchObject({ impl_complete: false, tests_passed: null, reviews_complete: false });
    expect(graph.wave_gates["1"]).toEqual(before.wave_gates["1"]);
  });

  it("produces a graph the State File parser reloads", () => {
    const { graph } = revised(populated());
    expect(parseTaskGraph(JSON.parse(JSON.stringify(graph)))).toMatchObject({ ok: true });
  });

  it("records the digest of the patch it applied, says it, and the parser reloads exactly that (ADR-0215)", () => {
    const patchSha256 = contentDigest("the patch");
    const patched = revised(populated(), REVISED, { ...REQUEST, patchSha256 });
    expect(patched.revision.patchSha256).toBe(patchSha256);
    expect(revisionOutcomeMessage(patched)).toContain(`\nIt applied the patch sha256:${patchSha256}.\n`);
    const stored = JSON.stringify(patched.graph);
    const reloaded = parseTaskGraph(JSON.parse(stored));
    expect(reloaded.ok && reloaded.value.acceptance_contracts![0]!.revisions).toEqual([patched.revision]);
    expect(parseTaskGraph(JSON.parse(stored.replace(patchSha256, "not-a-digest"))))
      .toMatchObject({ ok: false, error: expect.stringContaining("patchSha256 must be a sha256 digest") });

    const edited = revised(populated());
    expect(edited.revision).not.toHaveProperty("patchSha256");
    expect(revisionOutcomeMessage(edited)).not.toContain("patch");
  });

  it("knows a repeat by the latest revision's patch over the bytes it froze, and by nothing less (ADR-0215)", () => {
    const [patch, reverse] = [contentDigest("the patch"), contentDigest("its reverse")];
    const FROZEN = observed(seen(digest("a")), seen(digest("b")));
    expect(repeatedRevision(populated(), "CT-1", patch, FROZEN)).toBeNull();

    const once = revised(populated(), REVISED, { ...REQUEST, patchSha256: patch });
    expect(repeatedRevision(once.graph, "CT-1", patch, REVISED)).toEqual(once.revision);
    expect(repeatedRevision(once.graph, "CT-1", reverse, REVISED)).toBeNull();
    expect(repeatedRevision(once.graph, "CT-1", patch, FROZEN)).toBeNull();
    expect(repeatedRevision(once.graph, "CT-9", patch, REVISED)).toBeNull();

    // Taken back since: the first patch is a new revision again, not a repeat of revision 1.
    const back = revised(once.graph, FROZEN, { ...REQUEST, patchSha256: reverse });
    expect(repeatedRevision(back.graph, "CT-1", patch, FROZEN)).toBeNull();
    expect(repeatedRevision(back.graph, "CT-1", reverse, FROZEN)).toEqual(back.revision);
  });

  it("knows whether the files hold what the contract froze", () => {
    const FROZEN = observed(seen(digest("a")), seen(digest("b")));
    const awaiting = populated({ acceptance_contracts: [{ ...CONTRACT, freeze: { state: "awaiting-red" } }] });
    expect(holdsItsFreeze(populated(), "CT-1", FROZEN)).toBe(true);
    expect(holdsItsFreeze(populated(), "CT-1", REVISED)).toBe(false);
    expect(holdsItsFreeze(populated(), "CT-9", FROZEN)).toBe(false);
    expect(holdsItsFreeze(awaiting, "CT-1", FROZEN)).toBe(false);
  });

  it("numbers a second revision after the first and chains its previous bytes", () => {
    const first = revised(populated()).graph;
    const again = observed(seen(digest("c")), seen(digest("d")));
    const { graph, revision } = revised(first, again, { contract: "CT-1", reason: "FR-001 needed a boundary case" });
    expect(revision.revision).toBe(2);
    expect(revision.previous).toEqual([{ path: TYPES, sha256: digest("c") }, { path: ACCEPTANCE, sha256: digest("b") }]);
    expect(revision.revalidatedTaskIds).toEqual([]);
    expect(graph.acceptance_contracts![0]!.revisions).toHaveLength(2);
  });

  it("refuses an unknown contract", () => {
    expect(refusal(populated(), REVISED, { ...REQUEST, contract: "CT-9" })).toEqual({
      kind: "unknown-contract", message: "CT-9 is not an Acceptance Contract of this TaskGraph (contracts: CT-1)",
    });
  });

  it("refuses outside the execute Phase", () => {
    expect(refusal(populated({ current_phase: "architecture" }))).toMatchObject({ kind: "not-executing" });
  });

  it("refuses while implementation reservations are active", () => {
    expect(refusal(executingGraphFixture(populated(), ["T3"]))).toMatchObject({ kind: "implementation-active" });
  });

  it("refuses while a current-Wave Task holds an active implementation attempt, through the precondition Task Reopening shares", () => {
    const authority = labelledValue("implementation attempt", createImplementationAttemptAuthority({
      taskId: "T3", wave: 2, semanticAttempt: 1, reservationId: "revision-T3", headSha: "a".repeat(40),
      reservedAt: "2026-10-25T00:00:00.000Z", taskScopeBaseline: [], dirtySetBaseline: [],
    }));
    // A parsed graph also names such a Task in executing_tasks; built unparsed,
    // the attempt alone must still refuse.
    const graph: TaskGraph = {
      ...populated(),
      tasks: populated().tasks.map((entry) => entry.id === "T3" ? { ...entry, active_implementation_attempt: authority } : entry),
    };
    expect(refusal(graph)).toEqual({
      kind: "implementation-active",
      message: "Contract Revision refused while implementation reservations are active: T3",
    });
  });

  it("refuses an abandoned Wave Gate tombstone of another Wave as live", () => {
    const graph = populated({
      active_wave_gate: activeWaveGateFixture({
        runId: "run.wave-1-abandoned", wave: 1, authorityDigest: "d".repeat(64), revision: 1,
        terminalOutcome: { kind: "terminal-abandoned", reason: "stale", supersededBy: null },
      }),
    });
    expect(refusal(graph)).toMatchObject({ kind: "live-wave-gate", message: expect.stringContaining("run.wave-1-abandoned owns Wave 1") });
  });

  it("refuses while a Wave Gate is live", () => {
    const graph = populated({
      active_wave_gate: activeWaveGateFixture({ runId: "run.wave-2", wave: 2, authorityDigest: "d".repeat(64) }),
    });
    expect(refusal(graph)).toMatchObject({ kind: "live-wave-gate", message: expect.stringContaining("run.wave-2") });
  });

  it("refuses before the freeze: the contract Task still owns its files", () => {
    const graph = populated({ acceptance_contracts: [{ ...CONTRACT, freeze: { state: "awaiting-red" } }] });
    expect(refusal(graph)).toMatchObject({ kind: "not-frozen" });
  });

  it("refuses while the contract Wave has not completed", () => {
    expect(refusal(populated({ wave_gate_history: [] }))).toMatchObject({ kind: "contract-wave-open" });
  });

  it("revises a contract whose claimant sits in a completed Wave: that Task stays completed and is named (ADR-0197)", () => {
    const before = populated({
      current_wave: 3,
      tasks: [
        task("T1", 1, "completed", [], [TYPES, ACCEPTANCE]),
        task("T2", 2, "completed", ["AS-001"], ["src/payload.ts"]),
        task("T3", 2, "completed", [], ["src/other.ts"]),
        task("T4", 3, "pending", ["FR-001"], ["src/second.ts"]),
      ],
      wave_gate_history: [
        completedWaveGateFixture({ runId: "run.wave-1", wave: 1 }),
        completedWaveGateFixture({ runId: "run.wave-2", wave: 2 }),
      ],
    });
    const outcome = revised(before);
    expect(outcome.settledClaimantIds).toEqual(["T2"]);
    expect(outcome.revision.revalidatedTaskIds).toEqual([]);
    expect(outcome.graph.tasks).toEqual(before.tasks);
    expect(outcome.graph.wave_gate_history).toEqual(before.wave_gate_history);
    expect(revisionOutcomeMessage(outcome)).toBe(
      "CT-1 revision 1 recorded; no implemented claimant needed revalidation. The next Wave Gate re-records its acceptance roster green.\n" +
      "T2 claimed it in completed Waves, which stay closed: that gate judges their acceptance tests and files by the new bytes.\n");
    // Its testcase is due at the current Wave's gate, so the new bytes are run against it.
    expect(acceptanceExpectation(outcome.graph.acceptance_contracts!, outcome.graph.tasks, 3).contracts[0]).toMatchObject({ phase: "green", roster: null });
  });

  it("refuses once the last Wave has completed: no gate is left to judge the new bytes, and no Task to repair what they break", () => {
    const finished = populated({
      tasks: [
        task("T1", 1, "completed", [], [TYPES, ACCEPTANCE]),
        task("T2", 2, "completed", ["AS-001", "FR-001"], ["src/payload.ts"]),
      ],
      wave_gate_history: [
        completedWaveGateFixture({ runId: "run.wave-1", wave: 1 }),
        completedWaveGateFixture({ runId: "run.wave-2", wave: 2 }),
      ],
    });
    expect(refusal(finished)).toEqual({
      kind: "no-open-wave",
      message: "Contract Revision refused: Wave 2, the last one, has completed, so no Wave Gate is left to judge CT-1's new bytes " +
        "and no Task can repair what they break. Correct the contract in a new run",
    });
  });

  it("names no completed claimant when every claimant is in the current Wave or later", () => {
    expect(revised(populated()).settledClaimantIds).toEqual([]);
  });

  it("refuses when a frozen path cannot be read", () => {
    const digests = observed({ kind: "unreadable", reason: "ELOOP: refusing to follow a link" }, seen(digest("b")));
    expect(refusal(populated(), digests)).toMatchObject({
      kind: "unreadable-path",
      message: expect.stringContaining(`'${TYPES}' (ELOOP: refusing to follow a link)`),
    });
  });

  it("refuses as stale when the locked contracts name a path the shell never observed", () => {
    const partial: Observations = new Map([[ACCEPTANCE, seen(digest("b"))]]);
    expect(refusal(populated(), partial)).toMatchObject({
      kind: "observation-stale",
      message: expect.stringContaining(`'${TYPES}' (not observed)`),
    });
  });

  it("refuses a revision whose acceptance file, with its support modules, bypasses a runtime seam (ADR-0109)", () => {
    const seamed: AcceptanceContract = { ...CONTRACT, runtimeSeams: [{ symbol: "proxyToWorker", source: "uds-proxy" }] };
    const graph = populated({ acceptance_contracts: [seamed] });
    expect(refusal(graph, observed(seen(digest("c")), seen(digest("b"), "buildWorld();")))).toEqual({
      kind: "runtime-seam-bypassed",
      message: "CT-1's revised acceptance tests must run through the production path; " +
        `'${ACCEPTANCE}' does not reference runtime seam proxyToWorker (uds-proxy)`,
    });
    expect(revised(graph, observed(seen(digest("c")), seen(digest("b"), "proxyToWorker(request);"))).revision.revision).toBe(1);
  });

  it("admits a revision whose acceptance file reaches the seam through a support module, and names the module when it does not", () => {
    const WORLD = "tests/support/world.ts";
    const seamed: AcceptanceContract = { ...CONTRACT, runtimeSeams: [{ symbol: "proxyToWorker", source: "uds-proxy" }] };
    const graph = populated({ acceptance_contracts: [seamed] });
    const throughWorld = (world: string): Observations => new Map([
      [TYPES, seen(digest("c"))],
      [ACCEPTANCE, seen(digest("b"), 'import { buildWorld } from "./support/world.js";\nbuildWorld();')],
      [WORLD, seen(digest("e"), world)],
    ]);
    expect(revised(graph, throughWorld("export const buildWorld = () => proxyToWorker(request);")).revision.revision).toBe(1);
    expect(refusal(graph, throughWorld("export const buildWorld = () => 1;"))).toEqual({
      kind: "runtime-seam-bypassed",
      message: "CT-1's revised acceptance tests must run through the production path; " +
        `'${ACCEPTANCE}' and its support modules ('${WORLD}') do not reference runtime seam proxyToWorker (uds-proxy)`,
    });
  });

  describe("a contract still owing a deferred seam check (ADR-0140)", () => {
    const WORLD = "tests/support/world.ts";
    const SEAMS = [{ symbol: "proxyToWorker", source: "uds-proxy" }] as const;
    const DEFERRAL: NonNullable<AcceptanceContract["runtimeSeamDeferral"]> = {
      wave: 1,
      files: [{ path: ACCEPTANCE, seams: ["proxyToWorker"], owners: [{ task: "T4", wave: 3, module: WORLD }] }],
    };
    const throughStub = (world: string): Observations => new Map([
      [TYPES, seen(digest("c"))],
      [ACCEPTANCE, seen(digest("b"), 'import { buildWorld } from "./support/world.js";\nbuildWorld();')],
      [WORLD, seen(digest("e"), world)],
    ]);
    /** T4 (Wave 3, pending) writes the world the acceptance file imports. */
    const owning = (contract: AcceptanceContract) => populated({
      acceptance_contracts: [contract],
      tasks: [
        ...populated().tasks.filter(({ id }) => id !== "T4"),
        task("T4", 3, "pending", ["FR-001"], ["src/second.ts", WORLD]),
      ],
    });

    it("defers again to a pending Task of a later Wave, recording the new deferral at the current Wave", () => {
      const graph = owning({ ...CONTRACT, runtimeSeams: SEAMS, runtimeSeamDeferral: DEFERRAL });
      const contract = revised(graph, throughStub("export const buildWorld = () => { throw new Error('unimplemented'); };"))
        .graph.acceptance_contracts?.[0];
      expect(contract?.freeze.state).toBe("revised");
      expect(contract?.runtimeSeamDeferral).toEqual({ ...DEFERRAL, wave: 2 });
    });

    it("drops the deferral when the revised world already names every seam", () => {
      const graph = owning({ ...CONTRACT, runtimeSeams: SEAMS, runtimeSeamDeferral: DEFERRAL });
      const contract = revised(graph, throughStub("export const buildWorld = () => proxyToWorker(request);")).graph.acceptance_contracts?.[0];
      expect(contract).not.toHaveProperty("runtimeSeamDeferral");
    });

    it("holds a contract that owes no deferral to the strict rule, even when a later Task owns its world", () => {
      expect(refusal(owning({ ...CONTRACT, runtimeSeams: SEAMS }), throughStub("export const buildWorld = () => 1;"))).toMatchObject({
        kind: "runtime-seam-bypassed",
      });
    });
  });

  describe("a revised file that does not parse (loom#376)", () => {
    const BROKEN = "it('AS-001: one call wins', () => { expect(wins()).toBe(1; });";

    it("refuses, naming the file and the place", () => {
      expect(refusal(populated(), observed(seen(digest("a")), seen(digest("d"), BROKEN)))).toEqual({
        kind: "does-not-parse",
        message: `CT-1's revised '${ACCEPTANCE}' does not parse: 1:58 ')' expected.`,
      });
    });

    it("names every broken file at once", () => {
      const { kind, message } = refusal(populated(), observed(seen(digest("c"), "export type = 1;"), seen(digest("d"), BROKEN)));
      expect(kind).toBe("does-not-parse");
      expect(message).toContain(`'${TYPES}' does not parse`);
      expect(message).toContain(`; '${ACCEPTANCE}' does not parse`);
    });

    it("does not judge a file the revision leaves as it was frozen", () => {
      expect(revised(populated(), observed(seen(digest("c")), seen(digest("b"), BROKEN))).revision.revision).toBe(1);
    });

    it("reports the syntax error before a runtime seam the broken file does not name", () => {
      const seamed: AcceptanceContract = { ...CONTRACT, runtimeSeams: [{ symbol: "proxyToWorker", source: "uds-proxy" }] };
      expect(refusal(populated({ acceptance_contracts: [seamed] }), observed(seen(digest("a")), seen(digest("d"), BROKEN))))
        .toMatchObject({ kind: "does-not-parse" });
    });
  });

  it("refuses when the bytes did not change", () => {
    const digests = observed(seen(digest("a")), seen(digest("b")));
    expect(refusal(populated(), digests)).toMatchObject({ kind: "unchanged" });
  });
});

describe("parseContractRevisionArgs", () => {
  it("parses the contract and a trimmed reason, in either order", () => {
    expect(parseContractRevisionArgs(["--contract", "CT-2", "--reason", "  wrong variant "]))
      .toEqual({ ok: true, value: { contract: "CT-2", reason: "wrong variant" } });
    expect(parseContractRevisionArgs(["--reason", "wrong variant", "--contract", "CT-2"]))
      .toEqual({ ok: true, value: { contract: "CT-2", reason: "wrong variant" } });
  });

  it("takes the patch file to apply, spelled as it was given", () => {
    expect(parseContractRevisionArgs(["--apply", "/tmp/a fix.patch", "--contract", "CT-2", "--reason", "wrong variant"]))
      .toEqual({ ok: true, value: { contract: "CT-2", reason: "wrong variant", apply: "/tmp/a fix.patch" } });
  });

  it("says what is wrong with an argument, and shows the usage", () => {
    const errorOf = (args: readonly string[]) => {
      const parsed = parseContractRevisionArgs(args);
      return parsed.ok ? "" : parsed.error;
    };
    expect(errorOf(["--contract", "CT-2", "--reason", "x", "--apply", " "])).toMatch(/^--apply must name a patch file\. Usage: .*\[--apply <patch file>\]$/);
    expect(errorOf(["--force", "x"])).toContain("unknown argument '--force'");
  });

  it.each([
    [["--contract", "CT-2", "--reason", "x", "--apply"]],
    [["--contract", "CT-2", "--reason", "x", "--apply", "a", "--apply", "b"]],
    [[]],
    [["--contract", "CT-2"]],
    [["--contract", "contract-2", "--reason", "x"]],
    [["--contract", "CT-2", "--reason", "   "]],
    [["--contract", "CT-2", "--reason", "x".repeat(513)]],
    [["--contract", "CT-2", "--reason", "x", "--force"]],
    [["--contract", "CT-2", "--contract", "CT-3", "--reason", "x"]],
    [["--contract", "CT-2", "--reason"]],
  ])("refuses %j", (args) => {
    expect(parseContractRevisionArgs(args)).toMatchObject({ ok: false });
  });
});
