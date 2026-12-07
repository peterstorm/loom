/**
 * Advisory dispositions (ADR-0090, ADR-0131): the record and its State File
 * parser, the one advisory derivation (own, routed and spec-check HIGH), the
 * closure rule approval reads, the line anchors, the prior selector with claim
 * inheritance, and the pure operation that records decisions.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  advisoryDecisionTasks,
  advisoryDisposition,
  anchorDigest,
  anchorHolds,
  deferralsTargeting,
  dispositionAnchor,
  effectiveDisposition,
  inboundDeferrals,
  issuedPriorFindings,
  openAdvisories,
  parseAdvisoryDispositions,
  specCheckHighIdentity,
  standingDispositions,
  taskAdvisoryObligations,
  waveAdvisories,
  type AdvisoryDisposition,
  type AdvisoryDispositionInput,
} from "../../src/core/advisory-disposition";
import { parseDispositionInput, recordAdvisoryDispositions } from "../../src/core/advisory-disposition-record";
import { REVIEWER_PROTOCOL_V2 } from "../../src/core/reviewer-contract";
import { capturedSpecCheck } from "../../src/core/spec-check";
import { waveAdvisoryApprovalRefusal } from "../../src/core/wave-gate-membership";
import type { RegisteredWaveGateProgram } from "../../src/core/wave-gate-program";
import { reviewedWorkspaceObservation, type ReviewedArtifact, type ReviewedWorkspaceObservation } from "../../src/core/reviewed-workspace";
import { parseTaskGraph } from "../../src/state-file-wire";
import type { Finding, Task, TaskGraph } from "../../src/types";
import { findingFixture as finding } from "../fixtures/finding";
import { graphFixture, taskFixture } from "../fixtures/task-lifecycle";
import { value } from "../fixtures/parse-result";
import { storedDisposition } from "../fixtures/stored-disposition";

const DIGEST = "a".repeat(64);

const ADVISORY = finding("code-reviewer-1", "advisory");
const ELSEWHERE = finding("code-reviewer-2", "advisory", "README.md");
const CRITICAL = finding("code-reviewer-3", "critical");

const task = (id: string, findings: readonly Finding[] | undefined, extra: Partial<Task> = {}): Task => taskFixture({
  id, description: `${id} work`, agent: "code-implementer-agent", wave: 1, depends_on: [],
  status: "implemented", file_list: [`src/${id.toLowerCase()}.ts`], files_modified: [`src/${id.toLowerCase()}.ts`],
  ...(findings === undefined ? {} : {
    findings,
    critical_findings: findings.filter(({ severity }) => severity === "critical").map(({ claim }) => claim),
    advisory_findings: findings.filter(({ severity }) => severity === "advisory").map(({ claim }) => claim),
  }),
  ...extra,
});

const observe = (taskId: string, files: Readonly<Record<string, string | null>>): ReviewedWorkspaceObservation =>
  value(reviewedWorkspaceObservation(taskId, Object.keys(files), Object.entries(files).map(([path, text]) =>
    ({ path, bytes: text === null ? null : Buffer.from(text) }))));

const artifacts = (files: Readonly<Record<string, string | null>>): readonly ReviewedArtifact[] => observe("T1", files).artifacts;

const FINDING_REF = { kind: "finding", taskId: "T1", findingId: "code-reviewer-1" } as const;
const LINES_ANCHOR = { kind: "lines", file: "src/t1.ts", lineCount: 3, digest: DIGEST } as const;

const input = (overrides: Partial<AdvisoryDispositionInput> = {}): AdvisoryDispositionInput => ({
  wave: 1, advisory: FINDING_REF, decision: "deferred", reason: "out of scope",
  target: { kind: "task", taskId: "T4" }, anchor: LINES_ANCHOR, ...overrides,
});

const disposition = (overrides: Partial<AdvisoryDispositionInput> = {}): AdvisoryDisposition => value(advisoryDisposition(input(overrides)));
const fixed = (advisory: unknown = FINDING_REF, wave = 1): AdvisoryDisposition =>
  disposition({ wave, advisory, decision: "fixed", target: null, anchor: null });

/** A version 1 record exactly as ADR-0090 wrote it. */
const LEGACY = {
  schemaVersion: 1, wave: 1, taskId: "T1", findingId: "code-reviewer-1", decision: "deferred",
  reason: "later", target: "Wave 3 codec follow-up", anchor: DIGEST,
} as const;

const LEGACY_RECORD = storedDisposition(LEGACY);

