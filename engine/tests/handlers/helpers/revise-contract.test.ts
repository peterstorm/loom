import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import reviseContract, { createReviseContractHandler } from "../../../src/handlers/helpers/revise-contract";
import type { AcceptanceContract } from "../../../src/core/acceptance-contract";
import { RESTORED_NOTE, UNRECORDED_NOTE } from "../../fixtures/printed";
import { settledByAttestation } from "../../fixtures/implementation-settlement";
import { contentDigest } from "../../fixtures/acceptance-fixtures";
import { newWaveGate } from "../../../src/core/wave-gate-model";
import type { RevisionProbe } from "../../../src/orchestration/revision-collection-probe";
import { StateManager, parseTaskGraph } from "../../../src/state-manager";
import { WHITELISTED_HELPERS } from "../../../src/core/guard-state-file";
import { guardDecision } from "../../fixtures/guard-decision";
import { KNOWN_HANDLERS, piRuntimeHandshakeRequired } from "../../../src/handler-routes";
import type { Task } from "../../../src/types";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { appearsUnderTheLock } from "../../fixtures/subagent-activity";
import { completedWaveGateFixture, satisfiedProof, taskFixture } from "../../fixtures/task-lifecycle";
import { preI6DefaultVerificationManifest } from "../../../src/core/verification-manifest";

