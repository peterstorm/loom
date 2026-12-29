/**
 * The Claude transcript projection: everything the engine reads out of one
 * Claude Code subagent transcript, as pure functions over its lines.
 *
 * `parseClaudeTranscript` parses every non-blank JSONL line ONCE and runs the
 * one forward walk over the parsed entries; every projection below reads that
 * value instead of re-parsing or re-walking the text:
 *
 *  - the final-payload candidates (`claudeTranscriptCandidates`, handback-aware,
 *    STRICT about malformed JSON on the lines the final turn reaches);
 *  - the opening spawn prompt (`claudeTranscriptSpawnPrompt`);
 *  - the emission-tool-call frames and the walk's own incompleteness
 *    (`claudeEmissionScan`, TOLERANT, counting what it cannot classify);
 *  - every successful tool result's text (`claudeToolOutputs`, the read-coverage
 *    observation's input, ADR-0022);
 *  - the models its answers name (`claudeAnswerModels`, ADR-0195).
 *
 * The emission family is the frozen registry's ONE classification
 * (`emissionToolFamily`, core/emission-tool), the same the Pi adapter uses.
 * No I/O: the shell (handlers/subagent-stop) reads and bounds the bytes; a
 * malformed final turn is a typed failure here, never a throw.
 */
import { match } from "ts-pattern";
import { emissionToolFamily, type EmissionSchemaVersion } from "./emission-tool";
import type { FinalPayloadCandidate } from "./harness-capture";
import { failedCallFrame, type EmissionCallFrame, type EmissionToolCall } from "./emission-observation";
import type { PayloadProducerKindName } from "./agent-catalog-projections";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import { isRecord } from "./plain-record";
import { claudeRecordKind } from "./claude-record-kind";

type Block = Readonly<Record<string, unknown>>;

/** One non-blank transcript line, parsed once: its JSON value, or the parse error message. */
type ParsedLine =
  | Readonly<{ index: number; kind: "json"; value: unknown }>
  | Readonly<{ index: number; kind: "json-error"; error: string }>;

interface ToolUseBlock {
  readonly origin: string;
  /** The line its message began on: Claude Code writes one message as several
   *  lines, and may put the result of an early call between them. */
  readonly calledAt: number;
  readonly id: string | null;
  readonly name: unknown;
  readonly input: unknown;
}

/** A call's results: how many, and the last one's line, flag and content. */
type ToolResultCount = Readonly<{ lineIndex: number; isError: unknown; content: unknown; count: number }>;

/** The forward walk's findings: tool calls, their results, the successful
 *  result texts, and the walk's own incompleteness evidence. */
type ToolWalk = Readonly<{
  toolUses: readonly ToolUseBlock[];
  resultsByCallId: ReadonlyMap<string, ToolResultCount>;
  toolOutputs: readonly string[];
  unclassifiableLineCount: number;
  firstUnclassifiableLineOrigin: string | null;
  orphanResultIds: readonly string[];
}>;

/** One transcript, parsed once and walked once. Opaque to callers: read it only through the projections. */
export type ClaudeTranscript = Readonly<{ lines: readonly ParsedLine[]; walk: ToolWalk }>;

/** What a final-turn read concluded: its candidates, or the 1-based line it found corrupt. */
export type ClaudeTranscriptRead<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; error: string }>;

function parseLine(line: string, index: number): ParsedLine {
  try {
    return Object.freeze({ index, kind: "json", value: JSON.parse(line) as unknown });
  } catch (error) {
    return Object.freeze({ index, kind: "json-error", error: error instanceof Error ? error.message : String(error) });
  }
}

/** The tolerant view of one parsed line: a message with a content array, a
 *  line that is not a JSON object at all, or neither (omitted). A harness
 *  record is classifiable but never a message: its `api-request-blob` copy of
 *  an earlier turn would otherwise double-count tool results. */
type TolerantLine =
  | Readonly<{ kind: "message"; index: number; id: unknown; role: unknown; content: readonly unknown[] }>
  | Readonly<{ kind: "unclassifiable"; index: number }>
  | null;

