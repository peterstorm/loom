/**
 * The Pi subagent transcript, read once: `parsePiMessages` proves the
 * harness's message list, `piTranscriptToolCalls` projects it onto the
 * harness-neutral `HarnessToolCall` vocabulary (each call paired with its
 * result), and every reading of what the child did — its write targets, its
 * structured test verdict — is a fold over that one projection, composed in
 * that order from raw messages by `piTranscriptEvidence`. The emission
 * scan and the final-payload candidates read the raw transcript by their own
 * documented postures.
 */

import { match } from "ts-pattern";
import { attributeExit, classifyTestCommandDetailed, type ClassifiedTestCommand } from "../engine/src/machine";
import { splitCommandSegmentsWithOps, stripComment, stripEnvPrefix } from "../engine/src/core/shell-command";
import { plainReading } from "../engine/src/core/shell-line-lexer";
import { extractTestEvidence, testEvidenceOf, type TestEvidence } from "../engine/src/core/test-evidence";
import { boundedThrownCause, describeUnknown } from "../engine/src/core/orchestration-contract/identity";
import { emissionToolFamily, type IssuedEmissionBinding } from "../engine/src/core/emission-tool";
import { failedCallFrame, type EmissionCallFrame, type EmissionToolCall } from "../engine/src/core/emission-observation";
import { isRecord } from "../engine/src/core/plain-record";
import { agentFault, environmentFault, type AttemptFault } from "../engine/src/core/attempt-fault";
import {
  piTranscriptTool,
  piTranscriptToolCall,
  piWriteTargetPaths,
  type PiWriteTargetPathsResult,
  piText,
} from "../engine/src/core/harness-tool-call";
import type { BashToolOutcome, HarnessTool, HarnessToolCall } from "../engine/src/machine/harness-tool-call-types";

export type PiContentBlock =
  | Readonly<{ type: "text"; text: string }>
  | Readonly<{
      type: "toolCall";
      id: string;
      name: string;
      arguments: Readonly<Record<string, unknown>>;
    }>
  | Readonly<{ type: "opaque"; originalType: string }>;

/**
 * One parsed Pi message, discriminated by role. Only a tool result carries
 * tool identity, and it always carries all of it: a `toolResult` without its
 * `toolCallId`/`toolName` is unrepresentable, so no consumer re-checks it.
 * `isError` is a plain boolean — an absent harness flag means "not an error"
 * for every `PiMessage` consumer. The emission scan (`piEmissionCallFrames`)
 * reads the raw transcript instead and deliberately requires an explicit
 * `isError: false`; both readings classify the flag through `toolResultFlag`.
 * Roles no consumer interprets
 * (custom harness entries, summaries) keep their spelling in `originalRole`
 * under the single `other` arm instead of widening `role` to `string`.
 */
export type PiMessage =
  | Readonly<{ role: "user"; content: readonly PiContentBlock[] }>
  | Readonly<{ role: "assistant"; content: readonly PiContentBlock[] }>
  | Readonly<{
      role: "toolResult";
      content: readonly PiContentBlock[];
      toolCallId: string;
      toolName: string;
      isError: boolean;
    }>
  | Readonly<{ role: "other"; originalRole: string; content: readonly PiContentBlock[] }>;

export type PiTranscriptResult<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; errors: readonly string[] }>;

/**
 * Where a malformed message list's defects lie (ADR-0130): only in tool-call
 * blocks the agent emitted (no id or name, arguments not an object, a Bash
 * command not a string), or anywhere in the harness envelope around them.
 * The envelope wins a mix: once it is malformed, the tool calls inside it
 * cannot be trusted to be the agent's either.
 */
export type PiTranscriptDefect = "tool-calls" | "envelope";

/**
 * Whose Attempt Fault a malformed Pi transcript is (ADR-0130), decided here
 * once for every Pi reader: the agent's own `malformed-tool-call` when only
 * the tool-call blocks it emitted are malformed, the environment's
 * `transcript-malformed` when the harness envelope is.
 */
export function transcriptDefectFault(defect: PiTranscriptDefect, detail: string): AttemptFault {
  return match(defect)
    .with("tool-calls", (): AttemptFault => agentFault("malformed-tool-call", detail))
    .with("envelope", (): AttemptFault => environmentFault("transcript-malformed", detail))
    .exhaustive();
}

/** A message-list parse: the messages, or every defect and where they lie. */
export type PiMessagesResult<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; errors: readonly string[]; defect: PiTranscriptDefect }>;

/** The defects of one message-list parse in transcript order, and how many lie in tool-call blocks. */
type PiMessageDefects = { readonly errors: string[]; toolCalls: number };

/** A tool identity field (call id or tool name) as the non-blank string it must be, or `null`. */
const toolIdentity = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value : null;