describe("advisoryDisposition: the one constructor of a current record", () => {
  it("builds each arm in the State File field order", () => {
    expect(JSON.stringify(disposition())).toBe(JSON.stringify({
      schemaVersion: 2, wave: 1, advisory: FINDING_REF, decision: "deferred", reason: "out of scope",
      target: { kind: "task", taskId: "T4" }, anchor: LINES_ANCHOR,
    }));
    expect(fixed()).toMatchObject({ decision: "fixed", target: null, anchor: null });
    expect(disposition({ decision: "dismissed", target: null })).toMatchObject({ decision: "dismissed", target: null, anchor: LINES_ANCHOR });
    expect(disposition({ target: { kind: "after-run" } })).toMatchObject({ target: { kind: "after-run" } });
    const spec = { kind: "spec-check-high", claim: "FR-002 is only partly met" } as const;
    expect(disposition({ advisory: spec, anchor: null })).toMatchObject({ advisory: spec, decision: "deferred", anchor: null });
    expect(disposition({ advisory: spec, decision: "dismissed", target: null, anchor: null })).toMatchObject({ decision: "dismissed" });
  });

  it.each<[string, Partial<AdvisoryDispositionInput>]>([
    ["a Wave below 1", { wave: 0 }],
    ["an advisory that is not an object", { advisory: "T1:code-reviewer-1" }],
    ["a Task id that is not T<n>", { advisory: { ...FINDING_REF, taskId: "task-1" } }],
    ["a Finding id with a colon", { advisory: { ...FINDING_REF, findingId: "T1:x" } }],
    ["an advisory with an extra field", { advisory: { ...FINDING_REF, file: "src/t1.ts" } }],
    ["a blank spec-check claim", { advisory: { kind: "spec-check-high", claim: " " }, anchor: null }],
    ["an unknown decision", { decision: "ignored" }],
    ["a blank reason", { reason: "  " }],
    ["a reason that is too long", { reason: "x".repeat(501) }],
    ["a deferral without a target", { target: null }],
    ["a free-text target", { target: "Wave 3" }],
    ["a target naming no Task id", { target: { kind: "task", taskId: "EventId catalogue Task" } }],
    ["a target on a dismissal", { decision: "dismissed" }],
    ["a target on a fix", { decision: "fixed", anchor: null }],
    ["a deferred Finding without an anchor", { anchor: null }],
    ["a spec-check HIGH with an anchor", { advisory: { kind: "spec-check-high", claim: "c" } }],
    ["a fixed decision with an anchor", { decision: "fixed", target: null }],
    ["a malformed anchor digest", { anchor: { ...LINES_ANCHOR, digest: "A".repeat(64) } }],
    ["a lines anchor wider than five lines", { anchor: { ...LINES_ANCHOR, lineCount: 6 } }],
    ["an unknown anchor kind", { anchor: { kind: "region", digest: DIGEST } }],
  ])("refuses %s", (_label, overrides) => {
    expect(advisoryDisposition(input(overrides)).ok).toBe(false);
  });
});

describe("parseAdvisoryDispositions: the State File field", () => {
  it("is absent when absent, keeps a version 1 record's exact bytes, and round-trips a version 2 record", () => {
    expect(parseAdvisoryDispositions(undefined)).toEqual({ ok: true, value: undefined });
    const records = [LEGACY, disposition(), fixed()];
    const parsed = value(parseAdvisoryDispositions(JSON.parse(JSON.stringify(records))));
    expect(JSON.stringify(parsed)).toBe(JSON.stringify(records));
  });

  it.each<[string, unknown]>([
    ["a non-array", { 0: {} }],
    ["a non-object entry", ["x"]],
    ["an unknown field on a current record", [{ ...disposition(), note: "x" }]],
    ["a current record missing its anchor", [{ ...disposition(), anchor: undefined }]],
    ["a version 1 record with a current field", [{ ...LEGACY, advisory: FINDING_REF }]],
    ["an unsupported schemaVersion", [{ ...disposition(), schemaVersion: 3 }]],
    ["a current record the constructor refuses", [{ ...disposition(), target: "T4" }]],
    ["a version 1 deferral without its anchor", [{ ...LEGACY, anchor: null }]],
  ])("refuses %s", (_label, raw) => {
    expect(parseAdvisoryDispositions(JSON.parse(JSON.stringify(raw))).ok).toBe(false);
  });

  it("loads on the TaskGraph, and refuses a graph whose record the constructor refuses", () => {
    const base = graphFixture([task("T1", [ADVISORY])]);
    const records = [LEGACY, disposition()];
    const loaded = parseTaskGraph(JSON.parse(JSON.stringify({ ...base, advisory_dispositions: records })));
    expect(loaded.ok && JSON.stringify(loaded.value.advisory_dispositions)).toBe(JSON.stringify(records));
    const refused = parseTaskGraph(JSON.parse(JSON.stringify({ ...base, advisory_dispositions: [{ ...disposition(), anchor: null }] })));
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toContain("advisory_dispositions[0]");
  });
});