function tolerantLineOf(line: ParsedLine): TolerantLine {
  // Deliberately not `isRecord`: a top-level JSON array is a classifiable
  // (message-less) line, not an unclassifiable one, so it never marks the walk
  // incomplete.
  if (line.kind === "json-error" || typeof line.value !== "object" || line.value === null) {
    return { kind: "unclassifiable", index: line.index };
  }
  if (claudeRecordKind(line.value) === "harness") return null;
  const message = (line.value as Record<string, unknown>)["message"];
  if (!isRecord(message)) return null;
  return Array.isArray(message["content"])
    ? { kind: "message", index: line.index, id: message["id"], role: message["role"], content: message["content"] }
    : null;
}

/** The text of one tool result: one string, or its text blocks joined. */
function toolResultText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  return content.flatMap((item: unknown) =>
    isRecord(item) && item["type"] === "text" && typeof item["text"] === "string" ? [item["text"]] : []).join("\n");
}

/**
 * The ONE forward walk. TOLERANT, like the Pi adapter's independent scan: an
 * unrelated malformed line cannot carry an emission call and is skipped for
 * the frames — but it is COUNTED (AD-8): an unclassifiable line could hide an
 * emission call, so the frame set cannot claim absence over it, and the count
 * plus the orphan tool results surface in the observation instead of being
 * absorbed as silence. Tool outputs skip unclassifiable lines: they can only
 * withhold read credit, never grant it, because each counted page is
 * re-verified against the frozen diff text. Orphan results are sound because
 * the shell rejects oversize transcripts outright — the walk always sees the
 * whole transcript, never a head-truncated window.
 */
function walkToolBlocks(lines: readonly ParsedLine[]): ToolWalk {
  const toolUses: ToolUseBlock[] = [];
  const messageStarts = new Map<string, number>();
  const resultCounts = new Map<string, ToolResultCount>();
  const toolOutputs: string[] = [];
  let unclassifiableLineCount = 0;
  let firstUnclassifiableLineOrigin: string | null = null;
  for (const parsed of lines) {
    const line = tolerantLineOf(parsed);
    if (line === null) continue;
    const origin = `transcript.line[${line.index}]`;
    if (line.kind === "unclassifiable") {
      unclassifiableLineCount += 1;
      firstUnclassifiableLineOrigin ??= origin;
      continue;
    }
    const calledAt = typeof line.id === "string" ? messageStarts.get(line.id) ?? line.index : line.index;
    if (typeof line.id === "string") messageStarts.set(line.id, calledAt);
    for (const record of line.content) {
      if (!isRecord(record)) continue;
      if (line.role === "assistant" && record["type"] === "tool_use") {
        const id = typeof record["id"] === "string" && record["id"].trim() !== "" ? record["id"] : null;
        toolUses.push({ origin, calledAt, id, name: record["name"], input: record["input"] });
      } else if (line.role === "user" && record["type"] === "tool_result") {
        const toolUseId = record["tool_use_id"];
        if (typeof toolUseId === "string" && toolUseId !== "") {
          const seen = resultCounts.get(toolUseId);
          resultCounts.set(toolUseId, { lineIndex: line.index, isError: record["is_error"], content: record["content"], count: (seen?.count ?? 0) + 1 });
        }
        if (record["is_error"] !== true) {
          const text = toolResultText(record["content"]);
          if (text !== null) toolOutputs.push(text);
        }
      }
    }
  }
  const observedCallIds = new Set(toolUses.flatMap(({ id }) => id === null ? [] : [id]));
  return Object.freeze({
    toolUses: Object.freeze(toolUses),
    resultsByCallId: resultCounts,
    toolOutputs: Object.freeze(toolOutputs),
    unclassifiableLineCount,
    firstUnclassifiableLineOrigin,
    orphanResultIds: Object.freeze([...resultCounts.keys()].filter((id) => !observedCallIds.has(id))),
  });
}

/** Parse every non-blank line once and run the one forward walk. */
export function parseClaudeTranscript(lines: readonly string[]): ClaudeTranscript {
  const parsed = Object.freeze(lines.flatMap((line, index) => line.trim().length === 0 ? [] : [parseLine(line, index)]));
  return Object.freeze({ lines: parsed, walk: walkToolBlocks(parsed) });
}

