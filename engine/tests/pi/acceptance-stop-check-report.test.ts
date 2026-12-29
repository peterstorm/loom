/**
 * Pi runs the stop checks report-only, at the call site that settles an
 * implementation result: a failing owed acceptance testcase is one operator
 * line, never a block and never a processing error, and a result without a
 * Task runs nothing. The child's epoch here records no writes, so the affected
 * check is off and only the acceptance check runs.
 */
import { attemptDigest, attemptRootAt } from "../fixtures/attempt-code-root";
import { rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { legacyReservedSlot, parseReservedSlot } from "../../../pi/reserved-slot";
import { endedImplementationOf, piStopResponse, reportImplementationStopChecks, type EndedImplementation } from "../../../pi/subagent-stop";
import { STILL_FAILED } from "../../src/core/open-stop-checks";
import { openStopChecksPath, readKeptStopChecks } from "../../src/orchestration/open-stop-checks-store";
import { STOP_CHECK_NOTES_HEADING } from "../../src/core/stop-check-note";
import {
  REPORT_ONLY_STOP_CHECK_PORTS,
  type StopCheckShellPorts,
} from "../../src/handlers/subagent-stop/acceptance-stop-check";
import type { LedgerObservation } from "../../src/core/red-then-green-types";
import { freezeVerificationManifest } from "../../src/core/verification-manifest";
import type { TaskGraph } from "../../src/types";
import { parseCanonicalRepositoryRoot } from "../../src/utils/workspace-digest";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { contract, frozenPaths, surface, task } from "../fixtures/contract-status-fixtures";
import { heldAuthority } from "../fixtures/graph-agents";
import { observedRun } from "../fixtures/stop-check-runners";

const SURFACE = surface("payload");
const REPORT = ".loom/completion-reports/acceptance.junit.xml";
const NAME = "AS-001: one valid call wins";

function graph(): TaskGraph {
  const manifest = freezeVerificationManifest(new TextEncoder().encode(JSON.stringify({
    schemaVersion: 2, kind: "loom-verification-manifest", checks: [],
    acceptanceRunner: { executable: "vitest", args: ["run", "{files}"], cwd: ".", timeoutMs: 60_000, report: { kind: "required-file", path: REPORT } },
  })));
  if (!manifest.ok) throw new Error(manifest.error.errors.join("; "));
  return {
    current_phase: "execute", phase_artifacts: {}, skipped_phases: [], spec_file: null, plan_file: "plan.md", wave_gates: {},
    tasks: [task("T1", 1, [SURFACE.types, SURFACE.acceptance]), task("T2", 2, ["src/payload.ts"], ["AS-001"])],
    acceptance_contracts: [contract({
      id: "CT-1", surface: SURFACE, anchors: ["AS-001"],
      freeze: { state: "frozen", wave: 1, paths: frozenPaths(SURFACE, "a"), roster: [{ file: SURFACE.acceptance, name: NAME, anchors: ["AS-001"] }] as never },
    })],
    verification_manifest: manifest.value,
  };
}

const failingReport = new TextEncoder().encode(
  `<testsuites><testsuite name="s" tests="1"><testcase classname="${SURFACE.acceptance}" name="${NAME}">` +
  `<failure type="AssertionError"/></testcase></testsuite></testsuites>`);

const root = (() => {
  const parsed = parseCanonicalRepositoryRoot(canonicalTempDir("loom-pi-stop-check-"));
  if (!parsed.ok) throw new Error("root fixture");
  return parsed.value;
})();

/** The report-only ports, with a runner that reports the owed testcase failing. */
function failingPorts(): StopCheckShellPorts & { runs: number } {
  const value = {
    ...REPORT_ONLY_STOP_CHECK_PORTS,
    runs: 0,
    attemptRoot: () => ({ ok: true as const, root: attemptRootAt(root) }),
    acquireRunner: () => ({ kind: "acquired" as const, release: () => null }),
    readReport: () => failingReport,
    runCheck: async (check) => {
      value.runs++;
      return observedRun(check, failingReport, { ending: { exitCode: 1, timedOut: false, signal: null } });
    },
  } satisfies StopCheckShellPorts & { runs: number };
  return value;
}

/** The ended child worked on T2, and its reservation names no attempt. */
const ENDED: EndedImplementation = { taskId: "T2", attempt: null };

/** The child's epoch: read, with no writes, so no file changed. */
const NO_WRITES: LedgerObservation = { kind: "read", events: [] };

const manager = (load: () => TaskGraph) => ({ load, getPath: () => "/repo/.pi/state/active_task_graph.json" });

afterEach(() => vi.restoreAllMocks());

describe("Pi reportImplementationStopChecks", () => {
  it("prints a failing owed testcase as one report-only line and resolves, never blocking", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const ports = failingPorts();
    const note = await reportImplementationStopChecks(manager(graph), ENDED, NO_WRITES, ports);
    expect(note?.taskId).toBe("T2");
    expect(note?.message).toMatch(/^stop checks \(report-only on Pi; the agent has already ended\): T2\n/);
    expect(note?.message).toContain(NAME);
    expect(stderr).toHaveBeenCalledWith(`loom(pi): ${note?.message}\n`);
    expect(ports.runs).toBe(1);
  });

  it("leaves what the ended agent did not answer as the attempt's Open Stop Checks (ADR-0171)", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const attempt = attemptDigest("a");
    try {
      await reportImplementationStopChecks(manager(graph), { taskId: "T2", attempt }, NO_WRITES, failingPorts());
      // Reported, never held: no hold is counted.
      expect(readKeptStopChecks(attempt)).toEqual({ ok: true, value: { open: [{ check: "acceptance", standing: STILL_FAILED }], holds: 0 } });
    } finally {
      rmSync(openStopChecksPath(attempt), { force: true });
    }
  });

  it("takes the Task and its attempt from the result's reserved slot, and no attempt from a slot without exact authority", () => {
    const authority = heldAuthority("T2", "2026-12-24T00:00:00.000Z", { wave: 2 });
    const exact = parseReservedSlot({
      agentType: "code-implementer-agent", taskId: "T2", implementationAuthority: authority, reviewAuthority: null, specCheckAuthority: null,
    });
    if (!exact.ok) throw new Error(exact.error);
    expect(endedImplementationOf(exact.value)).toEqual({ taskId: "T2", attempt: authority.authorityDigest });
    expect(endedImplementationOf(legacyReservedSlot("code-implementer-agent", "T2"))).toEqual({ taskId: "T2", attempt: null });
    expect(endedImplementationOf(legacyReservedSlot("code-implementer-agent", null))).toBeNull();
    expect(endedImplementationOf(undefined)).toBeNull();
  });

  it("runs nothing for a result with no Task", async () => {
    const ports = failingPorts();
    expect(await reportImplementationStopChecks(manager(graph), null, NO_WRITES, ports)).toBeNull();
    expect(ports.runs).toBe(0);
  });

  it("turns an unloadable graph into a note instead of a thrown processing error", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const note = await reportImplementationStopChecks(manager(() => { throw new Error("state file is corrupt"); }), ENDED, NO_WRITES, failingPorts());
    expect(note?.message).toContain("crashed and did not decide: state file is corrupt");
  });

  it("keeps no block count, so a repeated failure is reported every time", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const ports = failingPorts();
    for (let stop = 0; stop < 5; stop++) {
      expect((await reportImplementationStopChecks(manager(graph), ENDED, NO_WRITES, ports))?.message).toContain("report-only on Pi");
    }
  });
});

