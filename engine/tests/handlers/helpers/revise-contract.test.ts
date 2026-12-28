import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
import { unifiedDiff } from "../../../src/core/unified-diff";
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
  const LOADS: RevisionProbe = { collection: { kind: "loads" }, leftover: null };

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
    // Quiet when the revision is judged, before its tests are tried.
    const subagent = appearsUnderTheLock();

    const result = await createReviseContractHandler(subagent.probe)("", ARGS);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("became active before the Contract Revision") });
    expect(subagent.observations()).toBe(2);
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  describe("applies the patch it is given (loom#259, ADR-0215)", () => {
    const NEW_TYPES = "export type Payload = { readonly id: number };\n";
    const NEW_ACCEPTANCE = "it('AS-001: one call wins', () => expect(wins()).toEqual({ kind: 'won' }));\n";
    const BOTH = unifiedDiff(TYPES, FROZEN_TYPES, NEW_TYPES) + unifiedDiff(ACCEPTANCE, FROZEN_ACCEPTANCE, NEW_ACCEPTANCE);
    const quiet = createReviseContractHandler(undefined, async () => LOADS);

    /** The arguments that apply `patch`, kept in a file outside the repository. */
    const applying = (patch: string | Uint8Array): string[] => {
      const scratch = canonicalTempDir("loom-revise-patch-");
      cleanup.push(scratch);
      writeFileSync(join(scratch, "fix.patch"), patch);
      return [...ARGS, "--apply", join(scratch, "fix.patch")];
    };

    /** Everything a refused or failed revision must leave as it was. */
    const treeOf = ({ root, statePath }: Fixture) => ({
      types: readFileSync(join(root, TYPES), "utf8"),
      acceptance: readFileSync(join(root, ACCEPTANCE), "utf8"),
      state: readFileSync(statePath, "utf8"),
      beside: [readdirSync(join(root, "src")), readdirSync(join(root, "tests"))],
    });

    const messageOf = (result: Awaited<ReturnType<typeof quiet>>): string => (result.kind === "error" ? result.message : `not an error: ${result.kind}`);

    /** What a run that succeeds prints. */
    async function said(run: () => ReturnType<typeof quiet>): Promise<string> {
      const printed = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      try {
        const result = await run();
        expect(result.kind, messageOf(result)).toBe("passthrough");
        return printed.mock.calls.map(([text]) => String(text)).join("");
      } finally {
        printed.mockRestore();
      }
    }

    /** `step` in place of the first locked update, given that update's transform and a way to run one for real. */
    function firstUpdate(step: (transform: () => unknown, update: (transform: () => unknown) => Promise<unknown>) => Promise<unknown>) {
      const real = StateManager.prototype.updateAndReturn;
      return vi.spyOn(StateManager.prototype, "updateAndReturn").mockImplementationOnce(function (this: StateManager, transform) {
        return step(() => transform(this.load()), (changed) => real.call(this, changed as typeof transform)) as never;
      });
    }
    afterEach(() => { vi.restoreAllMocks(); });

    it("writes both files, records them with the patch's digest, and keeps each file's mode", async () => {
      const at = fixture();
      chmodSync(join(at.root, ACCEPTANCE), 0o755);
      const planned: unknown[] = [];
      const handler = createReviseContractHandler(undefined, async (_root, _graph, _contract, texts) => {
        planned.push([...(texts ?? [])], treeOf(at).types);
        return LOADS;
      });
      const printed = await said(() => handler("", applying(BOTH)));

      // The tests were tried on the patch's bytes while the repository still held the frozen ones.
      expect(planned).toEqual([[[TYPES, NEW_TYPES], [ACCEPTANCE, NEW_ACCEPTANCE]], FROZEN_TYPES]);
      expect(treeOf(at)).toMatchObject({ types: NEW_TYPES, acceptance: NEW_ACCEPTANCE, beside: [["payload-contract.ts"], ["payload.acceptance.test.ts"]] });
      expect(statSync(join(at.root, ACCEPTANCE)).mode & 0o777).toBe(0o755);
      const contract = new StateManager(at.statePath).load().acceptance_contracts?.[0];
      expect(contract?.freeze).toEqual({ state: "revised", paths: [{ path: TYPES, sha256: sha(NEW_TYPES) }, { path: ACCEPTANCE, sha256: sha(NEW_ACCEPTANCE) }] });
      expect(contract?.revisions).toMatchObject([{ revision: 1, patchSha256: sha(BOTH), revalidatedTaskIds: ["T2"] }]);
      expect(printed).toContain(`It applied the patch sha256:${sha(BOTH)}.`);
      expect(printed).not.toContain("already held");
    });

    it.each([
      ["a file outside the contract", unifiedDiff("src/payload.ts", "a\n", "b\n"), "'src/payload.ts', which the contract does not freeze"],
      ["a patch made from other bytes", unifiedDiff(TYPES, "export {};\n", NEW_TYPES), `hunk 1 of '${TYPES}' does not fit`],
      ["no patch at all", "", "the patch is empty"],
      ["a test file that would not parse", unifiedDiff(ACCEPTANCE, FROZEN_ACCEPTANCE, "it('AS-001: one call wins', () => {\n"), `CT-1's revised '${ACCEPTANCE}' does not parse`],
      ["bytes that are not text", Uint8Array.of(0x2d, 0xff), "cannot read the patch"],
    ])("refuses %s before it tries or writes anything", async (_label, patch, message) => {
      const at = fixture();
      const before = treeOf(at);
      const handler = createReviseContractHandler(undefined, () => Promise.reject(new Error("asked")));
      expect(messageOf(await handler("", applying(patch)))).toContain(message);
      expect(treeOf(at)).toEqual(before);
    });

    it("refuses a patch file that is not there, an unknown contract, and a frozen file behind a link", async () => {
      const at = fixture();
      expect(messageOf(await quiet("", [...ARGS, "--apply", join(at.root, "none.patch")]))).toMatch(/cannot read the patch .*none\.patch: .*ENOENT/);
      expect(messageOf(await quiet("", applying(BOTH).map((each) => each === "CT-1" ? "CT-9" : each)))).toContain("CT-9 is not an Acceptance Contract");
      renameSync(join(at.root, TYPES), join(at.root, "elsewhere.ts"));
      symlinkSync(join(at.root, "elsewhere.ts"), join(at.root, TYPES));
      expect(messageOf(await quiet("", applying(BOTH)))).toContain(`frozen path '${TYPES}' cannot be read`);
      expect(readFileSync(join(at.root, "elsewhere.ts"), "utf8")).toBe(FROZEN_TYPES);
    });

    it("refuses tests that cannot load, and a file that changed while they were tried, with the repository as it was", async () => {
      const at = fixture();
      const before = treeOf(at);
      const broken = createReviseContractHandler(undefined, async () => ({ collection: { kind: "broken", faults: ["'a' does not load"] }, leftover: null }));
      expect(messageOf(await broken("", applying(BOTH)))).toContain("nothing is recorded");
      expect(treeOf(at)).toEqual(before);

      const raced = createReviseContractHandler(undefined, async () => { write(at.root, ACCEPTANCE, `${FROZEN_ACCEPTANCE}// later\n`); return LOADS; });
      expect(messageOf(await raced("", applying(BOTH)))).toContain(`'${ACCEPTANCE}' holds neither its frozen bytes nor what this patch makes of them`);
      expect(treeOf(at)).toEqual({ ...before, acceptance: `${FROZEN_ACCEPTANCE}// later\n` });
    });

    it("puts the first file back when the second cannot be written", async () => {
      const at = fixture();
      const before = treeOf(at);
      chmodSync(join(at.root, "tests"), 0o555);
      try {
        const message = messageOf(await quiet("", applying(BOTH)));
        expect(message).toContain(`the patch could not be written: ${ACCEPTANCE}`);
        expect(message).toContain("; every file it had written is put back");
      } finally {
        chmodSync(join(at.root, "tests"), 0o755);
      }
      expect(treeOf(at)).toEqual(before);
    });

    it("puts every file back when the commit fails after the files are written", async () => {
      const at = fixture();
      const before = treeOf(at);
      firstUpdate((transform, update) => update(() => {
        transform();
        expect(treeOf(at)).toMatchObject({ types: NEW_TYPES, acceptance: NEW_ACCEPTANCE });
        throw new Error("disk full");
      }));
      expect(messageOf(await quiet("", applying(BOTH)))).toBe("disk full; every file it had written is put back");
      expect(treeOf(at)).toEqual(before);
    });

    it("leaves the files when the revision is recorded although the update failed", async () => {
      const at = fixture();
      firstUpdate(async (transform, update) => {
        await update(transform);
        throw new Error("the lock could not be released");
      });
      expect(messageOf(await quiet("", applying(BOTH)))).toBe("the lock could not be released; the revision is recorded all the same, and its files stay");
      expect(treeOf(at)).toMatchObject({ types: NEW_TYPES, acceptance: NEW_ACCEPTANCE });
      expect(new StateManager(at.statePath).load().acceptance_contracts?.[0]?.freeze.state).toBe("revised");
    });

    it("names a file someone changed before it could be put back, and never overwrites it", async () => {
      const at = fixture();
      firstUpdate((transform, update) => update(() => {
        transform();
        write(at.root, TYPES, "// theirs\n");
        throw new Error("disk full");
      }));
      expect(messageOf(await quiet("", applying(BOTH)))).toBe(`disk full; not every file it had written could be put back: ${TYPES}: refused (modified)`);
      expect(treeOf(at)).toMatchObject({ types: "// theirs\n", acceptance: FROZEN_ACCEPTANCE });
    });

    it("is finished by the same command when nothing could be put back, as after a crash", async () => {
      const at = fixture();
      const args = applying(BOTH);
      firstUpdate(async (transform) => { transform(); throw new Error("killed"); })
        .mockImplementationOnce(() => Promise.reject(new Error("no lock")));
      const before = readFileSync(at.statePath, "utf8");
      expect(messageOf(await quiet("", args)))
        .toBe("killed; the files it had written could not be put back (no lock); run the same command again to finish the revision");
      expect(treeOf(at)).toMatchObject({ types: NEW_TYPES, acceptance: NEW_ACCEPTANCE, state: before });

      expect(await said(() => quiet("", args))).toContain(`${TYPES}, ${ACCEPTANCE} already held the patched bytes, from a run that recorded nothing\n`);
      expect(new StateManager(at.statePath).load().acceptance_contracts?.[0]?.revisions).toMatchObject([{ patchSha256: sha(BOTH) }]);
    });

    it("finishes a half-written patch, and on a failure puts back only what this run wrote", async () => {
      const at = fixture();
      write(at.root, TYPES, NEW_TYPES);
      const before = treeOf(at);
      firstUpdate((transform, update) => update(() => { transform(); throw new Error("disk full"); }));
      const held = `${TYPES} already held the patched bytes before this run, and still does`;
      expect(messageOf(await quiet("", applying(BOTH)))).toBe(`disk full; every file it had written is put back; ${held}`);
      expect(treeOf(at)).toEqual(before);

      // Every other way to fail names it too: tests that cannot load, and a revision that is not admissible.
      const broken = createReviseContractHandler(undefined, async () => ({ collection: { kind: "broken", faults: ["'a' does not load"] }, leftover: null }));
      expect(messageOf(await broken("", applying(BOTH)))).toMatch(new RegExp(`'a' does not load.*; ${held}$`, "s"));
      const unparsable = unifiedDiff(TYPES, FROZEN_TYPES, NEW_TYPES) + unifiedDiff(ACCEPTANCE, FROZEN_ACCEPTANCE, "it('AS-001: one call wins', () => {\n");
      expect(messageOf(await quiet("", applying(unparsable)))).toMatch(new RegExp(`does not parse.*; ${held}$`, "s"));
      expect(treeOf(at)).toEqual(before);

      const printed = await said(() => quiet("", applying(BOTH)));
      expect(printed).toContain(`${TYPES} already held the patched bytes`);
      expect(treeOf(at)).toMatchObject({ types: NEW_TYPES, acceptance: NEW_ACCEPTANCE });
    });

    describe("is safe to repeat", () => {
      const APPENDED = `${FROZEN_TYPES}export type Receipt = { readonly paid: boolean };\n`;
      const APPEND = unifiedDiff(TYPES, FROZEN_TYPES, APPENDED);
      const revisionsIn = ({ statePath }: Fixture) => new StateManager(statePath).load().acceptance_contracts?.[0]?.revisions;

      it("run twice, records one revision and applies an append once, whatever its reason and whoever is active", async () => {
        const at = fixture();
        const args = applying(APPEND);
        await said(() => quiet("", args));
        const after = treeOf(at);
        expect(after.types).toBe(APPENDED);

        const subagents = join(at.root, "subagents");
        writeFileSync(join(subagents, "session.active"), "agent-1\tcode-implementer-agent\n");
        writeFileSync(join(subagents, "session.task_graph"), at.statePath);
        const unasked = createReviseContractHandler(undefined, () => Promise.reject(new Error("asked")));
        for (const again of [args, args.map((each) => each === ARGS[3] ? "said another way" : each)]) {
          expect(await said(() => unasked("", again))).toBe("CT-1: this patch is already recorded as revision 1, and the frozen files hold it. Nothing is written.\n");
        }
        expect(treeOf(at)).toEqual(after);
        expect(revisionsIn(at)).toHaveLength(1);
      });

      it("applies a patch again once its reverse was recorded, as a revision of its own", async () => {
        const at = fixture();
        const patch = applying(APPEND);
        const reverse = applying(unifiedDiff(TYPES, APPENDED, FROZEN_TYPES));
        for (const args of [patch, reverse, patch]) await said(() => quiet("", args));
        expect(treeOf(at).types).toBe(APPENDED);
        expect(revisionsIn(at)?.map(({ patchSha256 }) => patchSha256)).toEqual([sha(APPEND), sha(unifiedDiff(TYPES, APPENDED, FROZEN_TYPES)), sha(APPEND)]);
      });

      it("is refused under the lock when the same command recorded it meanwhile", async () => {
        const at = fixture();
        const args = applying(APPEND);
        firstUpdate(async (transform, update) => {
          await said(() => quiet("", args));
          return update(transform);
        });
        expect(messageOf(await quiet("", args))).toContain(`'${TYPES}' already reads as this patch leaves it`);
        expect(treeOf(at).types).toBe(APPENDED);
        expect(revisionsIn(at)).toHaveLength(1);
      });

      it("is no repeat once a frozen file changed: that is refused as before", async () => {
        const at = fixture();
        const args = applying(APPEND);
        await said(() => quiet("", args));
        write(at.root, TYPES, "// theirs\n");
        expect(messageOf(await quiet("", args))).toContain(`'${TYPES}' holds neither its frozen bytes nor what this patch makes of them`);
        expect(treeOf(at).types).toBe("// theirs\n");
      });
    });

    it("refuses under the lock, before any write, when a subagent became active", async () => {
      const at = fixture();
      const before = treeOf(at);
      const message = messageOf(await createReviseContractHandler(appearsUnderTheLock().probe, async () => LOADS)("", applying(BOTH)));
      expect(message).toContain("became active before the Contract Revision");
      expect(message).not.toContain("put back");
      expect(treeOf(at)).toEqual(before);
    });
  });

  it("refuses malformed arguments with the usage", async () => {
    fixture();
    expect(await reviseContract("", ["--contract", "CT-1"])).toMatchObject({
      kind: "error",
      message: expect.stringContaining("Usage: helper revise-contract"),
    });
  });
});