function parsePiContentBlock(
  block: unknown,
  label: string,
  defects: PiMessageDefects,
): PiContentBlock | null {
  if (!isRecord(block) || typeof block.type !== "string" || block.type.trim() === "") {
    defects.errors.push(`${label} must be a typed content block`);
    return null;
  }
  if (block.type === "text") {
    if (typeof block.text !== "string") {
      defects.errors.push(`${label}.text must be a string`);
      return null;
    }
    return Object.freeze({ type: "text", text: block.text });
  }
  if (block.type === "toolCall") {
    const toolCallDefect = (message: string): void => {
      defects.errors.push(message);
      defects.toolCalls += 1;
    };
    const id = toolIdentity(block.id);
    const name = toolIdentity(block.name);
    const argumentsValue = isRecord(block.arguments) ? block.arguments : null;
    if (id === null) toolCallDefect(`${label}.id must be non-empty`);
    if (name === null) toolCallDefect(`${label}.name must be non-empty`);
    if (argumentsValue === null) toolCallDefect(`${label}.arguments must be an object`);
    if (name?.toLowerCase() === "bash" &&
        (argumentsValue === null || typeof argumentsValue.command !== "string")) {
      toolCallDefect(`${label}.arguments.command must be a string for Bash`);
    }
    if (id === null || name === null || argumentsValue === null) return null;
    return Object.freeze({
      type: "toolCall",
      id,
      name,
      arguments: Object.freeze({ ...argumentsValue }),
    });
  }
  return Object.freeze({ type: "opaque", originalType: block.type });
}

function parseMessageRole(message: Readonly<Record<string, unknown>>, messageLabel: string, errors: string[]): string | null {
  const role = typeof message.role === "string" && message.role.trim() !== "" ? message.role : null;
  if (role === null) errors.push(`${messageLabel}.role must be a non-empty string`);
  return role;
}

type PiMessageContentClassification =
  | Readonly<{ kind: "text"; text: string }>
  | Readonly<{ kind: "typed-blocks"; blocks: readonly (readonly [unknown, string])[] }>
  | Readonly<{ kind: "invalid" }>;

/** One content-shape vocabulary for every native transcript projection.
 * A typed object is exactly one block; it is not presumed to be a tool call —
 * the block parser/scanner must still prove its type and fields. */
function classifyMessageContent(
  contentValue: unknown,
  messageLabel: string,
  rolePresent: boolean,
): PiMessageContentClassification {
  if (typeof contentValue === "string") {
    return rolePresent
      ? { kind: "text", text: contentValue }
      : { kind: "invalid" };
  }
  if (Array.isArray(contentValue)) {
    return {
      kind: "typed-blocks",
      blocks: contentValue.map(
        (block, blockIndex) => [block, `${messageLabel}.content[${blockIndex}]`] as const,
      ),
    };
  }
  if (isRecord(contentValue)) {
    return { kind: "typed-blocks", blocks: [[contentValue, `${messageLabel}.content`] as const] };
  }
  return { kind: "invalid" };
}

/**
 * The harness `isError` flag of one raw message, classified once for both
 * projections of a transcript. Each projection then states its own policy for
 * the `absent` arm: `parsePiMessages` reads it as "not an error", while the
 * emission scan counts only `explicit-success` as a successful execution.
 */
type ToolResultFlag = "explicit-success" | "failed" | "absent" | "malformed";

const toolResultFlag = (message: Readonly<Record<string, unknown>>): ToolResultFlag =>
  message.isError === false ? "explicit-success"
    : message.isError === true ? "failed"
    : message.isError === undefined ? "absent"
    : "malformed";

type PiToolFields = Readonly<{ toolCallId: string | null; toolName: string | null; isError: boolean }>;

/** Tool identity is validated on every role (a present-but-empty field is
 * malformed wherever it appears) and required on `toolResult`; only the
 * tool-result arm of `PiMessage` keeps it. */
function parseToolFields(message: Readonly<Record<string, unknown>>, messageLabel: string, errors: string[]): PiToolFields {
  const toolCallId = toolIdentity(message.toolCallId);
  const toolName = toolIdentity(message.toolName);
  if (message.toolCallId !== undefined && toolCallId === null) {
    errors.push(`${messageLabel}.toolCallId must be non-empty when present`);
  }
  if (message.toolName !== undefined && toolName === null) {
    errors.push(`${messageLabel}.toolName must be non-empty when present`);
  }
  if (message.role === "toolResult") {
    if (toolCallId === null) errors.push(`${messageLabel}.toolCallId must be non-empty`);
    if (toolName === null) errors.push(`${messageLabel}.toolName must be non-empty`);
  }
  const flag = toolResultFlag(message);
  if (flag === "malformed") errors.push(`${messageLabel}.isError must be a boolean when present`);
  return Object.freeze({ toolCallId, toolName, isError: flag === "failed" });
}

/** The role arm for an already-validated message; `null` only for a tool
 * result whose missing identity `parseToolFields` has already reported. */
function piMessageOf(role: string, content: readonly PiContentBlock[], tool: PiToolFields): PiMessage | null {
  switch (role) {
    case "user":
    case "assistant":
      return Object.freeze({ role, content });
    case "toolResult":
      return tool.toolCallId === null || tool.toolName === null
        ? null
        : Object.freeze({ role, content, toolCallId: tool.toolCallId, toolName: tool.toolName, isError: tool.isError });
    default:
      return Object.freeze({ role: "other" as const, originalRole: role, content });
  }
}

/** Parse the untrusted harness payload once so every consumer receives fresh,
 * immutable messages whose complete trusted shape has already been proven. */
