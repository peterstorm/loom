/**
 * In-flight I6 feedback in a Pi child (ADR-0124): the Pi twin of Claude
 * Code's `guard-red-then-green` PreToolUse hook and of the notice
 * `record-evidence` returns.
 *
 * A child's attempt is the one its parent-issued write grant names: the
 * implementation Task and TaskGraph the grant is bound to, under the parent
 * ledger epoch the grant names (`epochOf(grant agent id, agent type)`, the
 * epoch the evidence recorder appends to and settlement judges). A phase
 * grant, a grant with no ledger address, cleanup debt and a rejected grant
 * name no attempt.
 *
 * - `guardToolCall` (`tool_call`): refuses the write that would break the
 *   order. It never throws: a fault, or an input it cannot read, admits the
 *   call and is noted on stderr, since stop stays the authority.
 * - `watch` (`tool_result`, before the recorder appends) and `withRedThenGreenNotice`
 *   (after it): the notice the recorded facts owe, appended to the result the
 *   model reads.
 *
 * Both read the attempt through the shared shell
 * (`engine/src/handlers/red-then-green-feedback.ts`), so a Pi child and a
 * Claude Code Agent are told the same thing at the same event.
 */

import { piPendingToolCall } from "../engine/src/core/harness-tool-call";
import {
  guardRedThenGreenWrite,
  stderrNote,
  watchRedThenGreen,
  type RedThenGreenAttempt,
  type RedThenGreenFeedbackPorts,
  type RedThenGreenNoticeWatch,
  type StandDownNote,
} from "../engine/src/handlers/red-then-green-feedback";
import { epochOf, pendingWriteFacts } from "../engine/src/machine";
import type { Evidence } from "../engine/src/machine/types";
import { describeCause } from "../engine/src/utils/describe-cause";
import type { ActiveChildWriteGrant, PiChildWriteGrants } from "./child-write-grant";

/** The attempt a child's grant binds it to, or null when the grant names none. */
export function piRedThenGreenAttempt(grant: ActiveChildWriteGrant | undefined, rejected: boolean): RedThenGreenAttempt | null {
  if (rejected || grant === undefined || grant.kind !== "active") return null;
  const { implementationTask, evidenceLedger } = grant;
  if (implementationTask === undefined || evidenceLedger === undefined) return null;
  return Object.freeze({
    taskGraphPath: implementationTask.taskGraphPath,
    taskId: implementationTask.taskId,
    ledger: evidenceLedger.sessionId,
    epoch: epochOf(grant.agentId, evidenceLedger.agentType),
  });
}

type PiToolEvent = Readonly<{ toolName: string; input?: unknown }>;
type PiSessionContext = Readonly<{ cwd: string; sessionManager: Readonly<{ getSessionId: () => string | undefined }> }>;
type PiTextBlock = Readonly<{ type: "text"; text: string }>;

/** The Pi tools whose result can owe a notice: those that mint a FileWrite or a TestRun. */
const WATCHED_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "multi_edit", "bash"]);

export type PiRedThenGreenFeedback = Readonly<{
  /** The `tool_call` decision: a block with the refusal text, or undefined to admit. */
  guardToolCall: (event: PiToolEvent, ctx: PiSessionContext) => Readonly<{ block: true; reason: string }> | undefined;
  /** Read before the recorder appends; null when the call owes no notice. Never throws. */
  watch: (event: PiToolEvent, ctx: PiSessionContext) => RedThenGreenNoticeWatch | null;
}>;

export function createPiRedThenGreenFeedback(
  grants: PiChildWriteGrants,
  ports: RedThenGreenFeedbackPorts,
  note: StandDownNote = stderrNote,
): PiRedThenGreenFeedback {
  const attemptOf = (ctx: PiSessionContext): RedThenGreenAttempt | null => {
    const session = ctx.sessionManager.getSessionId() ?? "";
    return piRedThenGreenAttempt(grants.active.get(session), grants.rejectedSessions.has(session));
  };
  return Object.freeze({
    guardToolCall: (event, ctx) => {
      try {
        const pending = pendingWriteFacts(piPendingToolCall(event.toolName, event.input, ctx.cwd));
        if (pending.length === 0) return undefined;
        const attempt = attemptOf(ctx);
        if (attempt === null) return undefined;
        const guard = guardRedThenGreenWrite(attempt, pending, ports);
        if (guard.kind === "refuse") return Object.freeze({ block: true as const, reason: guard.message });
        if (guard.kind === "unavailable") note(`loom(pi): red-then-green guard not judged, admitting the call (stop still judges I6): ${guard.reason}`);
        return undefined;
      } catch (error) {
        note(`loom(pi): red-then-green guard failed, admitting the call (stop still judges I6): ${describeCause(error)}`);
        return undefined;
      }
    },
    watch: (event, ctx) => {
      try {
        if (!WATCHED_TOOLS.has(event.toolName)) return null;
        const attempt = attemptOf(ctx);
        if (attempt === null) return null;
        const watched = watchRedThenGreen(attempt, ports);
        if (watched.kind === "owed") return watched.noticeAfter;
        if (watched.kind === "unavailable") note(`loom(pi): red-then-green feedback unavailable: ${watched.reason}`);
        return null;
      } catch (error) {
        note(`loom(pi): red-then-green feedback failed before recording: ${describeCause(error)}`);
        return null;
      }
    },
  });
}

/**
 * The result content with the notice the recorded facts owe appended, or
 * null when they owe none. Never throws: a notice that fails is noted and
 * dropped, and the result stays the tool's own.
 */
export function withRedThenGreenNotice<Block>(
  content: readonly Block[],
  watch: RedThenGreenNoticeWatch | null,
  minted: readonly Evidence[],
  note: StandDownNote = stderrNote,
): Array<Block | PiTextBlock> | null {
  if (watch === null) return null;
  try {
    const notice = watch(minted);
    return notice === null ? null : [...content, Object.freeze({ type: "text" as const, text: `\n\n${notice}` })];
  } catch (error) {
    note(`loom(pi): red-then-green notice failed: ${describeCause(error)}`);
    return null;
  }
}
