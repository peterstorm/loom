/**
 * A standalone review of one file by one reviewer, issued in a real Run
 * Directory and driven through its facades in process: no repository, no
 * helper process and no `orchestration.ts`, so a suite over it stays fast.
 * What its agents answer is shared with `restarted-review.ts`, whose suites
 * drive the helper itself.
 */
import { cpSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { afterAll, expect } from "vitest";
import { encodeByteSection, type ByteSection } from "../../src/core/context-packets";
import { sha256Bytes } from "../../src/core/digest";
import { captureKey } from "../../src/core/harness-capture";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import { REVIEWER_PAYLOAD_EXAMPLE_V2, REVIEWER_PROTOCOL_V6 } from "../../src/core/reviewer-contract";
import { STANDALONE_FROZEN_SOURCE_SECTION } from "../../src/core/standalone-frozen-source";
import { reduceStandaloneReviewMachine, startStandaloneReviewMachine } from "../../src/core/standalone-review";
import { serializeStandaloneReviewMachineState } from "../../src/core/standalone-review-checkpoint";
import { requestInput } from "../../src/handlers/helpers/programs/durable-requests";
import type { FacadeDriveResult } from "../../src/handlers/helpers/programs/program-result";
import type { RegisteredStandaloneProgram } from "../../src/handlers/helpers/programs/registration";
import { publishReviewInitialBatch } from "../../src/handlers/helpers/programs/request-publication";
import { inspectStandaloneFacade, resumeStandaloneFacade } from "../../src/handlers/helpers/programs/standalone";
import { replayStandaloneResultFromEvidence } from "../../src/handlers/helpers/programs/standalone-evidence";
import { restartStandaloneFacade } from "../../src/handlers/helpers/programs/standalone-restart";
import { createRunDirectory, openRunDirectory, type RunDirHandle } from "../../src/orchestration/run-directory-handle";
import type { Scripted } from "./branch-reviews";
import { canonicalTempDir } from "./canonical-temp-dir";
import { standaloneAnswer, standalonePayload } from "./cited-review";
import { issuedStandaloneReview, STANDALONE_REVIEW_PATH } from "./issued-standalone-review";
import { present, value } from "./parse-result";

type Held = Readonly<{ handle: RunDirHandle }>;

const [EXAMPLE] = REVIEWER_PAYLOAD_EXAMPLE_V2.findings;
const drafts = (findings: readonly Scripted[]) => findings.map((finding) => ({ ...EXAMPLE, ...finding }));
export const reporting = (...findings: readonly Scripted[]): string => standalonePayload(drafts(findings));
export const CLEAN = reporting();
/** An answer that reports `findings` and is refused, for a key the contract does not have. */
export const refused = (...findings: readonly Scripted[]): string => JSON.stringify({ ...standaloneAnswer(drafts(findings)), note: "one key too many" });

/** What a verifier was given to judge: its lens, and the findings. */
export const judgedBy = ({ handle }: Held, request: AgentRequestAuthority): Readonly<{ lens: string; findings: readonly { id: string }[] }> =>
  JSON.parse(Buffer.from(value(handle.readContext(request.contextDigest)).fixedContext[0]?.bytes ?? []).toString());
/** A verifier's ballot: `verdict` on all it was given. */
export function ballot(of: Held, request: AgentRequestAuthority, verdict: "upheld" | "refuted"): string {
  const { lens, findings } = judgedBy(of, request);
  return JSON.stringify({ criterion: lens, verdicts: findings.map(({ id }) => ({ finding_id: id, verdict, reasoning: "Judged." })) });
}

export const read = ({ handle }: Held, path: string): string => readFileSync(join(handle.runDirectory, path), "utf8");
/** The full paths of the run's artifacts in `directory`. */
export function artifacts({ handle }: Held, directory: string): readonly string[] {
  const path = join(handle.runDirectory, "artifacts", directory);
  return existsSync(path) ? readdirSync(path).map((name) => join(path, name)) : [];
}
/** The full paths of the artifacts in `directory` that were not among those `before`. */
export const addedArtifacts = (of: Held, directory: string, before: readonly string[]): readonly string[] =>
  artifacts(of, directory).filter((path) => !before.includes(path));

/** The result of the run of `registration` proved again from its captures alone. */
export function replayedRun(handle: RunDirHandle, registration: RegisteredStandaloneProgram) {
  const captured = value(handle.readCapturedAttempts());
  return replayStandaloneResultFromEvidence(handle, registration, new Map(value(handle.readIssuedRequests())
    .filter(({ slotId, attempt }) => captured.has(captureKey(slotId, attempt)))
    .map((request) => {
      const bytes = value(handle.readTranscriptBytes(request));
      return [captureKey(request.slotId, request.attempt), { requestId: request.requestId, role: request.role, contextDigest: request.contextDigest, digest: sha256Bytes(bytes), byteLength: bytes.byteLength }];
    })));
}

const runsRoots: string[] = [];
const newRunsRoot = (): string => { const root = canonicalTempDir("loom-in-process-review-"); runsRoots.push(root); return root; };
/** Remove what the suite made, once it is over. */
export const useInProcessReviews = (): void => { afterAll(() => { for (const root of runsRoots.splice(0)) rmSync(root, { recursive: true, force: true }); }); };

export type InProcessReview = Held & Readonly<{ registration: RegisteredStandaloneProgram; reviewer: AgentRequestAuthority }>;

/**
 * A review `reached` once, and put back as it was then by every later call. A
 * run is bound to its path, so it is the same directory each time: what an
 * earlier call returned is gone.
 */
export function restoring<S extends Readonly<{ of: InProcessReview }>>(reached: () => Promise<S>): () => Promise<S> {
  const kept = async () => {
    const state = await reached();
    const saved = join(newRunsRoot(), "saved");
    cpSync(state.of.handle.runDirectory, saved, { recursive: true });
    return { state, saved };
  };
  let first: ReturnType<typeof kept> | undefined;
  return async () => {
    first ??= kept();
    const { state, saved } = await first;
    const { runDirectory } = state.of.handle;
    rmSync(runDirectory, { recursive: true });
    cpSync(saved, runDirectory, { recursive: true });
    return { ...state, of: { ...state.of, handle: value(openRunDirectory(dirname(runDirectory), runDirectory)) } };
  };
}

/** The review, registered and its packets stored, each over `sections` when given; `name` is its run. */
async function registeredReview(name: string, sections?: readonly ByteSection[]) {
  const { packets, registration, authority } = issuedStandaloneReview(REVIEWER_PROTOCOL_V6, name, sections);
  const handle = value(createRunDirectory(newRunsRoot(), name));
  value(await handle.registerProgram(registration));
  for (const packet of packets) value(await handle.publishContext(packet));
  return { packets, handle, registration, authority };
}

/** The review, registered and its reviewer asked; `name` is its run. */
export async function issuedReview(name = "review-1"): Promise<InProcessReview> {
  const { packets, handle, registration, authority } = await registeredReview(name);
  const [reviewer] = authority.roster.orderedSlots[0].attempts;
  const published = await publishReviewInitialBatch(handle, [requestInput(reviewer)], [packets[0]], "standalone-review", registration);
  if (!published.ok) throw new Error(published.message);
  return { handle, registration, reviewer };
}

/**
 * A review whose reviewer is exhausted over packets with an unreadable frozen
 * source: how an engine before ADR-0206 left one, having taken its own failure
 * to read them for two refused answers.
 */
export async function exhaustedOverUnreadableSource(): Promise<Readonly<{ of: InProcessReview; slot: AgentRequestAuthority }>> {
  const { packets, handle, registration, authority } = await registeredReview("review-1", [value(encodeByteSection(STANDALONE_FROZEN_SOURCE_SECTION, "{}"))]);
  const { attempts, slotId } = authority.roster.orderedSlots[0];
  let state = value(reduceStandaloneReviewMachine(startStandaloneReviewMachine(authority), { kind: "review-batch-published", runId: handle.runId }));
  for (const [index, label] of ["standalone-review", `standalone-review-retry:${slotId}`].entries()) {
    const request = attempts[index];
    // The batch is stored before its task text is rendered, and only the rendering refuses.
    await expect(publishReviewInitialBatch(handle, [requestInput(request)], [packets[index]], label, registration)).rejects.toThrow("no readable frozen source");
    state = value(reduceStandaloneReviewMachine(state, {
      kind: "result-rejected", request: { runId: handle.runId, slotId, requestId: request.requestId, attempt: request.attempt }, message: "refused" }));
  }
  await handle.writeCheckpoint(serializeStandaloneReviewMachineState(state));
  return { of: { handle, registration, reviewer: attempts[0] }, slot: attempts[0] };
}

export const answer = async ({ handle }: Held, request: AgentRequestAuthority, payload: string): Promise<void> => {
  value(await handle.captureTranscript(request, [...Buffer.from(payload)]));
};
export const resume = ({ handle, registration }: InProcessReview): Promise<FacadeDriveResult> => resumeStandaloneFacade(handle, registration);
/** The review restarted. One that gives slots away without end fails here: it never yields, so no test timeout would stop it. */
export function restart({ handle, registration }: InProcessReview): Promise<FacadeDriveResult> {
  let reads = 0;
  const readIssuedRequests = () => {
    reads += 1;
    if (reads > 200) throw new Error("the restart does not end");
    return handle.readIssuedRequests();
  };
  return restartStandaloneFacade({ ...handle, readIssuedRequests }, registration);
}
export const inspect = ({ handle, registration }: InProcessReview) => inspectStandaloneFacade(handle, registration);

/** `of` with some of its run's operations replaced by `ports`. */
export const withPorts = (of: InProcessReview, ports: Partial<RunDirHandle>): InProcessReview => ({ ...of, handle: { ...of.handle, ...ports } });
export const DISK_FULL = { ok: false, error: { kind: "invalid-run-directory", field: "artifacts", message: "the disk is full" } } as const;
export const pathIn = ({ handle }: Held, path: string): string => join(handle.runDirectory, path);

/** The action of a drive that went on, or a thrown failure naming why it did not. */
export function actionOf(driven: FacadeDriveResult) {
  if (!driven.ok) throw new Error(driven.message);
  return driven.action;
}
/** What a drive asks to spawn; any other action fails the test. */
export function asked(driven: FacadeDriveResult) {
  const action = actionOf(driven);
  if (action.kind !== "spawn-batch") throw new Error(`expected a spawn-batch, got ${JSON.stringify(action)}`);
  return action.requests;
}
export const askedOf = (driven: FacadeDriveResult): readonly AgentRequestAuthority[] => asked(driven).map(({ authority }) => authority);

/** Have both attempts of `request`'s slot refused over `payload`; what the review then says. */
async function exhaust(of: InProcessReview, request: AgentRequestAuthority, payload: string): Promise<FacadeDriveResult> {
  await answer(of, request, payload);
  const [retry] = askedOf(await resume(of));
  expect(retry).toMatchObject({ slotId: request.slotId, attempt: 2 });
  await answer(of, retry, payload);
  return resume(of);
}
const LOSES_ROW: Scripted = { severity: "critical", file: STANDALONE_REVIEW_PATH, line: 1, claim: "it loses a row" };
/** The review once its reviewer reported a critical, and the verifiers asked. */
export async function reviewWithPanel(name?: string): Promise<Readonly<{ of: InProcessReview; panel: readonly AgentRequestAuthority[] }>> {
  const of = await issuedReview(name);
  await answer(of, of.reviewer, reporting(LOSES_ROW));
  return { of, panel: askedOf(await resume(of)) };
}

/** A review stopped at its exhausted `slot`, and what it said then. */
type Stopped = Readonly<{ of: InProcessReview; slot: AgentRequestAuthority; stopped: FacadeDriveResult }>;
export async function stopAtReviewer(): Promise<Stopped> {
  const of = await issuedReview();
  return { of, slot: of.reviewer, stopped: await exhaust(of, of.reviewer, refused(LOSES_ROW)) };
}
/** The first verifier is exhausted; the others upheld the critical. */
export async function stopAtVerifier(): Promise<Stopped> {
  const { of, panel: [slot, ...others] } = await reviewWithPanel();
  for (const verifier of others) await answer(of, verifier, ballot(of, verifier, "upheld"));
  return { of, slot, stopped: await exhaust(of, slot, "{}") };
}

type Restarted = Readonly<{ of: InProcessReview; slot: AgentRequestAuthority; fresh: AgentRequestAuthority; own: string }>;
/** A stopped review once its `slot` was given a fresh one: the `fresh` request, and where in the run its `own` publication is. */
export async function restarted({ of, slot }: Pick<Stopped, "of" | "slot">): Promise<Restarted> {
  const before = artifacts(of, "publications");
  const [fresh, ...more] = askedOf(await restart(of));
  expect(more).toEqual([]);
  expect(fresh).toMatchObject({ role: slot.role, attempt: 1, slotId: `${slot.slotId}:restart-1`, requestId: `${slot.requestId}:restart-1` });
  const [own] = addedArtifacts(of, "publications", before);
  return { of, slot, fresh, own: relative(of.handle.runDirectory, present("the publication of the fresh request", own)) };
}