export function parsePiMessages(messages: unknown): PiMessagesResult<readonly PiMessage[]> {
  if (!Array.isArray(messages)) return { ok: false, errors: ["messages must be an array"], defect: "envelope" };
  const defects: PiMessageDefects = { errors: [], toolCalls: 0 };
  const { errors } = defects;
  const parsedMessages: PiMessage[] = [];
  messages.forEach((message, messageIndex) => {
    const messageLabel = `messages[${messageIndex}]`;
    if (!isRecord(message)) {
      errors.push(`${messageLabel} must be an object`);
      return;
    }
    const role = parseMessageRole(message, messageLabel, errors);
    const classified = classifyMessageContent(message.content, messageLabel, role !== null);
    if (classified.kind === "invalid") {
      errors.push(`${messageLabel}.content must be an array, string, or typed content block`);
      return;
    }

    const blockErrorsBefore = errors.length;
    const content: PiContentBlock[] = classified.kind === "text"
      ? [Object.freeze({ type: "text", text: classified.text })]
      : [];
    if (classified.kind === "typed-blocks") {
      for (const [block, label] of classified.blocks) {
        const parsedBlock = parsePiContentBlock(block, label, defects);
        if (parsedBlock !== null) content.push(parsedBlock);
      }
    }

    const toolFields = parseToolFields(message, messageLabel, errors);
    const parsed = role !== null && errors.length === blockErrorsBefore
      ? piMessageOf(role, Object.freeze(content), toolFields)
      : null;
    if (parsed !== null) parsedMessages.push(parsed);
  });
  if (errors.length === 0) return { ok: true, value: Object.freeze(parsedMessages) };
  return {
    ok: false,
    errors: Object.freeze([...errors]),
    defect: defects.toolCalls === errors.length ? "tool-calls" : "envelope",
  };
}

// ---------------------------------------------------------------------------
// The projection: every assistant tool call, paired with its result
// ---------------------------------------------------------------------------

/**
 * One tool call a Pi transcript's assistant made, read through the shared Pi
 * vocabulary (`core/harness-tool-call.ts`):
 * - `finished`: the transcript carries its result, so its outcome is the one
 *   `piToolCall` reads from a live `tool_result` event;
 * - `unfinished`: no result follows it (the child stopped mid-call). Its tool
 *   and input are still the call's — a write it may have made is still named —
 *   but it has no outcome, never a fabricated one.
 */
export type PiTranscriptToolCall =
  | Readonly<{ kind: "finished"; call: HarnessToolCall }>
  | Readonly<{ kind: "unfinished"; tool: HarnessTool; input: Readonly<Record<string, unknown>> }>;

type PiToolCallBlock = Extract<PiContentBlock, { type: "toolCall" }>;
type PiToolResultMessage = Extract<PiMessage, { role: "toolResult" }>;

/**
 * Project a parsed transcript onto its tool calls, in call order. A call's
 * result is the first `toolResult` after it naming its id; a later call that
 * reuses an id takes the results after it, and a result no earlier call
 * names is nobody's. Only assistant messages carry calls. `cwd` is the
 * directory the caller reads the calls' relative paths against.
 *
 * Pi appends one result per call, in call order, even for calls it ran in
 * parallel (probed in @earendil-works/pi-agent-core's agent loop), so call
 * order is result order for every transcript Pi writes.
 */
export function piTranscriptToolCalls(
  messages: readonly PiMessage[],
  cwd: string,
): readonly PiTranscriptToolCall[] {
  type PendingCall = { block: PiToolCallBlock; result: PiToolResultMessage | null };
  const calls: PendingCall[] = [];
  const awaitingResult = new Map<string, PendingCall>();
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type !== "toolCall") continue;
        const call: PendingCall = { block, result: null };
        awaitingResult.set(block.id, call);
        calls.push(call);
      }
      continue;
    }
    if (message.role !== "toolResult") continue;
    const call = awaitingResult.get(message.toolCallId);
    if (call === undefined) continue;
    call.result = message;
    awaitingResult.delete(message.toolCallId);
  }
  return Object.freeze(calls.map(({ block, result }): PiTranscriptToolCall => result === null
    ? Object.freeze({ kind: "unfinished", tool: piTranscriptTool(block.name), input: block.arguments })
    : Object.freeze({
        kind: "finished",
        call: piTranscriptToolCall({
          toolName: block.name,
          toolCallId: block.id,
          input: block.arguments,
          content: result.content,
          isError: result.isError,
        }, cwd),
      })));
}

/** The tool and input a projected call names, finished or not. */
const requestOf = (entry: PiTranscriptToolCall): Readonly<{ tool: HarnessTool; input: Readonly<Record<string, unknown>> }> =>
  entry.kind === "finished" ? entry.call : entry;

/**
 * One Write, Edit or MultiEdit call of the projection, read as the write guard
 * reads it (`piWriteTargetPaths`, so an `edits[]`-only multi-edit names each
 * edit's path): its tool, its 1-based position among the transcript's tool
 * calls, and its targets or the refusal naming why none is provable. A call
 * counts whether it finished, failed or never got a result — the transcript is
 * read for every file the child may have written.
 */
type WriteCallReading = Readonly<{ tool: HarnessTool; position: number; targets: PiWriteTargetPathsResult }>;

function writeCallReadings(calls: readonly PiTranscriptToolCall[]): readonly WriteCallReading[] {
  return calls.flatMap((entry, index) => {
    const { tool, input } = requestOf(entry);
    if (tool !== "Write" && tool !== "Edit" && tool !== "MultiEdit") return [];
    return [{ tool, position: index + 1, targets: piWriteTargetPaths(input) }];
  });
}