/** Wave 1: T1 (own Findings), T2 (legacy claims); Wave 2: T4 and T5, pending. */
const twoWaves = (extra: Partial<TaskGraph> = {}): TaskGraph => ({
  ...graphFixture([
    task("T1", [CRITICAL, ADVISORY, ELSEWHERE]),
    task("T2", undefined, { advisory_findings: ["first", " ", "second"] }),
    task("T4", [], { wave: 2, status: "pending" }),
    task("T5", [], { wave: 2, status: "pending" }),
  ]),
  ...extra,
});
const deferredTo = (taskId: string, advisory: unknown = FINDING_REF, wave = 1) =>
  disposition({ wave, advisory, target: { kind: "task", taskId } });
const atWave = (graph: TaskGraph, wave: number): TaskGraph => ({ ...graph, current_wave: wave });
const SPEC_HIGH = "FR-004 accepts an empty name";

describe("waveAdvisories: the one advisory derivation", () => {
  it("names a Task's advisory Findings, or its legacy claims when it stores none, in Task order", () => {
    expect(waveAdvisories(twoWaves(), 1).map(({ identity, file, subject }) => [identity, file, subject.kind])).toEqual([
      ["T1:code-reviewer-1", "src/t1.ts", "finding"],
      ["T1:code-reviewer-2", "README.md", "finding"],
      ["T2:legacy-advisory-1", null, "legacy-claim"],
      ["T2:legacy-advisory-2", null, "legacy-claim"],
    ]);
  });

  it("adds each deferral routed to the Wave's Tasks, then each HIGH line of its own captured spec-check, once", () => {
    const graph = twoWaves({
      advisory_dispositions: [deferredTo("T5", { ...FINDING_REF, findingId: "code-reviewer-2" }), deferredTo("T4")],
      spec_check: capturedSpecCheck({ wave: 2, runAt: "2026-12-07T00:00:00Z", criticalFindings: [], highFindings: [SPEC_HIGH, SPEC_HIGH] }),
    });
    expect(waveAdvisories(graph, 2).map(({ identity, subject }) => [identity, subject.kind])).toEqual([
      ["T1:code-reviewer-1", "inbound"],
      ["T1:code-reviewer-2", "inbound"],
      [specCheckHighIdentity(SPEC_HIGH), "spec-check-high"],
    ]);
    expect(specCheckHighIdentity(SPEC_HIGH)).toMatch(/^spec-check:high-[0-9a-f]{16}$/);
    expect(waveAdvisories(graph, 1).some(({ subject }) => subject.kind === "spec-check-high")).toBe(false);
    const failed = { ...graph, spec_check: { wave: 2, run_at: "x", verdict: "EVIDENCE_CAPTURE_FAILED" as const, error: "e", cause: "transcript" as const } };
    expect(waveAdvisories(failed, 2).some(({ subject }) => subject.kind === "spec-check-high")).toBe(false);
  });

  it("decides over every Task of the Wave, in graph order (advisoryDecisionTasks)", () => {
    const tasks = [task("T1", []), task("T2", [], { wave: 2 }), task("T3", [])];
    expect(advisoryDecisionTasks({ tasks }, 1).map(({ id }) => id)).toEqual(["T1", "T3"]);
  });
});

describe("inboundDeferrals: what an earlier Wave routed here", () => {
  it("routes only an earlier Wave's standing deferral of a still-active Finding to a Task of this Wave", () => {
    expect(inboundDeferrals(twoWaves({ advisory_dispositions: [deferredTo("T4")] }), 2).map(({ targetTaskId }) => targetTaskId)).toEqual(["T4"]);
    expect(inboundDeferrals(twoWaves({ advisory_dispositions: [deferredTo("T4", FINDING_REF, 2)] }), 2)).toEqual([]);
    expect(inboundDeferrals(twoWaves({ advisory_dispositions: [deferredTo("T4"), fixed()] }), 2)).toEqual([]);
    expect(inboundDeferrals(twoWaves({ advisory_dispositions: [LEGACY_RECORD] }), 2)).toEqual([]);
    const resolved = twoWaves({ advisory_dispositions: [deferredTo("T4")] });
    const withoutFinding = { ...resolved, tasks: resolved.tasks.map((t) => (t.id === "T1" ? { ...t, findings: [CRITICAL] } : t)) };
    expect(inboundDeferrals(withoutFinding, 2)).toEqual([]);
  });

  it("keeps a deferral routed while the target Wave re-decides it", () => {
    const graph = twoWaves({ advisory_dispositions: [deferredTo("T4"), disposition({ wave: 2, decision: "dismissed", target: null })] });
    expect(inboundDeferrals(graph, 2).map(({ identity }) => identity)).toEqual(["T1:code-reviewer-1"]);
  });
});