/** The `message` object of one parsed line (strict): a JSON error is corruption with its 1-based line number. */
function strictMessageOf(line: ParsedLine, position: string): ClaudeTranscriptRead<Readonly<Record<string, unknown>> | null> {
  if (line.kind === "json-error") {
    return { ok: false, error: `invalid ${position} Claude transcript JSON at line ${line.index + 1}: ${line.error}` };
  }
  if (!isRecord(line.value)) return { ok: true, value: null };
  const message = line.value["message"];
  return { ok: true, value: isRecord(message) ? message : null };
}

/** One conversation line of the transcript, by role. */
type ConversationLine = Readonly<{ index: number; role: "assistant" | "user"; messageId: string | null; content: readonly Block[] }>;

/** A line as a conversation entry, or `null` for anything else (attachments, system lines, harness request copies, …). */
function conversationLineOf(line: ParsedLine): ClaudeTranscriptRead<ConversationLine | null> {
  // Harness records are skipped before any message is read, as in the tolerant walk.
  if (line.kind === "json" && claudeRecordKind(line.value) === "harness") return { ok: true, value: null };
  const message = strictMessageOf(line, "final");
  if (!message.ok) return message;
  if (message.value === null || !Array.isArray(message.value["content"])) return { ok: true, value: null };
  const role = message.value["role"];
  if (role !== "assistant" && role !== "user") return { ok: true, value: null };
  return {
    ok: true,
    value: Object.freeze({
      index: line.index,
      role,
      messageId: typeof message.value["id"] === "string" ? message.value["id"] : null,
      content: (message.value["content"] as readonly unknown[]).filter(isRecord),
    }),
  };
}

const isToolResultLine = (line: ConversationLine): boolean =>
  line.role === "user" && line.content.length > 0 && line.content.every((block) => block["type"] === "tool_result");

const textsOf = (line: ConversationLine): readonly string[] =>
  line.content
    .filter((block) => block["type"] === "text")
    .map((block) => block["text"])
    .filter((text): text is string => typeof text === "string");

/**
 * One `SubagentHandback` call of the final turn, by what answered it.
 *  - `delivered`: a successful tool_result.
 *  - `failed`: a tool_result with an error; the caller got no report.
 *  - `pending`: no tool_result. Claude Code (from 2.1.353) runs SubagentStop
 *    before it completes the call, so that a hook can still block it. At a stop
 *    this is the report, and its result is written only after the hook returns.
 */
type Handback = Readonly<{ standing: "delivered" | "failed" | "pending"; index: number; message: unknown }>;

function handbacksOf(message: readonly ConversationLine[], results: ReadonlyMap<string, boolean>): readonly Handback[] {
  return message.flatMap(({ index, content }) => content.flatMap((block): Handback[] => {
    if (block["type"] !== "tool_use" || block["name"] !== "SubagentHandback" || typeof block["id"] !== "string") return [];
    const isError = results.get(block["id"]);
    return [{
      standing: isError === undefined ? "pending" : isError ? "failed" : "delivered",
      index,
      message: isRecord(block["input"]) ? block["input"]["message"] : undefined,
    }];
  }));
}

/** How a transcript ends: with handback calls, with assistant text (legacy), or with neither. */
type FinalTurn =
  | Readonly<{ kind: "handbacks"; handbacks: NonEmpty<Handback> }>
  | Readonly<{ kind: "text"; line: ConversationLine }>
  | Readonly<{ kind: "none" }>;

/**
 * The FINAL TURN of a Claude transcript.
 *
 * Only the final turn is examined — no earlier turn is ever searched as a
 * fallback. Lines that are not conversation entries (`attachment`, `system`,
 * …) carry no payload and are skipped wherever they fall, so a harness
 * bookkeeping line written after the subagent stopped cannot hide its result.
 *
 * The final turn takes one of two shapes:
 *  - SubagentHandback: current Claude Code subagents deliver their report by
 *    calling the `SubagentHandback` tool. The turn then ends with ONE assistant
 *    message — which Claude writes as several assistant lines sharing a message
 *    id when the model made parallel calls — and whichever user tool_result
 *    lines already answer it. The message's other blocks (prose, other tool
 *    calls) are never a result.
 *  - legacy: it ends with an assistant line that belongs to no handback.
 *
 * A syntactically malformed line the final turn reaches is reported as
 * transcript corruption with its line number; a torn or malformed line in an
 * EARLIER turn is not this read's evidence.
 */