/**
 * Every path the transcript's write calls targeted, in call order
 * (`writeCallReadings`). A call whose input names no provable target names
 * nothing here; `piUnprovableWriteCalls` names that call instead.
 */
export function piWriteTargets(calls: readonly PiTranscriptToolCall[]): readonly string[] {
  return Object.freeze(writeCallReadings(calls).flatMap(({ targets }) => targets.ok ? targets.value : []));
}

/**
 * Every write call whose input names no provable target, in call order, as
 * `<tool> call #<position>: <refusal>`. Such a call contributes no path to
 * `piWriteTargets`, so a write it may still have made would go unattributed;
 * naming it lets the settlement log show that gap.
 */
export function piUnprovableWriteCalls(calls: readonly PiTranscriptToolCall[]): readonly string[] {
  return Object.freeze(writeCallReadings(calls).flatMap(({ tool, position, targets }) =>
    targets.ok ? [] : [`${tool} call #${position}: ${targets.error}`]));
}

/** An explicit zero-failure marker from the common runner summaries. The
 *  anti-stripping guard for relaxed (non-attributable) compositions: a green
 *  verdict may only be minted when the paired output itself still contains
 *  the runner's zero-failure line, so laundering pipelines that STRIP the
 *  failure counter (`bun test 2>&1 | grep -v fail`) stay fail-closed.
 *  Deliberately NARROW: it matches only runners whose GREEN summary prints
 *  a zero counter (`0 fail` — bun/cargo; `Failures: 0`/`Errors: 0` —
 *  surefire). vitest/pytest/jest green output has no such token, so the
 *  relax is inert for them — the standard attribution path (sole/last
 *  `&&`-attributable segment) still covers the canonical `cd x && runner`
 *  shape there, and anything the relax refuses fails closed (the extension
 *  logs a diagnostic naming exactly why). */
const ZERO_FAILURE_MARKER = /\b0 fail(?:ed|ing)?\b|\bFailures: 0\b|\bErrors: 0\b/;

/** May a non-attributable composition be relaxed — i.e. is the paired output
 *  provably the test runner's OWN, uncontaminated by any other command's
 *  stdout? Two conditions, both structural:
 *
 *  - every segment BEFORE the test is a `cd` preamble (`cd X && bun test` is
 *    the canonical shape). A successful paired result plus the strict runner
 *    summary can keep stdout attributable across that preamble; this does not
 *    claim that `cd` is outcome-neutral or leaves test selection unchanged.
 *    Any other prior (`false && bun test`, `git stash && bun test`) means the
 *    test may never have run.
 *  - every segment AFTER the test is a proven stdin-only PIPE stage. The narrow
 *    grammar admits `tail` without file operands (optionally `-n N`, its
 *    attached form `-nN`, or the GNU tail obsolete form `-N`) and `tee` with
 *    path operands that may write copies of the stream to side-effect files
 *    while forwarding stdin to stdout unchanged — the piped stage's own stdout
 *    stays byte-equal to its stdin, so the paired output is untouched; an
 *    arbitrary pipe command can ignore stdin
 *    and fabricate a green summary just as easily as a sequenced trailer. A
 *    `;`/`&&`/`||`/`&` command after the test is also refused because its stdout
 *    is concatenated into the paired output and would be read as the verdict.
 *
 *  A segment that cannot be located or proven stdin-derived fails closed. */
function isStdinDerivedPipeStage(stage: string): boolean {
  if (/^tail(?:\s+(?:-n\s*|-)[1-9][0-9]*)?$/.test(stage)) return true;
  const [command, ...rawArguments] = stage.split(/\s+/);
  if (command !== "tee") return false;
  const withoutAppend = rawArguments[0] === "-a" ? rawArguments.slice(1) : rawArguments;
  const paths = withoutAppend[0] === "--" ? withoutAppend.slice(1) : withoutAppend;
  return paths.every((path) => !path.startsWith("-") && /^[A-Za-z0-9_./-]+$/.test(path));
}

/** Is the paired output the runner's own, in the command as written and in its plain spelling (ADR-0179)? A command that
 *  a comment's apostrophe hides (`bun test | tail -5 # it's` and then `echo '5 pass'`) shows in the second alone. */
function relaxableComposition(command: string, classified: ClassifiedTestCommand): boolean {
  return match(plainReading(command))
    .with({ kind: "unspelled" }, () => false)
    .with({ kind: "readable" }, { kind: "unreadable" }, ({ text }) => {
      const respelled = text === command ? classified : classifyTestCommandDetailed(text);
      return relaxableReading(command, classified) && respelled !== null && relaxableReading(text, respelled);
    })
    .exhaustive();
}

/** The same of one spelling. */
function relaxableReading(command: string, classified: ClassifiedTestCommand): boolean {
  const segments = splitCommandSegmentsWithOps(command)
    .map((s) => ({ text: stripEnvPrefix(stripComment(s.text).trim()), opBefore: s.opBefore }))
    .filter((s) => s.text !== "");
  const ownIndex = segments.findIndex((s) => s.text === classified.segment);
  if (ownIndex === -1) return false;
  const priorsAreCd = segments.slice(0, ownIndex).every((s) => {
    const head = s.text.split(/\s+/, 1)[0] ?? "";
    return head === "cd" || /^cd\//.test(head);
  });
  if (!priorsAreCd) return false;
  return segments.slice(ownIndex + 1)
    .every((segment) => segment.opBefore === "|" && isStdinDerivedPipeStage(segment.text));
}