describe("openAdvisories: what still holds approval", () => {
  const reasons = (graph: TaskGraph, wave: number) => openAdvisories(graph, wave).map(({ advisory, reason }) => [advisory.identity, reason]);
  const wave1 = (records: readonly AdvisoryDisposition[]) =>
    reasons({ ...twoWaves({ advisory_dispositions: records }), tasks: twoWaves().tasks.filter(({ id }) => id !== "T2") }, 1);

  it("is every undecided advisory, and a fixed one stays open while it is active", () => {
    expect(wave1([])).toEqual([["T1:code-reviewer-1", "undecided"], ["T1:code-reviewer-2", "undecided"]]);
    expect(wave1([fixed()])).toEqual([["T1:code-reviewer-1", "fixed-unresolved"], ["T1:code-reviewer-2", "undecided"]]);
  });

  it("closes on a current deferral or a dismissal, but not on a version 1 deferral", () => {
    const other = { ...FINDING_REF, findingId: "code-reviewer-2" };
    expect(wave1([deferredTo("T4"), disposition({ advisory: other, decision: "dismissed", target: null })])).toEqual([]);
    expect(wave1([LEGACY_RECORD, disposition({ advisory: other, decision: "dismissed", target: null })]))
      .toEqual([["T1:code-reviewer-1", "legacy-deferral"]]);
  });

  it("holds a routed deferral until the target Wave decides it again, and never on fixed", () => {
    const routed = [deferredTo("T4")];
    expect(reasons(twoWaves({ advisory_dispositions: routed }), 2)).toEqual([["T1:code-reviewer-1", "awaiting-redecision"]]);
    expect(reasons(twoWaves({ advisory_dispositions: [...routed, fixed(FINDING_REF, 2)] }), 2))
      .toEqual([["T1:code-reviewer-1", "awaiting-redecision"]]);
    expect(reasons(twoWaves({ advisory_dispositions: [...routed, disposition({ wave: 2, decision: "dismissed", target: null })] }), 2)).toEqual([]);
  });
});

describe("dispositionAnchor and anchorHolds: the region a decision was made over", () => {
  const LINES = "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8";
  const at = (line: number | null, file: string | null = "src/t1.ts") => ({ file, line });

  it("anchors a Finding's line and two lines either side, held while that region appears anywhere in its file", () => {
    const anchor = dispositionAnchor(at(4), artifacts({ "src/t1.ts": LINES }));
    expect(anchor).toMatchObject({ kind: "lines", file: "src/t1.ts", lineCount: 5 });
    expect(anchorHolds(anchor, artifacts({ "src/t1.ts": `${LINES}\nappended` }))).toBe(true);
    expect(anchorHolds(anchor, artifacts({ "src/t1.ts": `inserted\n${LINES}` }))).toBe(true);
    expect(anchorHolds(anchor, artifacts({ "src/t1.ts": LINES.replace("l8", "L8") }))).toBe(true);
    expect(anchorHolds(anchor, artifacts({ "src/t1.ts": LINES.replace("l4", "L4") }))).toBe(false);
    expect(anchorHolds(anchor, artifacts({ "src/t1.ts": null }))).toBe(false);
    expect(dispositionAnchor(at(1), artifacts({ "src/t1.ts": LINES }))).toMatchObject({ lineCount: 3 });
  });

  it("anchors the whole file when the Finding names no line in it, and the reviewed set when it names no reviewed file", () => {
    const base = artifacts({ "src/t1.ts": "a", "src/t1.test.ts": "b" });
    expect(dispositionAnchor(at(null), base)).toEqual({ kind: "file", file: "src/t1.ts", digest: anchorDigest("src/t1.ts", base) });
    expect(dispositionAnchor(at(9), base)).toMatchObject({ kind: "file" });
    expect(dispositionAnchor(at(1, "README.md"), base)).toEqual({ kind: "task", digest: anchorDigest(null, base) });
    expect(anchorHolds(dispositionAnchor(at(null), base), artifacts({ "src/t1.ts": "a", "src/t1.test.ts": "B" }))).toBe(true);
    expect(anchorHolds(dispositionAnchor(at(null, null), base), artifacts({ "src/t1.ts": "a", "src/t1.test.ts": "B" }))).toBe(false);
  });

  it("anchors the whole file when the Finding's window recurs in it, so an edit to the region itself lapses it", () => {
    const lines = ["}", "", "}", "", "}", "", "}", "", "}", "", "const x = 1;"];
    const anchor = dispositionAnchor(at(3), artifacts({ "src/t1.ts": lines.join("\n") }));
    expect(anchor).toMatchObject({ kind: "file", file: "src/t1.ts" });
    // Line 3 edited: its old window still occurs at lines 5-9, so a lines anchor would have held.
    const edited = lines.map((line, index) => (index === 2 ? "};" : line)).join("\n");
    expect(anchorHolds(anchor, artifacts({ "src/t1.ts": edited }))).toBe(false);
    expect(dispositionAnchor(at(11), artifacts({ "src/t1.ts": lines.join("\n") }))).toMatchObject({ kind: "lines", lineCount: 3 });
  });

  it("always holds over the bytes it was taken from (property)", () => {
    fc.assert(fc.property(fc.array(fc.string({ maxLength: 6 }), { minLength: 1, maxLength: 12 }), fc.integer({ min: 1, max: 14 }),
      (lines, line) => {
        const bytes = artifacts({ "src/t1.ts": lines.join("\n") });
        expect(anchorHolds(dispositionAnchor(at(line), bytes), bytes)).toBe(true);
      }));
  });
});

