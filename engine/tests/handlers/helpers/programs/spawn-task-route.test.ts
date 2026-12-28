/**
 * Which program an issued spawn task belongs to is a property of the RUN — its
 * durable program registration — and never of the request shape or a caller's
 * claim. The one byte that class makes visible is the
 * `LOOM_REVIEW_CONTEXT: standalone` marker, and it is load-bearing: Pi's
 * reserved lifecycle gates read it to keep a Standalone Review's children out of
 * an active TaskGraph (ADR-0024/ADR-0067).
 *
 * So every request, extraction-only included, reads the run's registration, and
 * the render fails closed when the run cannot prove its program: the marker is a
 * lifecycle fact, so an extraction-only request is not a weaker case. A batch of
 * one run's requests is classified from one read. These tests pin the
 * derivation on real run directories: one request rendered under two runs (the
 * marker is the only byte the run contributes), a genuine standalone issuance,
 * the three ways a run can fail to prove its program, and the one read a batch
 * makes.
 */
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import { parseRegisteredFacadeProgram, type RegisteredFacadeProgram } from "../../../../src/handlers/helpers/programs/registration";
import {
  renderExtractionOnlyTask,
  renderIssuedRequestBatch,
  renderIssuedRequestHead,
  renderIssuedRequestHeads,
  renderIssuedRequestTask,
} from "../../../../src/handlers/helpers/programs/spawn-task";
import { parseStandaloneDispositionStartBytes, registerStandaloneDisposition, withFixRoundConvergence } from "../../../../src/core/standalone-disposition-machine";
import { nonEmptyOf } from "../../../../src/core/orchestration-contract";
import { parseOrchestrationRunId } from "../../../../src/core/orchestration-contract/identity";
import { prepareStandaloneLineageSource } from "../../../../src/core/standalone-review";
import { standaloneOriginReference } from "../../../../src/core/standalone-finding-origin";
import { parseSecurityFindings } from "../../../../src/core/security-findings";
import { STANDALONE_REVIEW_CONTEXT_MARKER } from "../../../../src/core/review-output";
import { registerPanelJudging } from "../../../../src/core/panel-judging";
import { parseAuditReference, planVerificationStart, registerSecurityVerification } from "../../../../src/core/security-verification";
import { createRunDirectory, type RunDirHandle } from "../../../../src/orchestration/run-directory-handle";
import { canonicalTempDir } from "../../../fixtures/canonical-temp-dir";
import { value } from "../../../fixtures/parse-result";
import { firstRoundDeclaration, fixRoundConvergenceFixture } from "../../../fixtures/standalone-disposition-publication";
import { catalogAuthority, reviewerAuthority } from "../../../fixtures/reviewer-request";
import { nativeLegacyRepository, startNativeLegacyReviewIn } from "../../../fixtures/standalone-native-history";
import { standaloneFixture } from "../../../fixtures/standalone-remediation-authority";
import { aConfirmedFinding } from "../../../security/fixtures";

const MARKER = STANDALONE_REVIEW_CONTEXT_MARKER;

/** A render with its own run directory elided, so two runs' texts compare on
 *  everything that is not run identity. */
const runRelative = (task: string, handle: RunDirHandle): string =>
  task.split(handle.runDirectory).join("<run>");

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const freshRunsRoot = (): string => {
  const runsRoot = canonicalTempDir("loom-spawn-task-route-");
  roots.push(runsRoot);
  return runsRoot;
};

/** A genuine archived standalone review over a fresh Git project: its
 *  registration is the production preparation's own frozen standalone program,
 *  and its requests are that program's minted roster. */
async function standaloneRun(): Promise<Readonly<{ handle: RunDirHandle; reviewerTask: string }>> {
  const project = nativeLegacyRepository("route-project");
  roots.push(project);
  const handle = value(createRunDirectory(freshRunsRoot(), "run.route-standalone"));
  const started = await startNativeLegacyReviewIn(project, handle);
  const reviewer = started.action.requests.find(({ authority }) =>
    authority.role === "code-reviewer" && authority.attempt === 1);
  if (reviewer === undefined) throw new Error("standalone fixture issued no code-reviewer request");
  return Object.freeze({ handle, reviewerTask: reviewer.task });
}

/** A run registered with `registration`, with nothing else staged. */
async function registeredRun(run: string, registration: unknown): Promise<RunDirHandle> {
  const handle = value(createRunDirectory(freshRunsRoot(), run));
  value(await handle.registerProgram(registration));
  return handle;
}