/**
 * PI-path exit attribution: the standard rule first (a test segment can own
 * the line's exit only in provable compositions); when it refuses, a relax
 * only for the structured path — where the paired OUTPUT is present and its
 * own summary is the verdict — not for the Claude/ledger paths. The relax
 * requires: the line was not backgrounded, the Bash result was not an error,
 * and the composition is relaxable (see relaxableComposition — the test is
 * headed only by `cd` and trailed only by parser-proven stdin-derived stages,
 * so the paired output is the runner's own). The verdict is then governed by
 * the output summary, and the strict zero-failure marker (caller side) closes
 * line-stripping laundering.
 */
function attributeExitForStructuredEvidence(
  exit: number | null,
  classified: ClassifiedTestCommand,
  command: string,
): { attributed: number | null; relaxed: boolean } {
  const standard = attributeExit(exit, classified);
  if (standard !== null) return { attributed: standard, relaxed: false };
  if (exit !== 0) return { attributed: null, relaxed: false };
  if (classified.isBackgrounded) return { attributed: null, relaxed: false };
  if (!relaxableComposition(command, classified)) return { attributed: null, relaxed: false };
  return { attributed: 0, relaxed: true };
}

/**
 * Diagnosable structured-capture trace: what the pairing saw, and why the
 * last classified test pair did not mint structured evidence. Logged whenever
 * a transcript yields no structured verdict, so a future "why is the wave
 * gate blocked" stops being a forensic mystery.
 */
export interface PiStructuredTestDiagnostics {
  readonly classifiedCommands: readonly string[];
  readonly attributedPairs: number;
  readonly verdict: "structured" | "relaxed" | "no-test-command" | "exit-not-attributable" | "strict-summary-refused" | "no-paired-result";
}

/**
 * One walk over the projected tool calls that classifies each Bash test
 * command and attributes an exit code to its result.
 *
 * Diagnostics and verdicts consume this same event stream, so both describe
 * the same tool-call pairing and exit attribution. It is emitted as events
 * rather than one aggregate return value because diagnostics count
 * classifications and refusals while the verdict only needs paired results.
 */
type TestPairEvent =
  | Readonly<{ kind: "classified"; command: string }>
  | Readonly<{ kind: "attribution-refused" }>
  | Readonly<{
      kind: "paired";
      attributed: ReturnType<typeof attributeExitForStructuredEvidence>;
      text: string;
    }>;

/**
 * The exit attribution reads and the output the verdict parses, from a
 * finished Bash call's outcome. A killed run is a failed one (exit 1, as Pi's
 * `isError` reports it), and its partial output is no evidence. Pi backgrounds
 * no command; one that were would be no pass either.
 */
const testRunOf = (outcome: BashToolOutcome): Readonly<{ exit: number | null; text: string }> =>
  match(outcome)
    .with({ kind: "exited" }, ({ exit, stdout }) => ({ exit, text: stdout }))
    .with({ kind: "exit-unknown" }, ({ stdout }) => ({ exit: null, text: stdout }))
    .with({ kind: "interrupted" }, { kind: "backgrounded" }, () => ({ exit: 1, text: "" }))
    .exhaustive();

/** Pair only parser-proven test commands with their exact Pi tool result.
 * Standard pairs require the test segment to own the Bash exit status; the
 * narrow structured-output relaxation instead derives the verdict from the
 * runner's uncontaminated summary and explicit zero-failure marker. */
function* structuredTestPairs(calls: readonly PiTranscriptToolCall[]): Generator<TestPairEvent> {
  for (const entry of calls) {
    const { tool, input } = requestOf(entry);
    if (tool !== "Bash") continue;
    const command = typeof input.command === "string" ? input.command : "";
    const classified = classifyTestCommandDetailed(command);
    if (classified === null) continue;
    yield { kind: "classified", command };
    if (entry.kind !== "finished" || entry.call.tool !== "Bash") continue;
    const run = testRunOf(entry.call.outcome);
    const attributed = attributeExitForStructuredEvidence(run.exit, classified, command);
    if (attributed.attributed === null) {
      yield { kind: "attribution-refused" };
      continue;
    }
    yield { kind: "paired", attributed, text: run.text };
  }
}

/** Why the projected calls did, or did not, mint a structured test verdict. */
function piStructuredTestDiagnostics(calls: readonly PiTranscriptToolCall[]): PiStructuredTestDiagnostics {
  const classifiedCommands: string[] = [];
  let attributedPairs = 0;
  let verdict: PiStructuredTestDiagnostics["verdict"] = "no-test-command";
  let sawClassified = false;
  let sawAttributionRefusal = false;
  for (const event of structuredTestPairs(calls)) {
    if (event.kind === "classified") {
      sawClassified = true;
      if (!classifiedCommands.includes(event.command)) classifiedCommands.push(event.command);
      continue;
    }
    if (event.kind === "attribution-refused") {
      sawAttributionRefusal = true;
      continue;
    }
    attributedPairs++;
    const evidence = extractTestEvidence(event.text);
    if (!evidence.passed) {
      verdict = "structured"; // a genuine structured FAIL also resolves the trace
      continue;
    }
    if (event.attributed.relaxed && !ZERO_FAILURE_MARKER.test(event.text)) {
      verdict = "strict-summary-refused";
      continue;
    }
    verdict = event.attributed.relaxed ? "relaxed" : "structured";
  }
  let finalVerdict: PiStructuredTestDiagnostics["verdict"];
  if (attributedPairs > 0) {
    finalVerdict = verdict;
  } else if (!sawClassified) {
    finalVerdict = "no-test-command";
  } else if (sawAttributionRefusal) {
    finalVerdict = "exit-not-attributable";
  } else {
    finalVerdict = "no-paired-result";
  }
  return Object.freeze({
    classifiedCommands: Object.freeze(classifiedCommands),
    attributedPairs,
    verdict: finalVerdict,
  });
}