describe("anchorDigest: the version 1 anchor", () => {
  const base = artifacts({ "src/t1.ts": "a", "src/t1.test.ts": "b" });
  it("follows the advisory's own reviewed file, else the whole reviewed set, and tells absent from present", () => {
    expect(anchorDigest("src/t1.ts", artifacts({ "src/t1.ts": "a", "src/t1.test.ts": "B" }))).toBe(anchorDigest("src/t1.ts", base));
    expect(anchorDigest("src/t1.ts", artifacts({ "src/t1.ts": "A", "src/t1.test.ts": "b" }))).not.toBe(anchorDigest("src/t1.ts", base));
    expect(anchorDigest(null, base)).toBe(anchorDigest("README.md", base));
    expect(anchorDigest("src/t1.ts", artifacts({ "src/t1.ts": null, "src/t1.test.ts": "b" }))).not.toBe(anchorDigest("src/t1.ts", base));
  });
});

describe("issuedPriorFindings and effectiveDisposition: the one prior selector", () => {
  const t1 = task("T1", [ADVISORY, CRITICAL, ELSEWHERE]);
  const bytes = artifacts({ "src/t1.ts": "line one\nline two" });
  const decided = (findingId: string, decision: "deferred" | "dismissed", over = bytes, file: string | null = "src/t1.ts") =>
    disposition({
      advisory: { ...FINDING_REF, findingId }, decision,
      target: decision === "deferred" ? { kind: "after-run" } : null,
      anchor: dispositionAnchor({ file, line: 1 }, over),
    });

  it("issues every active Finding when nothing is decided", () => {
    expect(issuedPriorFindings(t1, undefined, bytes)).toEqual([ADVISORY, CRITICAL, ELSEWHERE]);
  });

  it("leaves out a deferred or dismissed advisory while its lines hold, across an edit elsewhere in its file", () => {
    for (const decision of ["deferred", "dismissed"] as const) {
      const records = [decided("code-reviewer-1", decision)];
      expect(issuedPriorFindings(t1, records, bytes)).toEqual([CRITICAL, ELSEWHERE]);
      expect(issuedPriorFindings(t1, records, artifacts({ "src/t1.ts": "line one\nline two\nline three\nline four" })))
        .toEqual([CRITICAL, ELSEWHERE]);
      expect(issuedPriorFindings(t1, records, artifacts({ "src/t1.ts": "LINE ONE\nline two" }))).toEqual([ADVISORY, CRITICAL, ELSEWHERE]);
    }
  });

  it("keeps a version 1 record's whole-file meaning", () => {
    const legacy = storedDisposition({ ...LEGACY, decision: "dismissed", target: null, anchor: anchorDigest("src/t1.ts", bytes) });
    expect(issuedPriorFindings(t1, [legacy], bytes)).toEqual([CRITICAL, ELSEWHERE]);
    expect(issuedPriorFindings(t1, [legacy], artifacts({ "src/t1.ts": "line one\nline two\nmore" }))).toEqual([ADVISORY, CRITICAL, ELSEWHERE]);
  });

  it("never leaves out a fixed advisory or a critical, and the latest decision stands", () => {
    expect(issuedPriorFindings(t1, [fixed()], bytes)).toEqual([ADVISORY, CRITICAL, ELSEWHERE]);
    expect(issuedPriorFindings(t1, [decided("code-reviewer-3", "dismissed")], bytes)).toEqual([ADVISORY, CRITICAL, ELSEWHERE]);
    expect(issuedPriorFindings(t1, [decided("code-reviewer-1", "dismissed"), fixed()], bytes)).toEqual([ADVISORY, CRITICAL, ELSEWHERE]);
  });

  it("gives a re-raised Finding of the same Task, file and claim the decision of the one it repeats", () => {
    const reraised: Finding = { ...ADVISORY, id: ADVISORY.id.replace("1", "7") as Finding["id"], claim: `  ${ADVISORY.claim}\n` };
    const other: Finding = { ...reraised, id: ADVISORY.id.replace("1", "8") as Finding["id"], claim: "a different point" };
    const withReraise = { ...t1, findings: [...(t1.findings ?? []), reraised, other] };
    const records = [decided("code-reviewer-1", "dismissed")];
    expect(issuedPriorFindings(withReraise, records, bytes)).toEqual([CRITICAL, ELSEWHERE, other]);
    expect(effectiveDisposition(withReraise, reraised, standingDispositions(records))).toBe(records[0]);
    expect(effectiveDisposition({ ...withReraise, id: "T2" }, reraised, standingDispositions(records))).toBeUndefined();
    expect(effectiveDisposition(withReraise, reraised, standingDispositions([fixed()]))).toBeUndefined();
  });

  it("is always the active Findings in order with every critical kept (property)", () => {
    const findingArb = fc.record({
      severity: fc.constantFrom<Finding["severity"]>("critical", "advisory"),
      file: fc.constantFrom<string | null>("src/t1.ts", "README.md", null),
    });
    const edited = artifacts({ "src/t1.ts": "changed" });
    fc.assert(fc.property(fc.array(findingArb, { maxLength: 8 }), fc.array(fc.boolean(), { maxLength: 8 }), fc.boolean(),
      (shapes, chosen, edit) => {
        const findings = shapes.map(({ severity, file }, index) => ({ ...finding(`code-reviewer-${index + 1}`, severity, file), claim: `claim ${index}` }));
        const records = findings.flatMap(({ id, file }, index) => chosen[index] === true ? [decided(id, "dismissed", bytes, file)] : []);
        const issued = issuedPriorFindings({ id: "T1", findings }, records, edit ? edited : bytes);
        const ids = findings.map(({ id }) => id);
        expect(issued.map(({ id }) => ids.indexOf(id))).toEqual([...issued.map(({ id }) => ids.indexOf(id))].sort((a, b) => a - b));
        expect(issued.filter(({ severity }) => severity === "critical")).toEqual(findings.filter(({ severity }) => severity === "critical"));
        if (edit) expect(issued).toEqual(findings);
      }));
  });
});