function finalTurnOf({ lines }: ClaudeTranscript): ClaudeTranscriptRead<FinalTurn> {
  // Walk backwards, parsing only as far as the final turn reaches.
  let cursor = lines.length;
  const previousConversationLine = (): ClaudeTranscriptRead<ConversationLine | null> => {
    while (--cursor >= 0) {
      const line = conversationLineOf(lines[cursor]);
      if (!line.ok || line.value !== null) return line;
    }
    return { ok: true, value: null };
  };
  const results = new Map<string, boolean>();
  let caller = previousConversationLine();
  while (caller.ok && caller.value !== null && isToolResultLine(caller.value)) {
    for (const block of caller.value.content) {
      if (typeof block["tool_use_id"] === "string") results.set(block["tool_use_id"], block["is_error"] === true);
    }
    caller = previousConversationLine();
  }
  if (!caller.ok) return caller;
  const last = caller.value;
  if (last === null || last.role !== "assistant") return { ok: true, value: { kind: "none" } };
  // Claude writes one line per block of a multi-call message, all sharing its
  // message id. A turn that ends in plain text made no call, so its earlier
  // lines are not read.
  const message: ConversationLine[] = [last];
  if (last.messageId !== null && (results.size > 0 || last.content.some((block) => block["type"] === "tool_use"))) {
    for (let line = previousConversationLine(); ; line = previousConversationLine()) {
      if (!line.ok) return line;
      if (line.value?.role !== "assistant" || line.value.messageId !== last.messageId) break;
      message.unshift(line.value);
    }
  }
  const handbacks = nonEmpty(handbacksOf(message, results));
  if (handbacks !== null) return { ok: true, value: { kind: "handbacks", handbacks } };
  return { ok: true, value: results.size === 0 ? { kind: "text", line: last } : { kind: "none" } };
}

/**
 * The payloads the final turn carries: each handback's string message unless
 * the call failed, or a legacy ending's text blocks. Any other final turn
 * yields no candidate, so the payload rules still reject instead of accepting
 * salvage. Several candidates are reported as the ambiguity they are: choosing
 * or joining them is the shared payload rule's decision.
 */
export function claudeTranscriptCandidates(transcript: ClaudeTranscript): ClaudeTranscriptRead<readonly FinalPayloadCandidate[]> {
  const turn = finalTurnOf(transcript);
  if (!turn.ok) return turn;
  return { ok: true, value: Object.freeze(match(turn.value)
    .with({ kind: "none" }, (): FinalPayloadCandidate[] => [])
    .with({ kind: "text" }, ({ line }) => textsOf(line).map((text, blockIndex): FinalPayloadCandidate =>
      Object.freeze({ origin: `transcript.line[${line.index}].block[${blockIndex}]`, text })))
    .with({ kind: "handbacks" }, ({ handbacks }) => handbacks.flatMap(({ standing, index, message }): FinalPayloadCandidate[] =>
      standing === "failed" || typeof message !== "string"
        ? []
        : [Object.freeze({ origin: `transcript.line[${index}].handback`, text: message })]))
    .exhaustive()) };
}

/**
 * True when the final turn's `SubagentHandback` was already delivered: the
 * subagent has ended, so the harness cannot keep it working and a SubagentStop
 * block would only drop the stop's settlement. A pending handback can still be
 * blocked, so it is false, as is a failed one, a legacy final text or a
 * corrupt final turn.
 */
export function claudeFinalTurnHandedBack(transcript: ClaudeTranscript): boolean {
  const turn = finalTurnOf(transcript);
  return turn.ok && turn.value.kind === "handbacks" && turn.value.handbacks.some(({ standing }) => standing === "delivered");
}

/**
 * The prompt a Claude subagent was spawned with: its transcript's opening user
 * message, written by the harness from the Agent call's prompt. Harness records
 * are skipped: Claude Code may write an attachment before the prompt. `null`
 * when the first other line is not such a message (it then carries no request
 * marker).
 */