describe("the parent model sees each Pi stop-check note (#121)", () => {
  it("sends the bare report line to an injected operator sink instead of stderr", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const lines: string[] = [];
    const note = await reportImplementationStopChecks(manager(graph), ENDED, NO_WRITES, failingPorts(), (line) => lines.push(line));
    expect(lines).toEqual([note?.message]);
    expect(stderr).not.toHaveBeenCalled();
  });

  const note = { taskId: "T2", message: "stop checks (report-only on Pi; the agent has already ended): T2\n- failing" };
  const original = { content: [{ type: "text" as const, text: "child output" }] };

  it("appends the notes to the batch's own result, leaving isError as Pi reported it", () => {
    expect(piStopResponse(original, [], [note])).toEqual({
      content: [{ type: "text", text: "child output" }, { type: "text", text: `${STOP_CHECK_NOTES_HEADING}\n- T2: stop checks (report-only on Pi; the agent has already ended): T2\n  - failing` }],
    });
  });

  it("keeps the notes after the processing errors that replace the result", () => {
    const response = piStopResponse(original, ["settlement refused"], [note]);
    expect(response).toMatchObject({ isError: true });
    expect(response?.content.map((item) => (item as { text: string }).text)).toEqual([
      "Loom Pi subagent evidence processing failed:\n- settlement refused",
      expect.stringContaining(STOP_CHECK_NOTES_HEADING),
    ]);
  });

  it("leaves the result untouched with neither", () => {
    expect(piStopResponse(original, [], [])).toBeUndefined();
  });
});