describe("waveAdvisoryApprovalRefusal: approval needs a closing decision on every issued advisory", () => {
  const registration = (wave: number, taskIds: readonly string[]): RegisteredWaveGateProgram => ({
    schemaVersion: 2, reviewerProtocol: REVIEWER_PROTOCOL_V2, kind: "wave-gate", input: { wave }, taskIds, authorityDigest: DIGEST,
  });

  it("names each open advisory with what it still needs", () => {
    const refusal = waveAdvisoryApprovalRefusal(twoWaves({ advisory_dispositions: [fixed()] }), registration(1, ["T1", "T2"]));
    expect(refusal).toContain("approval refused: 4 advisories are still open");
    expect(refusal).toContain("T1:code-reviewer-1: recorded fixed but still active");
    expect(refusal).toContain("T2:legacy-advisory-1: no disposition");
    const routed = waveAdvisoryApprovalRefusal(atWave(twoWaves({ advisory_dispositions: [deferredTo("T4")] }), 2), registration(2, ["T4", "T5"]));
    expect(routed).toContain("T1:code-reviewer-1: deferred to a Task of this Wave");
  });

  it("refuses approval naming exactly the advisories the operation can close, and admits it once they are closed (property)", () => {
    const taskArb = fc.record({
      wave: fc.constantFrom(1, 2),
      shape: fc.constantFrom("findings", "legacy"),
      severities: fc.array(fc.constantFrom<Finding["severity"]>("critical", "advisory"), { maxLength: 3 }),
    });
    fc.assert(fc.property(fc.array(taskArb, { minLength: 1, maxLength: 4 }), (shapes) => {
      const tasks = shapes.map(({ wave, shape, severities }, index) => {
        const id = `T${index + 1}`;
        const findings = severities.map((severity, at) => finding(`code-reviewer-${at + 1}`, severity, `src/t${index + 1}.ts`));
        return shape === "findings"
          ? task(id, findings, { wave })
          : task(id, undefined, { wave, advisory_findings: findings.filter(({ severity }) => severity === "advisory").map(({ claim }) => claim) });
      });
      const graph = graphFixture(tasks);
      const workspaces = tasks.map(({ id }) => observe(id, { [`src/${id.toLowerCase()}.ts`]: "bytes" }));
      const every = waveAdvisories(graph, 1).map(({ identity }) => identity);
      const refusal = waveAdvisoryApprovalRefusal(graph, registration(1, tasks.filter(({ wave }) => wave === 1).map(({ id }) => id)));
      if (every.length === 0) {
        expect(refusal).toBeNull();
        return;
      }
      for (const identity of every) expect(refusal).toContain(`${identity}: no disposition`);
      const dismissed = value(recordAdvisoryDispositions(graph, value(parseDispositionInput(JSON.stringify({
        dispositions: every.map((advisory) => ({ finding: advisory, decision: "dismissed", reason: "not worth it" })),
      }))), workspaces));
      expect(waveAdvisoryApprovalRefusal(dismissed.graph, registration(1, []))).toBeNull();
    }));
  });
});