export function claudeTranscriptSpawnPrompt(transcript: ClaudeTranscript): ClaudeTranscriptRead<string | null> {
  const opening = transcript.lines.find((line) => line.kind === "json-error" || claudeRecordKind(line.value) === "conversation");
  if (opening === undefined) return { ok: true, value: null };
  const message = strictMessageOf(opening, "opening");
  if (!message.ok) return message;
  if (message.value === null || message.value["role"] !== "user") return { ok: true, value: null };
  const content = message.value["content"];
  if (typeof content === "string") return { ok: true, value: content };
  if (!Array.isArray(content)) return { ok: true, value: null };
  const texts = (content as readonly unknown[])
    .filter((block): block is Readonly<Record<string, unknown>> => isRecord(block) && block["type"] === "text")
    .map((block) => block["text"])
    .filter((text): text is string => typeof text === "string");
  return { ok: true, value: texts.join("\n") };
}

/** Every successful tool result's text, in transcript order (ADR-0022). An
 *  `is_error` result delivered nothing the Agent can be credited with reading. */
export function claudeToolOutputs(transcript: ClaudeTranscript): readonly string[] {
  return transcript.walk.toolOutputs;
}

/** The model each assistant message of the conversation names, in order, as the harness wrote it (ADR-0195). */
export function claudeAnswerModels({ lines }: ClaudeTranscript): readonly unknown[] {
  return lines.flatMap((line) => {
    if (line.kind === "json-error" || claudeRecordKind(line.value) === "harness") return [];
    const message = isRecord(line.value) ? line.value.message : undefined;
    return isRecord(message) && message.role === "assistant" ? [message.model] : [];
  });
}

/** What the frame scan attributes to each observed call: the correlated
 *  request's id (verified, never trusted, by the selection's binding check)
 *  and the registration's issued schema version — version and digest come
 *  from the ISSUED registration, never from the model's arguments (AD-7). */
export type ClaudeEmissionAttribution = Readonly<{
  requestId: string;
  version: EmissionSchemaVersion | null;
}>;

/** The emission-call frame scan's result: the observed call frames, and BESIDE
 *  them (never as one of them) the walk's own incompleteness, or `null` when
 *  the walk classified every line and correlated every tool result. */
export type ClaudeEmissionScan = Readonly<{
  frames: readonly EmissionCallFrame[];
  walkIncompleteness: string | null;
}>;

const incomplete = (toolCallId: string | null, reason: string): EmissionCallFrame =>
  Object.freeze({ kind: "incomplete" as const, toolCallId, reason });

/** One observed emission-family call as its frame: the guards run in order and
 *  the first that fails names why the call is incomplete. */
function emissionCallFrame(
  toolUse: ToolUseBlock,
  producerKind: PayloadProducerKindName,
  resultsByCallId: ReadonlyMap<string, ToolResultCount>,
  attributed: ClaudeEmissionAttribution,
): EmissionCallFrame {
  const { id, origin, calledAt } = toolUse;
  if (id === null) {
    return incomplete(null, `an emission tool call to ${JSON.stringify(toolUse.name)} was observed without a recoverable tool-call identity (${origin})`);
  }
  const { requestId, version } = attributed;
  if (version === null) {
    return incomplete(id, `emission tool call ${id} carries no issued schema version to bind against (${origin})`);
  }
  const called = (args: unknown): EmissionToolCall =>
    Object.freeze({ requestId, toolCallId: id, kind: Object.freeze({ kind: producerKind }), version, arguments: args });
  const result = resultsByCallId.get(id);
  // Before the arguments' shape: that may be the very reason the call failed.
  if (result?.count === 1 && result.isError === true) {
    return failedCallFrame({ call: called(toolUse.input), calledAt, toldAt: result.lineIndex, origin, said: toolResultText(result.content) ?? "" });
  }
  if (!isRecord(toolUse.input)) {
    return incomplete(id, `emission tool call ${id} was observed with ${JSON.stringify(toolUse.input)} arguments, not an object (${origin})`);
  }
  if (result === undefined) return incomplete(id, `emission tool call ${id} has no finalized tool result (${origin})`);
  if (result.count !== 1) {
    return incomplete(id, `emission tool call ${id} has ${result.count} finalized tool results; exactly one is required (${origin})`);
  }
  // Claude Code leaves the flag out of a success; anything but a boolean says nothing.
  if (result.isError !== undefined && result.isError !== false) {
    return incomplete(id, `emission tool call ${id} has a malformed is_error ${JSON.stringify(result.isError)} (${origin})`);
  }
  return Object.freeze({ kind: "complete" as const, call: called(Object.freeze({ ...toolUse.input })), calledAt });
}