/** A run registered as a Wave Gate program, with nothing else staged. */
const waveRun = (): Promise<RunDirHandle> => registeredRun("run.route-wave", {
  schemaVersion: 1, kind: "wave-gate", input: { wave: 1 }, taskIds: ["T1"], authorityDigest: "d".repeat(64),
});

/** An archived (schema-1) remediation registration: its record is its input. */
const remediationRun = (): Promise<RunDirHandle> => registeredRun("run.route-remediation", {
  schemaVersion: 1, kind: "remediation", input: { sourceRunsRoot: "/runs", sourceRun: "run.source", supportPaths: [] },
});

/** A standalone disposition registered through its one constructor, over a
 *  genuine published standalone result whose one advisory it accepts. */
async function dispositionRun(): Promise<RunDirHandle> {
  const bytes = (record: unknown) => new TextEncoder().encode(JSON.stringify(record));
  const source = value(prepareStandaloneLineageSource(standaloneFixture(["a.ts"], false,
    { firstTranscript: "CRITICAL_COUNT: 0\nADVISORY_COUNT: 1\nADVISORY: bounded advisory" }).input.standaloneResult, "/owned/source"));
  const declared = firstRoundDeclaration(source.publication,
    source.inventory.map((row) => ({ origin: standaloneOriginReference(row.origin), decision: "accepted" as const, reason: "Declared reason" })));
  const start = value(parseStandaloneDispositionStartBytes(bytes(declared)));
  const input = value(withFixRoundConvergence(start, fixRoundConvergenceFixture(nonEmptyOf(source.publication))));
  return registeredRun("run.route-disposition", value(registerStandaloneDisposition("run.route-disposition", input)));
}

/** A security verification registered through its one constructor, for the
 *  brief its planner derives from one confirmed finding. Its run is named by
 *  the plan, as the program requires. */
async function securityVerificationRun(): Promise<RunDirHandle> {
  const audit = value(parseAuditReference({
    locator: "/audits/run-1", runId: "run-1", ledgerDigest: "1".repeat(64), findingsDigest: "2".repeat(64),
  }));
  const findings = value(parseSecurityFindings([aConfirmedFinding({ fingerprint: "api/login:sqli-email" })]));
  const plan = value(planVerificationStart({ audit, wave: 1, findings, verdicts: [], observe: () => "absent" }));
  if (plan === null) throw new Error("security verification fixture planned no run");
  return registeredRun(plan.run, value(registerSecurityVerification(plan.run, plan.input, plan.briefs)));
}

/** An architecture panel's judging registered through its one constructor. */
const panelJudgingRun = (): Promise<RunDirHandle> => registeredRun("run.route-judging", registerPanelJudging(
  value(parseOrchestrationRunId("run.route-judging")), { schemaVersion: 1, manifest: "panel-runs/run.route-judging/manifest.json", designers: 2 },
  [{ path: "manifest.json", digest: "a".repeat(64) }]));

/** A run whose registration storage cannot be read at all. */
function unavailableProgramRun(): RunDirHandle {
  const handle = value(createRunDirectory(freshRunsRoot(), "run.route-unavailable"));
  writeFileSync(join(handle.runDirectory, "program.json"), "{ not json");
  return handle;
}

/** A run claiming a program kind whose record does not parse. */
async function invalidProgramRun(): Promise<RunDirHandle> {
  const handle = value(createRunDirectory(freshRunsRoot(), "run.route-invalid"));
  const registered = await handle.registerProgram({ kind: "wave-gate", schemaVersion: 1, input: { wave: 1 } });
  if (!registered.ok) throw new Error(registered.error.message);
  return handle;
}

/** A run whose durable record claims no facade program at all. */
async function unclaimedProgramRun(): Promise<RunDirHandle> {
  const handle = value(createRunDirectory(freshRunsRoot(), "run.route-unclaimed"));
  const registered = await handle.registerProgram({ kind: "code-implementation", schemaVersion: 1 });
  if (!registered.ok) throw new Error(registered.error.message);
  return handle;
}

/** The render's refusal, as its bounded message. */
const refusal = (render: () => unknown): string => {
  try {
    render();
  } catch (error) {
    if (!(error instanceof Error)) throw new Error(`render refused with a non-Error: ${String(error)}`);
    return error.message;
  }
  throw new Error("render was expected to fail closed but produced a task");
};