describe("parseDispositionInput: the operation's stdin", () => {
  it("reads each entry by the identity the decision request names, defaulting an absent target to null", () => {
    const spec = specCheckHighIdentity(SPEC_HIGH);
    expect(parseDispositionInput(JSON.stringify({ dispositions: [
      { finding: "T1:code-reviewer-1", decision: "deferred", reason: "later", target: "T4" },
      { finding: spec, decision: "dismissed", reason: "false positive" },
    ] }))).toEqual({ ok: true, value: [
      { identity: "T1:code-reviewer-1", decision: "deferred", reason: "later", target: "T4" },
      { identity: spec, decision: "dismissed", reason: "false positive", target: null },
    ] });
  });

  it.each<[string, string]>([
    ["text that is not JSON", "{"],
    ["another top-level shape", JSON.stringify({ dispositions: [], extra: 1 })],
    ["an empty list", JSON.stringify({ dispositions: [] })],
    ["an entry naming no Task", JSON.stringify({ dispositions: [{ finding: "code-reviewer-1", decision: "fixed", reason: "r" }] })],
    ["an unknown entry field", JSON.stringify({ dispositions: [{ finding: "T1:a-1", decision: "fixed", reason: "r", note: 1 }] })],
    ["one advisory named twice", JSON.stringify({ dispositions: [
      { finding: "T1:a-1", decision: "fixed", reason: "r" }, { finding: "T1:a-1", decision: "dismissed", reason: "r" }] })],
  ])("refuses %s, with the usage", (_label, stdin) => {
    const parsed = parseDispositionInput(stdin);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain("Usage: helper orchestration disposition");
  });
});

