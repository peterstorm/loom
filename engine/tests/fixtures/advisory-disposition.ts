/**
 * The advisory-disposition suites' shared world (ADR-0090, ADR-0131): a Wave
 * 1 Task with an advisory Finding (T1), one with legacy claims only (T2), two
 * pending Tasks of Wave 2 (T4, T5), reviewed bytes observed through the
 * production observation, and records built through the one constructor.
 */
import { advisoryDisposition, type AdvisoryDispositionInput } from "../../src/core/advisory-disposition-wire";
import type { AdvisoryDisposition } from "../../src/core/advisory-disposition-shape";
import { reviewedWorkspaceObservation, type ReviewedArtifact, type ReviewedWorkspaceObservation } from "../../src/core/reviewed-workspace";
import type { Finding, Task, TaskGraph } from "../../src/types";
import { findingFixture as finding } from "./finding";
import { graphFixture, taskFixture } from "./task-lifecycle";
import { value } from "./parse-result";
import { storedDisposition } from "./stored-disposition";

export const DIGEST = "a".repeat(64);

export const ADVISORY = finding("code-reviewer-1", "advisory");
export const ELSEWHERE = finding("code-reviewer-2", "advisory", "README.md");
export const CRITICAL = finding("code-reviewer-3", "critical");

export const task = (id: string, findings: readonly Finding[] | undefined, extra: Partial<Task> = {}): Task => taskFixture({
  id, description: `${id} work`, agent: "code-implementer-agent", wave: 1, depends_on: [],
  status: "implemented", file_list: [`src/${id.toLowerCase()}.ts`], files_modified: [`src/${id.toLowerCase()}.ts`],
  ...(findings === undefined ? {} : {
    findings,
    critical_findings: findings.filter(({ severity }) => severity === "critical").map(({ claim }) => claim),
    advisory_findings: findings.filter(({ severity }) => severity === "advisory").map(({ claim }) => claim),
  }),
  ...extra,
});

export const observe = (taskId: string, files: Readonly<Record<string, string | null>>): ReviewedWorkspaceObservation =>
  value(reviewedWorkspaceObservation(taskId, Object.keys(files), Object.entries(files).map(([path, text]) =>
    ({ path, bytes: text === null ? null : Buffer.from(text) }))));

export const artifacts = (files: Readonly<Record<string, string | null>>): readonly ReviewedArtifact[] => observe("T1", files).artifacts;

export const FINDING_REF = { kind: "finding", taskId: "T1", findingId: "code-reviewer-1" } as const;
export const LINES_ANCHOR = { kind: "lines", file: "src/t1.ts", lineCount: 3, digest: DIGEST } as const;

export const input = (overrides: Partial<AdvisoryDispositionInput> = {}): AdvisoryDispositionInput => ({
  wave: 1, advisory: FINDING_REF, decision: "deferred", reason: "out of scope",
  target: { kind: "task", taskId: "T4" }, anchor: LINES_ANCHOR, ...overrides,
});

export const disposition = (overrides: Partial<AdvisoryDispositionInput> = {}): AdvisoryDisposition => value(advisoryDisposition(input(overrides)));
export const fixed = (advisory: unknown = FINDING_REF, wave = 1): AdvisoryDisposition =>
  disposition({ wave, advisory, decision: "fixed", target: null, anchor: null });

/** A version 1 record exactly as ADR-0090 wrote it. */
export const LEGACY = {
  schemaVersion: 1, wave: 1, taskId: "T1", findingId: "code-reviewer-1", decision: "deferred",
  reason: "later", target: "Wave 3 codec follow-up", anchor: DIGEST,
} as const;

export const LEGACY_RECORD = storedDisposition(LEGACY);

/** Wave 1: T1 (own Findings), T2 (legacy claims); Wave 2: T4 and T5, pending. */
export const twoWaves = (extra: Partial<TaskGraph> = {}): TaskGraph => ({
  ...graphFixture([
    task("T1", [CRITICAL, ADVISORY, ELSEWHERE]),
    task("T2", undefined, { advisory_findings: ["first", " ", "second"] }),
    task("T4", [], { wave: 2, status: "pending" }),
    task("T5", [], { wave: 2, status: "pending" }),
  ]),
  ...extra,
});
export const deferredTo = (taskId: string, advisory: unknown = FINDING_REF, wave = 1) =>
  disposition({ wave, advisory, target: { kind: "task", taskId } });
export const atWave = (graph: TaskGraph, wave: number): TaskGraph => ({ ...graph, current_wave: wave });
export const SPEC_HIGH = "FR-004 accepts an empty name";
