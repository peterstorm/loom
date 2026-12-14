/**
 * In-flight order feedback in a Pi child (ADR-0124; I6, or a refactor
 * reopening's green baseline, ADR-0151): the Pi twin of Claude
 * Code's `guard-red-then-green` PreToolUse hook and of the notice
 * `record-evidence` returns.
 *
 * A child's attempt is the one its parent-issued write grant names: the
 * implementation Task and TaskGraph the grant is bound to, under the parent
 * ledger epoch the grant names (`epochOf(grant agent id, agent type)`, the
 * epoch the evidence recorder appends to and settlement judges). A phase
 * grant, a grant with no ledger address and cleanup debt name no attempt; a
 * rejected grant stands down, saying so.
 *
 * - `guardToolCall` (`tool_call`): the shared shell's `guardRedThenGreenCall`,
 *   translated to Pi's block, or to a stderr note when it stands down.
 * - `watch` (`tool_result`, before the recorder appends) and
 *   `withRedThenGreenNotice` (after it): the shared `watchRedThenGreenCall`,
 *   its notice appended to the result the model reads, its stand-downs noted
 *   on stderr.
 *
 * The sequence and the fail-open rule are the shell's
 * (`engine/src/handlers/red-then-green-feedback.ts`), so a Pi child and a
 * Claude Code Agent are told the same thing at the same event; nothing here
 * throws.
 */

import { match } from "ts-pattern";
import { piPendingToolCall } from "../engine/src/core/harness-tool-call";
import {
  guardRedThenGreenCall,
  NO_RED_THEN_GREEN_ATTEMPT,
  redThenGreenStandDown,
  stderrNote,
  watchRedThenGreenCall,
  type RedThenGreenAttemptResolution,
  type RedThenGreenFeedbackPorts,
  type RedThenGreenSource,
  type RedThenGreenWatch,
  type StandDownNote,
} from "../engine/src/handlers/red-then-green-feedback";
import { epochOf } from "../engine/src/machine";
import type { Evidence } from "../engine/src/machine/types";
import type { ActiveChildWriteGrant, PiChildWriteGrants } from "./child-write-grant";

/** The attempt a child's grant binds it to: none when the grant names none, a stand-down when the grant was rejected. */
export function piRedThenGreenAttempt(grant: ActiveChildWriteGrant | undefined, rejected: boolean): RedThenGreenAttemptResolution {
  if (rejected) return redThenGreenStandDown("the child's write grant was rejected, so it names no attempt epoch");
  if (grant === undefined || grant.kind !== "active") return NO_RED_THEN_GREEN_ATTEMPT;
  const { implementationTask, evidenceLedger } = grant;
  if (implementationTask === undefined || evidenceLedger === undefined) return NO_RED_THEN_GREEN_ATTEMPT;
  return Object.freeze({
    kind: "attempt",
    attempt: Object.freeze({
      taskGraphPath: implementationTask.taskGraphPath,
      taskId: implementationTask.taskId,
      ledger: evidenceLedger.sessionId,
      epoch: epochOf(grant.agentId, evidenceLedger.agentType),
    }),
  });
}

type PiToolEvent = Readonly<{ toolName: string; input?: unknown }>;
type PiSessionContext = Readonly<{ cwd: string; sessionManager: Readonly<{ getSessionId: () => string | undefined }> }>;
type PiTextBlock = Readonly<{ type: "text"; text: string }>;
/** Pi's `tool_call` refusal. */
type PiBlock = Readonly<{ block: true; reason: string }>;

export type PiRedThenGreenFeedback = Readonly<{
  /** The `tool_call` decision: a block with the refusal text, or undefined to admit (noting a stand-down). */
  guardToolCall: (event: PiToolEvent, ctx: PiSessionContext) => PiBlock | undefined;
  /** Read before the recorder appends; handed to `withRedThenGreenNotice` after it. */
  watch: (event: PiToolEvent, ctx: PiSessionContext) => RedThenGreenWatch;
}>;

export function createPiRedThenGreenFeedback(
  grants: PiChildWriteGrants,
  ports: RedThenGreenFeedbackPorts,
  note: StandDownNote = stderrNote,
): PiRedThenGreenFeedback {
  const sourceOf = (ctx: PiSessionContext): RedThenGreenSource => Object.freeze({
    attempt: () => {
      const session = ctx.sessionManager.getSessionId() ?? "";
      return piRedThenGreenAttempt(grants.active.get(session), grants.rejectedSessions.has(session));
    },
    ports: () => ports,
  });
  return Object.freeze({
    guardToolCall: (event, ctx) => {
      const call = piPendingToolCall(event.toolName, event.input, ctx.cwd);
      return match(guardRedThenGreenCall(call, sourceOf(ctx)))
        .returnType<PiBlock | undefined>()
        .with({ kind: "admit" }, () => undefined)
        .with({ kind: "refuse" }, ({ message }) => Object.freeze({ block: true as const, reason: message }))
        .with({ kind: "stand-down" }, ({ reason }) => {
          note(`loom(pi): red-then-green guard not judged, admitting the call (stop still judges the order): ${reason}`);
          return undefined;
        })
        .exhaustive();
    },
    watch: (event, ctx) => watchRedThenGreenCall(piPendingToolCall(event.toolName, event.input, ctx.cwd).tool, sourceOf(ctx)),
  });
}

/**
 * The result content with the notice the recorded facts owe appended, or
 * null when they owe none. A watch or a notice that stood down is noted on
 * stderr, and the result stays the tool's own.
 */
export function withRedThenGreenNotice<Block>(
  content: readonly Block[],
  watch: RedThenGreenWatch,
  minted: readonly Evidence[],
  note: StandDownNote = stderrNote,
): Array<Block | PiTextBlock> | null {
  const outcome = watch.kind === "watching" ? watch.noticeAfter(minted) : watch;
  return match(outcome)
    .returnType<Array<Block | PiTextBlock> | null>()
    .with({ kind: "notice" }, ({ text }) => [...content, Object.freeze({ type: "text" as const, text: `\n\n${text}` })])
    .with({ kind: "none" }, () => null)
    .with({ kind: "stand-down" }, ({ reason }) => {
      note(`loom(pi): red-then-green feedback not judged (evidence recorded): ${reason}`);
      return null;
    })
    .exhaustive();
}