describe("recordAdvisoryDispositions: the pure operation", () => {
  const LINES = "one\ntwo\nthree";
  const workspaces = [observe("T1", { "src/t1.ts": LINES }), observe("T2", { "src/t2.ts": "b" })];
  const entries = (...list: readonly Record<string, unknown>[]) =>
    value(parseDispositionInput(JSON.stringify({ dispositions: list.map((entry) => ({ reason: "decided", ...entry })) })));
  const run = (graph: TaskGraph, ...list: readonly Record<string, unknown>[]) => recordAdvisoryDispositions(graph, entries(...list), workspaces);

  it("appends one typed record per advisory, anchored to the region observed now; a fix carries no anchor", () => {
    const outcome = value(run(twoWaves(),
      { finding: "T1:code-reviewer-1", decision: "deferred", target: "T4" },
      { finding: "T1:code-reviewer-2", decision: "fixed" },
      { finding: "T2:legacy-advisory-1", decision: "deferred", target: "after-run" },
      { finding: "T2:legacy-advisory-2", decision: "dismissed" }));
    expect(outcome.unchanged).toEqual([]);
    expect(outcome.recorded.map((record) => record.schemaVersion === 2 && [record.decision, record.target, record.anchor?.kind ?? null])).toEqual([
      ["deferred", { kind: "task", taskId: "T4" }, "lines"],
      ["fixed", null, null],
      ["deferred", { kind: "after-run" }, "task"],
      ["dismissed", null, "task"],
    ]);
    expect(outcome.recorded[0]).toMatchObject({ anchor: dispositionAnchor(ADVISORY, workspaces[0]!.artifacts) });
    expect(outcome.graph.advisory_dispositions).toEqual(outcome.recorded);
    expect(deferralsTargeting(outcome.graph, "T4")).toEqual(["T1:code-reviewer-1"]);
  });

  it("is idempotent, and a changed decision appends a record that then stands", () => {
    const first = value(run(twoWaves(), { finding: "T1:code-reviewer-1", decision: "dismissed" }));
    expect(value(run(first.graph, { finding: "T1:code-reviewer-1", decision: "dismissed" })))
      .toEqual({ graph: first.graph, recorded: [], unchanged: ["T1:code-reviewer-1"] });
    const changed = value(run(first.graph, { finding: "T1:code-reviewer-1", decision: "fixed" }));
    expect(changed.graph.advisory_dispositions?.map(({ decision }) => decision)).toEqual(["dismissed", "fixed"]);
  });

  it("decides a spec-check HIGH with no anchor and no workspace, and a routed deferral in its target Wave", () => {
    const spec = twoWaves({ spec_check: capturedSpecCheck({ wave: 1, runAt: "t", criticalFindings: [], highFindings: [SPEC_HIGH] }) });
    const decided = value(recordAdvisoryDispositions(spec, entries({ finding: specCheckHighIdentity(SPEC_HIGH), decision: "deferred", target: "T5" }), []));
    expect(decided.recorded).toEqual([expect.objectContaining({ advisory: { kind: "spec-check-high", claim: SPEC_HIGH }, anchor: null })]);
    const routed = atWave(value(run(twoWaves(), { finding: "T1:code-reviewer-1", decision: "deferred", target: "T4" })).graph, 2);
    const redecided = value(run(routed, { finding: "T1:code-reviewer-1", decision: "dismissed", reason: "T4 replaced the codec" }));
    expect(redecided.recorded).toEqual([expect.objectContaining({ wave: 2, decision: "dismissed" })]);
    expect(openAdvisories(redecided.graph, 2)).toEqual([]);
  });

  it("routes the target Task's obligations into its brief, and its own fixed advisories", () => {
    const routed = value(run(twoWaves(), { finding: "T1:code-reviewer-1", decision: "deferred", target: "T4" })).graph;
    const t4 = routed.tasks.find(({ id }) => id === "T4")!;
    expect(taskAdvisoryObligations(routed, t4).deferred.map(({ identity }) => identity)).toEqual(["T1:code-reviewer-1"]);
    const fixing = value(run(twoWaves(), { finding: "T1:code-reviewer-1", decision: "fixed", reason: "rename the codec" })).graph;
    expect(taskAdvisoryObligations(fixing, fixing.tasks[0]!).fixed).toEqual([
      { identity: "T1:code-reviewer-1", file: "src/t1.ts", line: 1, claim: ADVISORY.claim, reason: "rename the codec" },
    ]);
  });

  it.each<[string, () => ReturnType<typeof recordAdvisoryDispositions>, string]>([
    ["outside the execute phase", () => run(twoWaves({ current_phase: "decompose" }), { finding: "T1:code-reviewer-1", decision: "fixed" }), "not-executing"],
    ["a critical", () => run(twoWaves(), { finding: "T1:code-reviewer-3", decision: "fixed" }), "unknown-advisory"],
    ["an advisory of another Wave", () => run(atWave(twoWaves(), 2), { finding: "T1:code-reviewer-1", decision: "fixed" }), "unknown-advisory"],
    ["a deferral without a target", () => run(twoWaves(), { finding: "T1:code-reviewer-1", decision: "deferred" }), "invalid-disposition"],
    ["a prose target", () => run(twoWaves(), { finding: "T1:code-reviewer-1", decision: "deferred", target: "Wave 2 codec follow-up" }), "invalid-target"],
    ["a phantom Task", () => run(twoWaves(), { finding: "T1:code-reviewer-1", decision: "deferred", target: "T28" }), "invalid-target"],
    ["a Task of the same Wave", () => run(twoWaves(), { finding: "T1:code-reviewer-1", decision: "deferred", target: "T2" }), "invalid-target"],
    ["a Task that is no longer pending", () => run({ ...twoWaves(), tasks: [...twoWaves().tasks.filter(({ id }) => id !== "T4"), task("T4", [], { wave: 2 })] },
      { finding: "T1:code-reviewer-1", decision: "deferred", target: "T4" }), "invalid-target"],
    ["fixed on a routed deferral", () => run(atWave(value(run(twoWaves(), { finding: "T1:code-reviewer-1", decision: "deferred", target: "T4" })).graph, 2),
      { finding: "T1:code-reviewer-1", decision: "fixed" }), "invalid-disposition"],
    ["an unobserved workspace", () => recordAdvisoryDispositions(twoWaves(), entries({ finding: "T1:code-reviewer-1", decision: "dismissed" }), []), "workspace-unobserved"],
    ["a workspace observed over another scope", () => recordAdvisoryDispositions(twoWaves(), entries({ finding: "T1:code-reviewer-1", decision: "dismissed" }),
      [observe("T1", { "src/t1.ts": "a", "src/other.ts": "c" })]), "workspace-unobserved"],
    ["a target on a dismissal", () => run(twoWaves(), { finding: "T1:code-reviewer-1", decision: "dismissed", target: "T4" }), "invalid-disposition"],
    ["a legacy claim deferred to a Task", () => run(twoWaves(), { finding: "T2:legacy-advisory-1", decision: "deferred", target: "T4" }), "invalid-target"],
  ])("refuses %s, recording nothing", (_label, attempt, kind) => {
    const outcome = attempt();
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.kind).toBe(kind);
  });
});