/** The structured verdict of a transcript's latest attributable test run, or
 *  `null` when no run proves one. */
export function piStructuredTestResult(calls: readonly PiTranscriptToolCall[]): TestEvidence | null {
  let latest: TestEvidence | null = null;
  for (const event of structuredTestPairs(calls)) {
    if (event.kind !== "paired") continue;
    const parsedEvidence = extractTestEvidence(event.text);
    // A relaxed (non-attributable) composition may only mint a GREEN verdict
    // when the output still carries the runner's explicit zero-failure line;
    // a structured FAIL is always taken (the gate rejects it either way).
    if (parsedEvidence.passed && event.attributed.relaxed && !ZERO_FAILURE_MARKER.test(event.text)) continue;
    latest = testEvidenceOf(event.attributed.attributed === 0 && parsedEvidence.passed, parsedEvidence.evidence);
  }
  return latest;
}

/** What one implementation transcript proves, every reading folded from the one projection. */
export type PiTranscriptEvidence = Readonly<{
  /** Every path the transcript's file-tool calls targeted (`piWriteTargets`). */
  writeTargets: readonly string[];
  /** Every write call that names no provable target (`piUnprovableWriteCalls`). */
  unprovableWriteCalls: readonly string[];
  /** The latest attributable test run's structured verdict, or `null` when none proves one. */
  testResult: TestEvidence | null;
  /** Why the projection did, or did not, mint `testResult`. */
  testDiagnostics: PiStructuredTestDiagnostics;
}>;

/**
 * The message-level reading of an implementation transcript, in the one
 * production order: parse the harness payload once (`parsePiMessages`),
 * project it against `cwd` (`piTranscriptToolCalls`), then fold the write
 * targets, the unprovable write calls, the structured test verdict and its
 * diagnostics from that same
 * projection. Settlement and the evidence-classification tests both cross
 * this seam, so the order cannot drift between them.
 */
export function piTranscriptEvidence(messages: unknown, cwd: string): PiMessagesResult<PiTranscriptEvidence> {
  const parsed = parsePiMessages(messages);
  if (!parsed.ok) return parsed;
  const calls = piTranscriptToolCalls(parsed.value, cwd);
  return Object.freeze({
    ok: true as const,
    value: Object.freeze({
      writeTargets: piWriteTargets(calls),
      unprovableWriteCalls: piUnprovableWriteCalls(calls),
      testResult: piStructuredTestResult(calls),
      testDiagnostics: piStructuredTestDiagnostics(calls),
    }),
  });
}

/**
 * Collect every candidate final text payload from a Pi subagent result.
 *
 * Deliberately COLLECTS rather than selects. A Pi result is a list of content
 * blocks, and more than one text block means the engine genuinely cannot tell
 * which is the Agent's final answer. Returning them all lets
 * `parseFinalPayload` refuse the ambiguity; picking the last one here would
 * bury that decision in an adapter and hash whichever block happened to come
 * last as if it were the result.
 *
 * Text is passed through verbatim — no trim, no join, no normalisation — so
 * the bytes hashed on the Pi side are byte-identical to Claude's for the same
 * Agent output.
 */
export function piFinalPayloadCandidates(
  content: unknown,
): PiTranscriptResult<readonly Readonly<{ origin: string; text: string }>[]> {
  if (!Array.isArray(content)) {
    return { ok: false, errors: ["pi result content must be an array of blocks"] };
  }
  const candidates: Readonly<{ origin: string; text: string }>[] = [];
  for (const [index, block] of content.entries()) {
    if (!isRecord(block) || block["type"] !== "text") continue;
    const text = block["text"];
    if (typeof text !== "string") {
      return { ok: false, errors: [`pi text block at index ${index} carries no string text`] };
    }
    candidates.push({ origin: `content[${index}].text`, text });
  }
  return { ok: true, value: Object.freeze(candidates) };
}

/** Bound decoded native input before the legacy adapter allocates copied message/block arrays. */
function successorTranscriptBudgetProblem(raw: unknown): string | null {
  const pending: { value: unknown; depth: number }[] = [{ value: raw, depth: 0 }];
  let remainingValues = 65_536;
  let remainingText = 16_777_216;
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { value, depth } = next;
    if (--remainingValues < 0 || depth > 32) return "successor native transcript exceeds decoded work/depth budget";
    if (typeof value === "string") remainingText -= Buffer.byteLength(value, "utf8");
    if (remainingText < 0) return "successor native transcript exceeds 16777216 text-byte budget";
    if (typeof value !== "object" || value === null) continue;
    if (Array.isArray(value) && value.length > remainingValues - pending.length) return "successor native transcript exceeds array budget";
    const keys = Reflect.ownKeys(value);
    if (keys.length > remainingValues - pending.length + 1) return "successor native transcript exceeds object budget";
    for (const key of keys) {
      if (Array.isArray(value) && key === "length") continue;
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key !== "string" || field === undefined || !("value" in field)) return "successor native transcript must contain only own data";
      remainingText -= Buffer.byteLength(key, "utf8");
      pending.push({ value: field.value, depth: depth + 1 });
    }
  }
  return remainingText < 0 ? "successor native transcript exceeds text-byte budget" : null;
}