/**
 * The emission-tool-call frames observed in a Claude transcript — the same
 * closed vocabulary the Pi adapter projects, so the capture runtime's ONE
 * fold and selection serve both harnesses (FR-033's shared refusals).
 *
 * ASSISTANT TOOL CALLS ONLY (AD-8): JSON pasted into text is a
 * `FinalPayloadCandidate`, never an emission frame. FAMILY BY REGISTRY, NOT
 * BY SHAPE. Successful execution only (AS-021): a call becomes complete only
 * when its transcript also carries exactly one finalized, successful
 * `tool_result`. One finalized result that failed makes a failed frame, whose
 * arguments are never the payload; a missing, duplicate, or malformed result
 * makes an incomplete frame, so a streamed-but-unexecuted call can
 * never become authoritative output. An incomplete observation is REPRESENTABLE as
 * itself and the runtime's fold refuses it — never reclassified as absence.
 *
 * The walk's own incompleteness is returned BESIDE the call frames, not as
 * one of them: it is evidence about the transcript, and a refusal under
 * extraction-only authority must name the walk instead of counting it as an
 * observed emission call.
 */
export function claudeEmissionScan(transcript: ClaudeTranscript, attributed: ClaudeEmissionAttribution): ClaudeEmissionScan {
  const { walk } = transcript;
  const frames = walk.toolUses.flatMap((toolUse): EmissionCallFrame[] => {
    const family = emissionToolFamily(toolUse.name);
    if (family.kind === "unrelated") return [];
    return [family.kind === "unregistered-emission-name"
      ? incomplete(toolUse.id, `${toolUse.origin} names tool ${JSON.stringify(toolUse.name)}, which selects no frozen registry producer kind`)
      : emissionCallFrame(toolUse, family.producerKind, walk.resultsByCallId, attributed)];
  });
  // An incomplete walk is represented as itself, never reclassified as
  // absence (AD-8; the upheld capture-review critical): an unclassifiable
  // line could carry the emission call and an orphan tool result proves a
  // tool_use was lost, so "zero emission frames" would be a claim the walk
  // cannot prove. The capture runtime refuses it under every authority —
  // never absorbing the loss as silence.
  const complete = walk.unclassifiableLineCount === 0 && walk.orphanResultIds.length === 0;
  const orphanPart = walk.orphanResultIds.length === 0 ? "" :
    `; ${walk.orphanResultIds.length} orphan tool result(s) with call ids ${walk.orphanResultIds.slice(0, 5).join(", ")}${walk.orphanResultIds.length > 5 ? ", …" : ""} whose tool_use block was never observed`;
  return Object.freeze({
    frames: Object.freeze(frames),
    walkIncompleteness: complete ? null
      : `the transcript line walk is incomplete (${walk.unclassifiableLineCount} unclassifiable line(s)` +
        (walk.firstUnclassifiableLineOrigin === null ? "" : `, first at ${walk.firstUnclassifiableLineOrigin}`) +
        `${orphanPart}); an emission call could be hidden there, so the emission observation cannot claim absence (AD-8)`,
  });
}

/** The scan as ONE closed frame list, the walk's incompleteness as a trailing
 *  call-less incomplete frame — the shape an emission-authority fold sees. */
export function claudeEmissionFrames(transcript: ClaudeTranscript, attributed: ClaudeEmissionAttribution): readonly EmissionCallFrame[] {
  const scan = claudeEmissionScan(transcript, attributed);
  return scan.walkIncompleteness === null
    ? scan.frames
    : Object.freeze([...scan.frames, incomplete(null, scan.walkIncompleteness)]);
}