describe("the run's registered program decides the issued task's class", () => {
  const judge = catalogAuthority({
    role: "arch-judge-agent", program: "refutation-panel",
    requestId: "request:route-judge", slotId: "slot:route-judge",
  });

  it("paints the marker from the run, not from the request: one request, two runs, one differing line", async () => {
    const { handle: standalone } = await standaloneRun();
    const wave = await waveRun();
    const standaloneTask = renderIssuedRequestTask({ handle: standalone, authority: judge, emissionAuthority: null }).task;
    const waveTask = renderIssuedRequestTask({ handle: wave, authority: judge, emissionAuthority: null }).task;

    expect(standaloneTask.startsWith(`${MARKER}\n`)).toBe(true);
    // The marker line is the only byte the run's CLASS contributes: elide each
    // render's own run path, drop the marker line, and the texts agree exactly.
    expect(runRelative(standaloneTask, standalone).slice(`${MARKER}\n`.length)).toBe(runRelative(waveTask, wave));
    expect(waveTask).not.toContain(MARKER);
  });

  // Every program kind a run can register, each through its own constructor.
  // The table is total over `RegisteredFacadeProgram["kind"]`: a new program
  // kind is a compile error here until it states which class it renders.
  const PROGRAM_RUNS: Readonly<Record<RegisteredFacadeProgram["kind"], () => Promise<RunDirHandle>>> = {
    "standalone-review": async () => (await standaloneRun()).handle,
    "wave-gate": waveRun,
    "security-verification": securityVerificationRun,
    "architecture-panel": panelJudgingRun,
    "remediation": remediationRun,
    "standalone-disposition": dispositionRun,
  };

  it.each(Object.keys(PROGRAM_RUNS) as RegisteredFacadeProgram["kind"][])(
    "a %s registration decides the marker: only a standalone review renders it",
    async (kind) => {
      const handle = await PROGRAM_RUNS[kind]();
      // The fixture is the kind it claims: a row that parsed as another kind (or
      // as unclaimed) would test nothing.
      const parsed = parseRegisteredFacadeProgram(value(handle.readProgramRegistration()));
      expect(parsed.kind === "registered" && parsed.program.kind).toBe(kind);
      const task = renderIssuedRequestTask({ handle, authority: judge, emissionAuthority: null }).task;
      expect(task.startsWith(`${MARKER}\n`)).toBe(kind === "standalone-review");
      expect(task.split("\n").filter((line) => line === MARKER)).toHaveLength(kind === "standalone-review" ? 1 : 0);
    },
    60_000,
  );

  it("takes no caller-supplied route: the render input names only the run, the request, the emission authority and the appendix", () => {
    expectTypeOf<keyof Parameters<typeof renderIssuedRequestTask>[0]>()
      .toEqualTypeOf<"handle" | "authority" | "emissionAuthority" | "appendix">();
  });

  it("renders a standalone run's own roster request as its publication issued it, and a re-render is byte-identical", async () => {
    const { handle, reviewerTask } = await standaloneRun();
    expect(reviewerTask.startsWith(`${MARKER}\n`)).toBe(true);
    const reviewer = value(handle.readIssuedRequests()).find(({ role }) => role === "code-reviewer");
    if (reviewer === undefined) throw new Error("standalone run issued no code-reviewer request");
    // Publication rendered the head; the retry facade owns the tail. For an
    // attempt-1 request the two are the same task.
    const rerendered = renderIssuedRequestTask({ handle, authority: reviewer, emissionAuthority: null }).task;
    expect(rerendered).toBe(reviewerTask);
  });

  it.each([
    ["unavailable", unavailableProgramRun, "reviewer bootstrap registration is unavailable: "],
    ["invalid", invalidProgramRun, "reviewer bootstrap registration is invalid: "],
    ["unclaimed", unclaimedProgramRun, "reviewer bootstrap requires parsed program registration"],
  ] as const)("refuses a %s program registration for an eligible AND an ineligible request", async (_label, run, prefix) => {
    const handle = await run();
    const ineligible = refusal(() => renderIssuedRequestTask({ handle, authority: judge, emissionAuthority: null }));
    const eligible = refusal(() => renderIssuedRequestTask({
      handle, authority: reviewerAuthority("wave-gate", "request:route-wave-reviewer"), emissionAuthority: null,
    }));
    // Both arms refuse with the SAME words: an extraction-only request is not a
    // weaker case, because its class is a lifecycle fact read from the run.
    expect(eligible).toBe(ineligible);
    if (prefix.endsWith(": ")) {
      expect(ineligible.startsWith(prefix)).toBe(true);
      expect(ineligible.length).toBeGreaterThan(prefix.length);
    } else {
      expect(ineligible).toBe(prefix);
    }
  });

  // An emission-eligible reviewer request is issued only under a review program:
  // every other registered kind refuses it with the bootstrap refusal, while the
  // same run still renders an ineligible request.
  it.each(["security-verification", "architecture-panel", "remediation", "standalone-disposition"] as const)(
    "refuses an emission-eligible reviewer request on a %s run, which is not a review program",
    async (kind) => {
      const handle = await PROGRAM_RUNS[kind]();
      const reviewer = reviewerAuthority("wave-gate", "request:route-non-review-reviewer");
      expect(refusal(() => renderIssuedRequestTask({ handle, authority: reviewer, emissionAuthority: null })))
        .toBe("reviewer bootstrap requires parsed program registration");
      expect(renderIssuedRequestTask({ handle, authority: judge, emissionAuthority: null }).task).not.toContain(MARKER);
    },
    60_000,
  );
});