/**
 * Every candidate final payload from a whole Pi subagent RESULT.
 *
 * Claude's transcript makes "the final assistant text" unambiguous by
 * construction — one message per JSONL line, so its adapter accepts the final
 * non-empty line only when that line is an assistant message. Pi hands back a
 * message list, so the equivalent is the LAST assistant message's content
 * blocks; anything earlier is mid-conversation, not the Agent's answer.
 *
 * Ambiguity inside that message is still refused rather than resolved here:
 * `piFinalPayloadCandidates` collects every text block and `parseFinalPayload`
 * decides, so a two-text-block final message is a rejection on both harnesses
 * instead of a silent "pick the last one" in one of them.
 */
export function piResultFinalPayloadCandidates(
  messages: unknown,
  purpose?: "standalone-successor",
): PiTranscriptResult<readonly Readonly<{ origin: string; text: string }>[]> {
  if (purpose === "standalone-successor") {
    try {
      const problem = successorTranscriptBudgetProblem(messages);
      if (problem !== null) return { ok: false, errors: [problem] };
    } catch (thrown) {
      const cause = boundedThrownCause(thrown, "transcript");
      return { ok: false, errors: [`successor native transcript cannot be inspected safely: ${cause.name}: ${cause.message}`] };
    }
  }
  const parsed = parsePiMessages(messages);
  if (!parsed.ok) return parsed;
  for (let index = parsed.value.length - 1; index >= 0; index -= 1) {
    const message = parsed.value[index];
    if (message === undefined || message.role !== "assistant") continue;
    return piFinalPayloadCandidates(message.content);
  }
  return { ok: true, value: Object.freeze([]) };
}

// ---------------------------------------------------------------------------
// Emission call observations (T5; FR-014/AD-8)
// ---------------------------------------------------------------------------

/**
 * The complete, request-bound emission-tool call frames observed in a Pi
 * child transcript — the observation half the capture adapters fold through
 * the engine's `observeEmissionCalls` and the issued binding's selection.
 *
 * Posture, so the two projections of one transcript cannot drift:
 *
 * - TOLERANT, INDEPENDENT SCAN. This scan does NOT go through
 *   `parsePiMessages`: an emission call must remain observable even when an
 *   unrelated block elsewhere in the transcript is malformed, and the
 *   incomplete/failed observation arm (AD-8) needs per-call classification
 *   the wholesale-failing message parser cannot express. The fallback
 *   candidates keep going through `parsePiMessages`/`piResultFinalPayloadCandidates`
 *   unchanged — a transcript the parser refuses still refuses capture there,
 *   so this tolerance cannot weaken what the capture seam accepts.
 * - ASSISTANT TOOL CALLS ONLY (AD-8). Tool-call blocks in any other role, and
 *   every non-toolCall block, are not emission observations. JSON pasted into
 *   text is a `FinalPayloadCandidate`, never an emission frame — the two
 *   vocabularies share no constructor.
 * - FAMILY BY REGISTRY, NOT BY SHAPE. A block is emission-suspect when its
 *   tool name is a frozen-registry emission name (its producer kind is the
 *   registry's fact for that name) or a prefix-reserved name the registry
 *   does not freeze — the latter is an observed-but-unbindable call, refused
 *   as an incomplete frame rather than absorbed as absence (FR-014).
 * - REQUEST BOUND BY ATTRIBUTION (FR-014). The frame's `requestId` is the
 *   issued binding's — the adapter's attribution from the correlated request
 *   authority, verified (never trusted) by the selection's binding check. A
 *   frame's `kind` is the OBSERVED registry kind of the called tool, so a
 *   call to a different producer kind's tool arrives as a complete frame
 *   carrying the wrong kind — the selection refuses it (`unexpected-kind`)
 *   before any version consultation, and it can never select its own
 *   decoder. A frame's `version` is the issued binding's: the FR-008
 *   readiness barrier proved the child's actual registered tool matches the
 *   issued kind/version/digest BEFORE any model request, which is the
 *   precondition that makes the attribution sound; the selection re-verifies
 *   request and kind against the same issued authority.
 * - SUCCESSFUL EXECUTION ONLY (AS-021). An assistant tool-call block becomes
 *   complete only when the transcript also carries its finalized, successful
 *   Pi `toolResult` — one carrying an explicit `isError: false`. Unlike
 *   `parsePiMessages`, an absent flag is NOT read as success here. One
 *   `isError: true` result makes a failed frame, whether the tool threw or Pi
 *   refused the arguments before execute: its arguments are never the payload,
 *   and the final message may still answer. Aborted/error turns, missing,
 *   duplicate, malformed, or flagless results become incomplete frames, so
 *   streamed but unexecuted arguments can never become authoritative output.
 * - ARGUMENTS AS OBSERVED. Complete frames carry a frozen shallow snapshot of
 *   the parsed arguments object's enumerable properties. The snapshot does
 *   not preserve object identity or original JSON bytes; Pi exposes neither
 *   the generated bytes nor duplicate keys at this seam.
 */