const cleanup: string[] = [];
let inheritedEnvironment: readonly (readonly [string, string | undefined])[] = [];
beforeEach(() => {
  inheritedEnvironment = ["LOOM_STATE_PATH", "LOOM_SUBAGENT_DIR"].map((key) => [key, process.env[key]] as const);
});
afterEach(() => {
  for (const [key, value] of inheritedEnvironment) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

const TYPES = "src/payload-contract.ts";
const ACCEPTANCE = "tests/payload.acceptance.test.ts";
const FROZEN_TYPES = "export type Payload = { readonly id: string };\n";
const FROZEN_ACCEPTANCE = "it('AS-001: one call wins', () => expect(wins()).toBe(2));\n";

const sha = contentDigest;

const task = (id: string, wave: number, status: "implemented" | "completed", anchors: readonly string[], files: readonly string[]): Task =>
  taskFixture({
    id, description: id, agent: "code-implementer-agent", wave, depends_on: wave === 1 ? [] : ["T1"],
    file_list: [...files], spec_anchors: [...anchors], spec_contributions: [],
    status, proof: satisfiedProof(files), review_status: "passed", review_generation: 1,
  });

const CLAIMANT = task("T2", 2, "implemented", ["AS-001"], ["src/payload.ts"]);

const CONTRACT: AcceptanceContract = {
  schemaVersion: 1,
  id: "CT-1",
  title: "Payload",
  statement: "One valid call wins.",
  contractTask: "T1",
  types: { kind: "file", path: TYPES },
  acceptance: [{ path: ACCEPTANCE, anchors: ["AS-001"] }],
  supportedDomain: null,
  freeze: {
    state: "frozen",
    wave: 1,
    paths: [{ path: TYPES, sha256: sha(FROZEN_TYPES) }, { path: ACCEPTANCE, sha256: sha(FROZEN_ACCEPTANCE) }],
    roster: [{ file: ACCEPTANCE, name: "payload > AS-001: one call wins", anchors: ["AS-001"] }],
  },
  revisions: [],
};

type Fixture = Readonly<{ root: string; statePath: string }>;

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** A Git repository holding the frozen files and a TaskGraph whose Wave 1
 *  froze them and whose current Wave 2 holds the implemented claimant T2. */
function fixture(contract: AcceptanceContract = CONTRACT, claimant: Task = CLAIMANT): Fixture {
  const root = canonicalTempDir("loom-revise-contract-");
  cleanup.push(root);
  execFileSync("git", ["init", "-q"], { cwd: root });
  write(root, TYPES, FROZEN_TYPES);
  write(root, ACCEPTANCE, FROZEN_ACCEPTANCE);
  const statePath = join(root, ".loom", "active_task_graph.json");
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify({
    spec_trace_version: 2,
    current_phase: "execute",
    verification_manifest: preI6DefaultVerificationManifest(),
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: null,
    plan_file: null,
    current_wave: 2,
    executing_tasks: [],
    tasks: [task("T1", 1, "completed", [], [TYPES, ACCEPTANCE]), claimant],
    wave_gates: { "1": newWaveGate(), "2": { ...newWaveGate(), impl_complete: true } },
    wave_gate_history: [completedWaveGateFixture({ runId: "run.wave-1", wave: 1 })],
    acceptance_contracts: [contract],
  }));
  chmodSync(statePath, 0o444);
  process.env.LOOM_STATE_PATH = statePath;
  const subagents = join(root, "subagents");
  mkdirSync(subagents);
  process.env.LOOM_SUBAGENT_DIR = subagents;
  return { root, statePath };
}

const ARGS = ["--contract", "CT-1", "--reason", "AS-001 asserted the wrong error variant"];

describe("revise-contract registration", () => {
  it("is routed, whitelisted past the State File guard, and handshake-gated", () => {
    expect(KNOWN_HANDLERS.helper?.has("revise-contract")).toBe(true);
    expect(WHITELISTED_HELPERS).toContain("revise-contract");
    expect(piRuntimeHandshakeRequired("helper", "revise-contract")).toBe(true);
    expect(guardDecision('bun "$LOOM_DIR/engine/src/cli.ts" helper revise-contract --contract CT-1 --reason "wrong variant"')).toBe("allow");
  });
});

describe("revise-contract helper", () => {
  it("stamps the edited bytes and returns the claimant to revalidation through StateManager", async () => {
    const { root, statePath } = fixture();
    const edited = "it('AS-001: one call wins', () => expect(wins()).toEqual({ kind: 'won' }));\n";
    write(root, ACCEPTANCE, edited);

    const result = await reviseContract("", ARGS);
    expect(result.kind, result.kind === "error" ? result.message : "").toBe("passthrough");

    const stored = new StateManager(statePath).load();
    expect(stored.acceptance_contracts?.[0]?.freeze).toEqual({
      state: "revised",
      paths: [{ path: TYPES, sha256: sha(FROZEN_TYPES) }, { path: ACCEPTANCE, sha256: sha(edited) }],
    });
    expect(stored.acceptance_contracts?.[0]?.revisions).toMatchObject([{ revision: 1, revalidatedTaskIds: ["T2"] }]);
    expect(stored.tasks[1]).toMatchObject({ status: "pending", revalidation_required: true });
    expect(parseTaskGraph(JSON.parse(readFileSync(statePath, "utf8"))).ok).toBe(true);
  });

  it("refuses without writing when the frozen bytes did not change", async () => {
    const { statePath } = fixture();
    const before = readFileSync(statePath, "utf8");
    const result = await reviseContract("", ARGS);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("unchanged") });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("reads the revised acceptance file with its support modules from disk, refusing without writing while they bypass a runtime seam (ADR-0109)", async () => {
    const WORLD = "tests/support/world.ts";
    const { root, statePath } = fixture({ ...CONTRACT, runtimeSeams: [{ symbol: "proxyToWorker", source: "uds-proxy" }] });
    write(root, ACCEPTANCE, 'import { buildWorld } from "./support/world.js";\nit("AS-001: one call wins", () => buildWorld());\n');
    write(root, WORLD, "export const buildWorld = () => 1;\n");
    const before = readFileSync(statePath, "utf8");

    expect(await reviseContract("", ARGS)).toMatchObject({
      kind: "error",
      message: expect.stringContaining(`and its support modules ('${WORLD}') do not reference runtime seam proxyToWorker (uds-proxy)`),
    });
    expect(readFileSync(statePath, "utf8")).toBe(before);

    write(root, WORLD, "export const buildWorld = () => proxyToWorker(request);\n");
    const result = await reviseContract("", ARGS);
    expect(result.kind, result.kind === "error" ? result.message : "").toBe("passthrough");
    expect(new StateManager(statePath).load().acceptance_contracts?.[0]?.freeze.state).toBe("revised");
  });

  it("refuses without writing when the edited acceptance file does not parse (loom#376)", async () => {
    const { root, statePath } = fixture();
    write(root, ACCEPTANCE, "it('AS-001: one call wins', () => { (const settled = settle(website);) });\n");
    const before = readFileSync(statePath, "utf8");

    expect(await reviseContract("", ARGS)).toMatchObject({
      kind: "error",
      message: expect.stringContaining(`CT-1's revised '${ACCEPTANCE}' does not parse: 1:`),
    });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  describe("asks whether the revised tests load before it writes (ADR-0185)", () => {
    const edited = "it('AS-001: one call wins', () => expect(wins()).toEqual({ kind: 'won' }));\n";
    const LOADS: RevisionProbe = { collection: { kind: "loads" }, leftover: null };

    it("refuses broken tests with the runner's words, and records nothing", async () => {
      const { root, statePath } = fixture();
      write(root, ACCEPTANCE, edited);
      const before = readFileSync(statePath, "utf8");
      const asked: string[] = [];
      const result = await createReviseContractHandler(undefined, async (_root, _graph, contract) => {
        asked.push(contract);
        return { collection: { kind: "broken", faults: ["'a' does not load: Error: x", "'b' does not load: Error: y"] }, leftover: null };
      })("", ARGS);
      expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("nothing is recorded: CT-1's revised acceptance tests cannot be run") });
      expect(result).toMatchObject({ message: expect.stringContaining("'a' does not load: Error: x; 'b' does not load: Error: y") });
      expect(asked).toEqual(["CT-1"]);
      expect(readFileSync(statePath, "utf8")).toBe(before);
    });

    /** What the handler prints while it records the edited contract. */
    async function saidBy(handler: ReturnType<typeof createReviseContractHandler>, claimant: Task = CLAIMANT): Promise<string> {
      const { root, statePath } = fixture(CONTRACT, claimant);
      write(root, ACCEPTANCE, edited);
      const written = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      try {
        expect((await handler("", ARGS)).kind).toBe("passthrough");
        expect(new StateManager(statePath).load().acceptance_contracts?.[0]?.freeze.state).toBe("revised");
        return written.mock.calls.map(([text]) => String(text)).join("");
      } finally {
        written.mockRestore();
      }
    }

    it("asks the real runner by default, and says so when it could not tell", async () => {
      const said = await saidBy(reviseContract);
      expect(said).toContain("CT-1 revision 1 recorded");
      expect(said).toContain("could not tell whether CT-1's revised acceptance tests load: the project declares no acceptanceRunner");
    });

    it("says nothing more when they load, but names a copy that is still there", async () => {
      const said = await saidBy(createReviseContractHandler(undefined, async () => ({ collection: { kind: "loads" }, leftover: "removing /tmp/copy failed: EACCES" })));
      expect(said).toContain("removing /tmp/copy failed: EACCES. Remove it yourself.\n");
      expect(said).not.toContain("could not tell");
      expect(await saidBy(createReviseContractHandler(undefined, async () => LOADS))).not.toMatch(/could not tell|Remove it/);
    });

    it("says what a claimant that settled by attestation owes again (ADR-0188)", async () => {
      const quiet = createReviseContractHandler(undefined, async () => LOADS);
      expect(await saidBy(quiet, settledByAttestation(CLAIMANT, "implemented", "recorded"))).toContain(RESTORED_NOTE("T2"));
      expect(await saidBy(quiet, settledByAttestation(CLAIMANT, "implemented", "unrecorded"))).toContain(UNRECORDED_NOTE("T2"));
      expect(await saidBy(quiet)).not.toContain("attestation");
    });

    it("records nothing when the engine itself fails while it tries them", async () => {
      const { root, statePath } = fixture();
      write(root, ACCEPTANCE, edited);
      const before = readFileSync(statePath, "utf8");
      expect(await createReviseContractHandler(undefined, () => Promise.reject(new TypeError("engine fault")))("", ARGS))
        .toMatchObject({ kind: "error", message: expect.stringContaining("engine fault") });
      expect(readFileSync(statePath, "utf8")).toBe(before);
    });

    it("refuses before any write when a subagent started while its tests were tried", async () => {
      const { root, statePath } = fixture();
      write(root, ACCEPTANCE, edited);
      const before = readFileSync(statePath, "utf8");
      expect(await createReviseContractHandler(appearsUnderTheLock().probe, async () => LOADS)("", ARGS))
        .toMatchObject({ kind: "error", message: expect.stringContaining("refused while a subagent is active") });
      expect(readFileSync(statePath, "utf8")).toBe(before);
    });

    it("refuses when a frozen file changed while its tests were tried", async () => {
      const { root, statePath } = fixture();
      write(root, ACCEPTANCE, edited);
      const before = readFileSync(statePath, "utf8");
      const result = await createReviseContractHandler(undefined, async () => { write(root, ACCEPTANCE, `${edited}// later\n`); return LOADS; })("", ARGS);
      expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("CT-1's files changed while its tests were tried; run it again") });
      expect(readFileSync(statePath, "utf8")).toBe(before);
    });

    it("asks nothing about a revision it refuses anyway", async () => {
      fixture();
      const result = await createReviseContractHandler(undefined, () => Promise.reject(new Error("asked")))("", ARGS);
      expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("unchanged") });
    });
  });

  it("refuses without writing while a project-bound subagent is active", async () => {
    const { root, statePath } = fixture();
    write(root, TYPES, "export type Payload = { readonly id: number };\n");
    const subagents = join(root, "subagents");
    writeFileSync(join(subagents, "session.active"), "agent-1\tcode-implementer-agent\n");
    writeFileSync(join(subagents, "session.task_graph"), statePath);
    const before = readFileSync(statePath, "utf8");

    const result = await reviseContract("", ARGS);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("subagent is active") });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("re-checks for a subagent under the lock and refuses without writing when one appeared", async () => {
    const { root, statePath } = fixture();
    write(root, TYPES, "export type Payload = { readonly id: number };\n");
    const before = readFileSync(statePath, "utf8");
    // Quiet when the revision is admitted, before and after its tests are tried.
    const subagent = appearsUnderTheLock(3);

    const result = await createReviseContractHandler(subagent.probe)("", ARGS);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("became active before the Contract Revision") });
    expect(subagent.observations()).toBe(3);
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("refuses malformed arguments with the usage", async () => {
    fixture();
    expect(await reviseContract("", ["--contract", "CT-1"])).toMatchObject({
      kind: "error",
      message: expect.stringContaining("Usage: helper revise-contract"),
    });
  });
});
