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
 * - `guardToolCall` (`tool_call`): the shared shell's `guardCallOrder`,
 *   translated to Pi's block, or to a stderr note when it stands down.
 * - `watch` (`tool_result`, before the recorder appends) and
 *   `withRecorderNotices` (after it): the shared `watchCallOrder`,
 *   its notice appended to the result the model reads, its stand-downs noted
 *   on stderr. A receipt the recorder could not read is told there too.
 *
 * The sequence and the fail-open rule are the shell's
 * (`engine/src/handlers/write-order-feedback.ts`), so a Pi child and a
 * Claude Code Agent are told the same thing at the same event; nothing here
 * throws.
 */

import { match } from "ts-pattern";
import { piPendingToolCall } from "../engine/src/core/harness-tool-call";
import {
  guardCallOrder,
  NO_ORDER_ATTEMPT,
  orderStandDown,
  stderrNote,
  watchCallOrder,
  type OrderAttemptResolution,
  type OrderFeedbackPorts,
  type OrderFeedbackSource,
  type OrderWatch,
  type StandDownNote,
} from "../engine/src/handlers/write-order-feedback";
import { unreadReceiptNotice } from "../engine/src/core/unread-receipt";
import { epochOf } from "../engine/src/machine";
import type { MintedEvidence } from "../engine/src/machine/harness-tool-call-types";
import type { Evidence } from "../engine/src/machine/types";
import { childSessionKey, type ActiveChildWriteGrant, type PiChildWriteGrants } from "./child-write-grant";

/** The attempt a child's grant binds it to: none when the grant names none, a stand-down when the grant was rejected. */
export function piOrderAttempt(grant: ActiveChildWriteGrant | undefined, rejected: boolean): OrderAttemptResolution {
  if (rejected) return orderStandDown("the child's write grant was rejected, so it names no attempt epoch");
  if (grant === undefined || grant.kind !== "active") return NO_ORDER_ATTEMPT;
  const { work, evidenceLedger } = grant;
  if (work.kind !== "task" || evidenceLedger === undefined) return NO_ORDER_ATTEMPT;
  return Object.freeze({
    kind: "attempt",
    attempt: Object.freeze({
      taskGraphPath: work.taskGraphPath,
      taskId: work.taskId,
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

export type PiOrderFeedback = Readonly<{
  /** The `tool_call` decision: a block with the refusal text, or undefined to admit (noting a stand-down). */
  guardToolCall: (event: PiToolEvent, ctx: PiSessionContext) => PiBlock | undefined;
  /** Read before the recorder appends; handed to `withRecorderNotices` after it. */
  watch: (event: PiToolEvent, ctx: PiSessionContext) => OrderWatch;
}>;

export function createPiOrderFeedback(
  grants: PiChildWriteGrants,
  ports: OrderFeedbackPorts,
  note: StandDownNote = stderrNote,
): PiOrderFeedback {
  const sourceOf = (ctx: PiSessionContext): OrderFeedbackSource => Object.freeze({
    attempt: () => {
      const session = childSessionKey(ctx);
      return piOrderAttempt(grants.active.get(session), grants.rejectedSessions.has(session));
    },
    ports: () => ports,
  });
  return Object.freeze({
    guardToolCall: (event, ctx) => {
      const call = piPendingToolCall(event.toolName, event.input, ctx.cwd);
      return match(guardCallOrder(call, sourceOf(ctx)))
        .returnType<PiBlock | undefined>()
        .with({ kind: "admit" }, () => undefined)
        .with({ kind: "refuse" }, ({ message }) => Object.freeze({ block: true as const, reason: message }))
        .with({ kind: "stand-down" }, ({ reason }) => {
          note(`loom(pi): red-then-green guard not judged, admitting the call (stop still judges the order): ${reason}`);
          return undefined;
        })
        .exhaustive();
    },
    watch: (event, ctx) => watchCallOrder(piPendingToolCall(event.toolName, event.input, ctx.cwd).tool, sourceOf(ctx)),
  });
}

/** The order notice the recorded facts owe, or null. A watch or a notice that stood down is noted on stderr. */
function orderNotice(watch: OrderWatch, minted: readonly Evidence[], note: StandDownNote): string | null {
  const outcome = watch.kind === "watching" ? watch.noticeAfter(minted) : watch;
  return match(outcome)
    .returnType<string | null>()
    .with({ kind: "notice" }, ({ text }) => text)
    .with({ kind: "none" }, () => null)
    .with({ kind: "stand-down" }, ({ reason }) => {
      note(`loom(pi): red-then-green feedback not judged (evidence recorded): ${reason}`);
      return null;
    })
    .exhaustive();
}

/**
 * The result content with what the recorder has to tell the model appended, or
 * null when that is nothing, and the result stays the tool's own: the order
 * notice the recorded facts owe, and each receipt it could not read.
 */
export function withRecorderNotices<Block>(
  content: readonly Block[],
  watch: OrderWatch,
  minted: MintedEvidence,
  note: StandDownNote = stderrNote,
): Array<Block | PiTextBlock> | null {
  const notices = [orderNotice(watch, minted.events, note), unreadReceiptNotice(minted.unreadReceipts)]
    .flatMap((text) => text === null ? [] : [Object.freeze({ type: "text" as const, text: `\n\n${text}` })]);
  return notices.length === 0 ? null : [...content, ...notices];
}