export function piEmissionCallFrames(
  messages: unknown,
  issued: IssuedEmissionBinding,
): PiTranscriptResult<readonly EmissionCallFrame[]> {
  if (!Array.isArray(messages)) return { ok: false, errors: ["messages must be an array"] };
  try {
    const problem = successorTranscriptBudgetProblem(messages);
    if (problem !== null) return { ok: false, errors: [problem] };
  } catch (thrown) {
    const cause = boundedThrownCause(thrown, "transcript");
    return { ok: false, errors: [`emission transcript cannot be inspected safely: ${cause.name}: ${cause.message}`] };
  }
  // Local and never escaping: only each call's result count and singleton are read.
  const resultsByCallId = new Map<string, Readonly<{ toldAt: number; result: Record<string, unknown> }>[]>();
  for (const [messageIndex, message] of messages.entries()) {
    if (!isRecord(message) || message["role"] !== "toolResult") continue;
    const toolCallId = toolIdentity(message["toolCallId"]);
    if (toolCallId === null) continue;
    const results = resultsByCallId.get(toolCallId);
    if (results === undefined) resultsByCallId.set(toolCallId, [{ toldAt: messageIndex, result: message }]);
    else results.push({ toldAt: messageIndex, result: message });
  }
  const frames: EmissionCallFrame[] = [];
  // Every refusal arm below records one incomplete frame and moves on; their
  // ORDER is the diagnostic precedence.
  const incomplete = (toolCallId: string | null, reason: string): void => {
    frames.push(Object.freeze({ kind: "incomplete" as const, toolCallId, reason }));
  };
  for (const [messageIndex, message] of messages.entries()) {
    // A corrupt unrelated entry cannot carry an emission call; the fallback
    // projection's own parse still refuses the transcript wholesale.
    if (!isRecord(message) || message["role"] !== "assistant") continue;
    const classified = classifyMessageContent(message["content"], `messages[${messageIndex}]`, true);
    if (classified.kind !== "typed-blocks") continue;
    for (const [block, origin] of classified.blocks) {
      if (!isRecord(block) || block["type"] !== "toolCall") continue;
      const family = emissionToolFamily(block["name"]);
      if (family.kind === "unrelated") continue;
      const toolCallId = toolIdentity(block["id"]);
      if (family.kind === "unregistered-emission-name") {
        incomplete(toolCallId, `${origin} names tool ${describeUnknown(block["name"])}, which selects no frozen registry producer kind`);
        continue;
      }
      if (toolCallId === null) {
        incomplete(null, `an emission tool call to ${describeUnknown(block["name"])} was observed without a recoverable tool-call identity (${origin})`);
        continue;
      }
      // Causal diagnostic precedence (FR-014): turn finalization is checked
      // BEFORE argument shape — an aborted/error turn invalidates every call
      // in it regardless of how its arguments look, so the finalization is
      // the reason an observation is incomplete, not the argument form.
      const stopReason = message["stopReason"];
      if (stopReason === "aborted" || stopReason === "error") {
        incomplete(toolCallId, `emission tool call ${toolCallId} belongs to an assistant turn finalized as ${stopReason} (${origin})`);
        continue;
      }
      const called = (args: unknown): EmissionToolCall => Object.freeze({
        requestId: issued.requestId, toolCallId, kind: Object.freeze({ kind: family.producerKind }), version: issued.version, arguments: args,
      });
      const results = resultsByCallId.get(toolCallId) ?? [];
      const [only] = results;
      // Before the arguments' shape: that may be the very reason the call failed.
      if (only !== undefined && results.length === 1 && only.result["toolName"] === block["name"] && toolResultFlag(only.result) === "failed") {
        frames.push(failedCallFrame({ call: called(block["arguments"]), calledAt: messageIndex, toldAt: only.toldAt, origin, said: piText(only.result["content"]) }));
        continue;
      }
      if (!isRecord(block["arguments"])) {
        incomplete(toolCallId, `emission tool call ${toolCallId} was observed with ${describeUnknown(block["arguments"])} arguments, not an object (${origin})`);
        continue;
      }
      if (only === undefined || results.length > 1) {
        incomplete(toolCallId, results.length === 0
          ? `emission tool call ${toolCallId} has no finalized tool result (${origin})`
          : `emission tool call ${toolCallId} has ${results.length} finalized tool results; exactly one is required (${origin})`);
        continue;
      }
      if (only.result["toolName"] !== block["name"]) {
        incomplete(toolCallId, `emission tool call ${toolCallId} finalized under mismatched tool result ${describeUnknown(only.result["toolName"])} (${origin})`);
        continue;
      }
      // Only an explicit `isError: false` is a successful execution here; an
      // absent flag is incomplete, unlike the `PiMessage` reading.
      if (toolResultFlag(only.result) !== "explicit-success") {
        incomplete(toolCallId, `emission tool call ${toolCallId} has non-success isError ${describeUnknown(only.result["isError"])} (${origin})`);
        continue;
      }
      frames.push(Object.freeze({ kind: "complete" as const, call: called(Object.freeze({ ...block["arguments"] })), calledAt: messageIndex }));
    }
  }
  return { ok: true, value: Object.freeze(frames) };
}
