/**
 * In-flight I6 feedback (loom#298, ADR-0124): what an implementation Agent is
 * told while it works, at the moment its red-then-green order breaks, rather
 * than at stop.
 *
 * - Before a call, `decideImplementationWrite` refuses the write that would
 *   be the epoch's first implementation write while no qualifying red is
 *   recorded: after it, every continuation of the epoch fails I6.
 * - After a call, `redThenGreenNoticeAfter` names a green recorded after the
 *   red with no implementation write, and the write that broke the order
 *   where the refusal could not run.
 *
 * Both read the epoch only through `readRedThenGreen`, the fold the stop
 * verdict (`judgeRedThenGreen`) is derived from, and each names the failure
 * kind that verdict gives at that event: the feedback and the verdict cannot
 * disagree. Pure, and free of presentation: the words the Agent reads are
 * `red-then-green-wording.ts`'s.
 */

import { match, P } from "ts-pattern";
import { readRedThenGreen, redThenGreenFailureKind, redThenGreenVerdict } from "./red-then-green";
import type {
  RedThenGreenFailureKind,
  RedThenGreenReading,
  RunRef,
  TestFileClassification,
} from "./red-then-green-types";
import type { TestEvidencePolicy } from "./test-evidence-policy";
import type { Evidence, PendingWrites } from "../machine/types";

// --- Inputs ---

/**
 * The trusted run a Task's TaskGraph counts, held with the policy that counts
 * it: under `agent-command` the Agent's own bare report-writing command, under
 * `engine-run` the engine test run over the Task's test files, spelled
 * exactly. One value, so the run the Agent is told to make is always one the
 * policy counts; `trustedRunOf` is its constructor.
 */
export type RedThenGreenTrustedRun =
  | Readonly<{ policy: Extract<TestEvidencePolicy, { kind: "agent-command" }> }>
  | Readonly<{ policy: Extract<TestEvidencePolicy, { kind: "engine-run" }>; command: string }>;

/** The trusted run `policy` counts, naming the engine run over `testFiles` when the policy counts only that. */
export function trustedRunOf(
  policy: TestEvidencePolicy,
  engineRunCommand: (testFiles: readonly string[]) => string,
  testFiles: readonly string[],
): RedThenGreenTrustedRun {
  return match(policy)
    .returnType<RedThenGreenTrustedRun>()
    .with({ kind: "agent-command" }, (agentCommand) => Object.freeze({ policy: agentCommand }))
    .with({ kind: "engine-run" }, (engineRun) => Object.freeze({ policy: engineRun, command: engineRunCommand(testFiles) }))
    .exhaustive();
}

/** One I6-owing Task's frozen facts, as settlement would judge its attempt. */
export type RedThenGreenFeedbackContext = Readonly<{
  classification: TestFileClassification;
  repositoryRoot: string;
  trustedRun: RedThenGreenTrustedRun;
}>;

// --- Decisions ---

/**
 * Before a call: admit it, or refuse the implementation write that would
 * break the order, naming the failure kind stop would then mint and whether
 * the epoch already holds a run that did not count.
 */
export type ImplementationWriteDecision =
  | Readonly<{ kind: "admit" }>
  | Readonly<{
      kind: "refuse";
      implementationWrite: string;
      stopVerdict: RedThenGreenFailureKind;
      untrustedRunSeen: boolean;
    }>;

export type ImplementationWriteRefusal = Extract<ImplementationWriteDecision, { kind: "refuse" }>;

/** After a call: what its facts did to the order, with the failure kind stop would mint now. */
export type RedThenGreenNotice =
  | Readonly<{ kind: "green-without-implementation-write"; red: RunRef; green: RunRef; stopVerdict: RedThenGreenFailureKind }>
  | Readonly<{ kind: "order-broken"; implementationWrite: string; stopVerdict: RedThenGreenFailureKind }>;

const ADMIT: ImplementationWriteDecision = Object.freeze({ kind: "admit" });

const reading = (events: readonly Evidence[], context: RedThenGreenFeedbackContext): RedThenGreenReading =>
  readRedThenGreen(events, context.classification, context.repositoryRoot, context.trustedRun.policy);

/** The failure kind the stop verdict gives a reading, or null when it shows I6. An attempt's live evidence is never Pi-structured. */
function stopVerdictOf(read: RedThenGreenReading): RedThenGreenFailureKind | null {
  const verdict = redThenGreenVerdict(read, false);
  return verdict.kind === "unproven" ? redThenGreenFailureKind(verdict.gap) : null;
}

/**
 * Refuse exactly the call whose FileWrite facts move the epoch from
 * `red-owed` to `order-broken`. `pendingWrites` are the facts the minting
 * rule would append if the call succeeds (`pendingWriteFacts`, their only
 * producer).
 */
export function decideImplementationWrite(
  events: readonly Evidence[],
  pendingWrites: PendingWrites,
  context: RedThenGreenFeedbackContext,
): ImplementationWriteDecision {
  const before = reading(events, context);
  if (before.progress.kind !== "red-owed") return ADMIT;
  const after = reading([...events, ...pendingWrites], context);
  const stopVerdict = stopVerdictOf(after);
  if (after.progress.kind !== "order-broken" || stopVerdict === null) return ADMIT;
  return Object.freeze({
    kind: "refuse",
    implementationWrite: after.progress.implementationWrite,
    stopVerdict,
    untrustedRunSeen: before.holdsUntrustedRun,
  });
}

/**
 * The notice one call's appended facts (`minted`, after the epoch's `before`)
 * owe the Agent, or null. A green before any red is a baseline run and is not
 * noticed: the refusal covers the write that would follow it.
 */
export function redThenGreenNoticeAfter(
  before: readonly Evidence[],
  minted: readonly Evidence[],
  context: RedThenGreenFeedbackContext,
): RedThenGreenNotice | null {
  if (minted.length === 0) return null;
  const was = reading(before, context).progress;
  const now = reading([...before, ...minted], context);
  const stopVerdict = stopVerdictOf(now);
  if (stopVerdict === null) return null;
  return match(now.progress)
    .returnType<RedThenGreenNotice | null>()
    .with({ kind: "implementation-open", green: P.nonNullable }, ({ red, green }) =>
      green.index >= before.length ? Object.freeze({ kind: "green-without-implementation-write", red, green, stopVerdict }) : null)
    .with({ kind: "order-broken" }, ({ implementationWrite }) =>
      was.kind === "order-broken" ? null : Object.freeze({ kind: "order-broken", implementationWrite, stopVerdict }))
    .otherwise(() => null);
}