it("refuses an architecture panel's judge on a run of any other program", async () => {
  const wave = await waveRun();
  const authority = catalogAuthority({ role: "arch-judge-agent", program: "architecture-panel", requestId: "request:route-panel-judge" });
  expect(refusal(() => renderIssuedRequestTask({ handle: wave, authority, emissionAuthority: null }))).toBe("a judge is issued only by a registered architecture-panel run");
});

describe("a batch of one run's requests is classified from one read of its registration", () => {
  /** `handle`, with every read of its program registration counted. */
  const countingRegistrationReads = (handle: RunDirHandle): Readonly<{ handle: RunDirHandle; reads: () => number }> => {
    let reads = 0;
    return Object.freeze({
      handle: Object.freeze({
        ...handle,
        readProgramRegistration: (maximumBytes?: number) => {
          reads += 1;
          return handle.readProgramRegistration(maximumBytes);
        },
      }),
      reads: () => reads,
    });
  };

  const judges = [1, 2, 3].map((ordinal) => catalogAuthority({
    role: "arch-judge-agent", program: "refutation-panel",
    requestId: `request:route-batch-judge-${ordinal}`, slotId: `slot:route-batch-judge-${ordinal}`,
  }));

  it("reads the registration once for a whole batch, and renders each request as its single render does", async () => {
    const counted = countingRegistrationReads(await waveRun());
    const batch = renderIssuedRequestBatch(counted.handle, judges.map((authority) => ({ authority, emissionAuthority: null })));
    expect(counted.reads()).toBe(1);

    const singles = judges.map((authority) => renderIssuedRequestTask({ handle: counted.handle, authority, emissionAuthority: null }));
    expect(counted.reads()).toBe(1 + judges.length);
    expect(batch).toEqual(singles);
  });

  it("classifies a standalone run's batch from that one read: every head and task carries the marker", async () => {
    const { handle } = await standaloneRun();
    const counted = countingRegistrationReads(handle);
    const heads = renderIssuedRequestHeads(counted.handle, judges.map((authority) => ({ authority, emissionAuthority: null })));
    const tasks = renderIssuedRequestBatch(counted.handle, judges.map((authority) => ({ authority, emissionAuthority: null })));
    expect(counted.reads()).toBe(2);
    for (const { task } of [...heads, ...tasks]) expect(task.startsWith(`${MARKER}\n`)).toBe(true);
  });

  it("reads nothing for an empty batch, and refuses a non-empty one on an unreadable registration", () => {
    const handle = unavailableProgramRun();
    expect(renderIssuedRequestBatch(handle, [])).toEqual([]);
    expect(refusal(() => renderIssuedRequestBatch(handle, [{ authority: judges[0], emissionAuthority: null }])))
      .toMatch(/^reviewer bootstrap registration is unavailable: /);
  });

  it("takes no program from its caller: every render entry point names the run and its requests only", () => {
    // Pi's dispatch re-renders through `renderIssuedRequestHead`; no entry point
    // can be handed a program, so the class it compares against is always the
    // registration's.
    expectTypeOf<keyof Parameters<typeof renderIssuedRequestHead>[0]>()
      .toEqualTypeOf<"handle" | "authority" | "emissionAuthority">();
    expectTypeOf<Parameters<typeof renderIssuedRequestBatch>[0]>().toEqualTypeOf<RunDirHandle>();
    expectTypeOf<keyof Parameters<typeof renderIssuedRequestBatch>[1][number]>()
      .toEqualTypeOf<"authority" | "emissionAuthority" | "appendix">();
    expectTypeOf<keyof Parameters<typeof renderIssuedRequestHeads>[1][number]>()
      .toEqualTypeOf<"authority" | "emissionAuthority">();
    expectTypeOf<keyof Parameters<typeof renderExtractionOnlyTask>[0]>()
      .toEqualTypeOf<"handle" | "authority" | "appendix">();
  });
});
