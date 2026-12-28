/**
 * A standalone review driven through the orchestration helper up to an
 * exhausted slot and past its restart (ADR-0204), over real Git and real Run
 * Directories. Every answer is captured with the CLI receipt a successor's
 * replay asks for.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { sha256Bytes } from "../../src/core/digest";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import { parseRegistration } from "../../src/handlers/helpers/programs/registration";
import { openRunDirectory, type RunDirHandle } from "../../src/orchestration/run-directory-handle";
import { ask, at, branch, FULL, LOST_ROW, orchestrate, start } from "./branch-reviews";
import { ballot, CLEAN, read, refused, replayedRun, reporting } from "./in-process-standalone-review";
import { present, value } from "./parse-result";
import { captureStandaloneCliEvidence } from "./standalone-cli-capture";

export { addedArtifacts, artifacts, judgedBy } from "./in-process-standalone-review";
export { ballot, CLEAN, read, refused };

export const RUN = "review-1";
/** Two reviewers, a code reviewer and a type design analyzer, of the whole branch. */
export const TYPES = { kind: "types", files: ["src/pay.ts", "src/refund.ts"], dryRun: false };
export const NOTHING_TO_RESTART = `run ${RUN} has no reviewer or verifier whose both attempts were refused, so there is nothing to restart; resume it`;
export const NO_RESTART = "restart requires a registered Wave Gate run or standalone review";

export const REPORTS_LOST_ROW = reporting(LOST_ROW);

type Outcome = Awaited<ReturnType<typeof orchestrate>>;
export type Review = Readonly<{ root: string; run: string; handle: RunDirHandle; requests: readonly AgentRequestAuthority[] }>;

/** The requests an outcome asks to spawn; any other outcome fails the test. */
export function spawned(outcome: Outcome): readonly AgentRequestAuthority[] {
  expect(outcome.action?.kind, JSON.stringify(outcome)).toBe("spawn-batch");
  return present("an action", outcome.action ?? undefined).requests.map(({ authority }) => authority);
}
/** The text of the first request an outcome asks to spawn. */
export const taskOf = (outcome: Outcome): string => String(outcome.action?.requests[0]?.task);

export async function started(input: unknown = TYPES, root = branch(), run = RUN): Promise<Review> {
  const requests = spawned(await start(root, run, input));
  return { root, run, handle: value(openRunDirectory(join(root, "runs"), run)), requests };
}
export const answer = ({ handle }: Review, request: AgentRequestAuthority, payload: string): Promise<void> =>
  captureStandaloneCliEvidence(handle, request, JSON.parse(payload));
export const resume = ({ root, run }: Review): Promise<Outcome> => orchestrate(root, ["resume", ...at(root, run)]);
export const restart = ({ root, run }: Review, ...more: readonly string[]): Promise<Outcome> => orchestrate(root, ["restart", ...at(root, run), ...more]);

/** Have both attempts of `request`'s slot refused; what the review then says. */
export async function exhaust(of: Review, request: AgentRequestAuthority, first: string, second = first): Promise<Outcome> {
  await answer(of, request, first);
  const [retry] = spawned(await resume(of));
  expect(retry).toMatchObject({ slotId: request.slotId, attempt: 2 });
  await answer(of, retry, second);
  return resume(of);
}
/** A review whose first reviewer is exhausted and whose others all answered. */
export async function exhaustedReview(input: unknown = TYPES, root = branch(), run = RUN): Promise<Review> {
  const of = await started(input, root, run);
  for (const other of of.requests.slice(1)) await answer(of, other, CLEAN);
  expect((await exhaust(of, of.requests[0], refused())).action).toMatchObject({ kind: "blocked" });
  return of;
}
/** A review whose code reviewer reports a critical, its panel issued. */
export async function withPanel(): Promise<Readonly<{ of: Review; panel: readonly AgentRequestAuthority[] }>> {
  const of = await started();
  await answer(of, of.requests[0], REPORTS_LOST_ROW);
  await answer(of, of.requests[1], CLEAN);
  const panel = spawned(await resume(of));
  expect(panel.map(({ program }) => program)).toEqual(["refutation-panel", "refutation-panel", "refutation-panel"]);
  return { of, panel };
}

/** The one fresh request a restart asks for, the `restarts`th of `request`'s slot. */
export function freshOf(outcome: Outcome, request: AgentRequestAuthority, restarts = 1): AgentRequestAuthority {
  const [fresh, ...others] = spawned(outcome);
  expect(others).toEqual([]);
  expect(fresh).toMatchObject({ role: request.role, attempt: 1, slotId: `${request.slotId}:restart-${restarts}`, requestId: `${request.requestId}:restart-${restarts}` });
  return fresh;
}

export const resultOf = (of: Review): Record<string, unknown> => JSON.parse(read(of, "result.json"));
export const registrationOf = ({ handle }: Review) => value(parseRegistration(value(handle.readProgramRegistration())));
/** A done review as a Fix Review, a disposition or a successor names it. */
export const publicationOf = (of: Review) => ({ locator: of.handle.runDirectory, runId: of.run, resultDigest: sha256Bytes(readFileSync(join(of.handle.runDirectory, "result.json"))) });
/** A full review of the branch that found the lost row after its reviewer was restarted, done. */
export async function restartedFullReview(): Promise<Review> {
  const of = await exhaustedReview(FULL);
  // Not a review yet: a run that waits for its restart vouches for nothing.
  expect((await ask(of.root)).text).not.toContain(RUN);
  await answer(of, freshOf(await restart(of), of.requests[0]), REPORTS_LOST_ROW);
  for (const verifier of spawned(await resume(of))) await answer(of, verifier, ballot(of, verifier, "upheld"));
  expect((await resume(of)).action).toMatchObject({ kind: "done" });
  return of;
}

/** The result proved again from the run's captures alone. */
export const replayed = (of: Review) => replayedRun(of.handle, registrationOf(of));
