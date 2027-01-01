/**
 * Engine-issued spawn task text: the pure assembly of the authority markers,
 * packet path, required-Skill marker, issued emission descriptor, per-version
 * reviewer delivery bootstrap, standalone panel view and caller instruction
 * every spawned agent reads first.
 *
 * Every fact the text depends on is gathered and verified by the shell
 * (handlers/helpers/programs/spawn-task.ts) before this function runs: the
 * parsed registration, the published request and Context Packet, the reader and
 * archive presence, the frozen diff and the emission route. This module never
 * reads a file, the environment or a clock, so the render is testable with plain
 * data and cannot refuse — every refusal already happened at the observation.
 */
import { join } from "node:path";
import { match } from "ts-pattern";
import type { AgentRequestAuthority, DomainResult } from "./orchestration-contract";
import {
  canonicalRecord,
  parseContextDigest,
  parseRequestId,
  type ContextDigest,
  type RequestId,
} from "./orchestration-contract/identity";
import { ROOT_START } from "./bun-root-start";
import type { LoomAgentName } from "./model-profiles";
import { SECURITY_VERIFIER_ROLE } from "./security-adjudication";
import { FROZEN_DIFF_PAGE_UNITS, type FrozenDiff } from "./standalone-read-coverage";
import type { DiagnosticFrame } from "./retry-appendix-frame";
import { STANDALONE_SUCCESSOR_ROSTER_RULE } from "./standalone-lineage-contract";
import { CITATION_RULE, citationFormsText, WAVE_PRIOR_OMISSION_RULE } from "./reviewer-protocol";

/** The issued reviewer delivery of one emission-eligible request, by registered schema version. */
export type ReviewerDelivery =
  /** Archived schema-1 contract: the verified archived role and wire-contract paths. */
  | Readonly<{ version: 1; rolePath: string; wirePath: string }>
  /** Current v2 issuance, with the frozen diff when the run carries a read obligation. */
  | Readonly<{ version: 2; readObligation: FrozenDiff | null }>
  /** Explicit standalone successor v3 issuance. */
  | Readonly<{ version: 3 }>
  /** Wave v4 issuance (ADR-0084): the payload carries no packet identity. */
  | Readonly<{ version: 4 }>
  /** Wave v5 issuance (ADR-0128): the keyed roster, with the prior Finding IDs this request issues. */
  | Readonly<{ version: 5; priorFindingIds: readonly string[] }>
  /** v6 issuance (ADR-0182): typed citations, over the review the request belongs to. */
  | Readonly<{ version: 6; review: ReviewDeliveryV6 }>;

/** A Wave review with the prior Finding IDs its request issues, or a standalone one with its read obligation. */
export type ReviewDeliveryV6 =
  | Readonly<{ kind: "wave-review"; priorFindingIds: readonly string[] }>
  | Readonly<{ kind: "standalone-review"; readObligation: FrozenDiff | null }>;

export type SpawnTaskFacts = Readonly<{
  authority: AgentRequestAuthority;
  runDirectory: string;
  packageRoot: string;
  /** The task's class, derived by the observer from the run's durable program
   *  registration (`standalone-review` and nothing else): never a caller's
   *  claim, so one run renders one class for every task it issues. */
  standalone: boolean;
  /** The issued emission descriptor line; empty unless the route is emission. */
  descriptor: string;
  /** The final instruction: tool-primary on the emission route, the caller's verbatim otherwise. */
  instruction: string;
  /** Present exactly for an emission-eligible reviewer request. */
  reviewer: ReviewerDelivery | null;
  /** The verified derived view of a standalone successor Refutation Panel verifier. */
  panelViewPath: string | null;
}>;

/**
 * One marker line naming the Skill the spawned role's policy requires, or the
 * empty string when the role has none. Load-bearing for Pi: its spawn gate
 * (`checkAgentSkillPrompt`) refuses any loom-agent spawn whose task never
 * names a frontmatter-declared Skill, and the generic packet task otherwise
 * never would (code-simplifier → distill, architecture-tech-lead → deepen,
 * spec-check-invoker → spec-check).
 */
export function requiredSkillMarker(requiredSkill: string | null): string {
  return requiredSkill === null ? "" : `LOOM_REQUIRED_SKILL: ${requiredSkill}\n`;
}

/**
 * The wave/standalone reviewer final action: read the issued Context Packet and
 * emit the reviewer result, nothing else. One constant for the engine's
 * publication (request-publication.ts, standalone.ts) and Pi's canonical
 * re-render (pi/review-run-authority.ts), so the re-render cannot
 * drift from the issued task wording again.
 */
export const REVIEWER_RESULT_INSTRUCTION =
  "Read the immutable context packet at LOOM_CONTEXT_PATH and emit only the required reviewer result.";

/** Which task text the canonical re-render dispatches: the
 *  engine's own issued bytes, or a named refusal. */
export type IssuedTaskDispatch =
  | Readonly<{ kind: "issued"; task: string }>
  | Readonly<{ kind: "refused"; reason: string }>;

/**
 * What a dispatch check may prove about the retry appendix the issued request
 * licenses.
 *
 *  - `none`: nothing may follow the render (a first attempt, or a program that
 *    licenses no retry machinery);
 *  - `words`: the appendix's whole bytes, composed from the rejection record the
 *    run directory holds — the check is then byte equality with the issued task;
 *  - `frame-only`: the fixed block only, for the three programs whose rejection is
 *    not a run-directory fact a reader may re-derive (a spec-check rejection is
 *    a decision under the Wave's epoch floor; a security verifier's is a parse of
 *    its parent-supplied brief, an architecture judge's of the panel run's files). The check proves the exact frame around ONE
 *    non-empty line of facts; it cannot prove which facts.
 */
export type LicensedAppendixTail =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "words"; text: string }>
  | Readonly<{ kind: "frame-only"; frame: DiagnosticFrame }>;

/**
 * The task Pi dispatches for an issued request: the engine's
 * own bytes, or a refusal naming the first line that did not hold.
 *
 * The issued task (the durable reservation's) is ground truth; the fresh render
 * proves the admission path resolved the same request facts. The render is the
 * HEAD of the issued task — publication appends the Task/Wave binding, and an
 * attempt-2 retry appends its appendix after that — so the check is prefix plus
 * the ONE tail the request licenses:
 *
 *  - `none`: the head alone;
 *  - `words`: a newline and those exact bytes, so a rewritten tail is refused;
 *  - `frame-only`: a newline, the licensed frame's opening, one non-empty line
 *    of facts, and its closing — so another program's appendix is refused.
 *
 * Substituting the fresh render for a divergent issued task was the defect: it
 * prompted the child with text the engine never reserved, and the mismatch
 * surfaced later as an unattributable capture rather than at dispatch. So is
 * accepting an attempt-2 task by shape alone: "a newline then something"
 * dispatches whatever the tail says.
 */
export function issuedTaskForDispatch(input: Readonly<{
  rendered: string;
  issuedTask: string;
  licensed: LicensedAppendixTail;
}>): IssuedTaskDispatch {
  const { rendered, issuedTask, licensed } = input;
  if (!issuedTask.startsWith(rendered)) {
    return canonicalRecord({ kind: "refused" as const,
      reason: `the issued task does not begin with the fresh render (${firstDivergence(rendered, issuedTask)})` });
  }
  const problem = tailProblem(issuedTask.slice(rendered.length), licensed);
  return problem === null
    ? canonicalRecord({ kind: "issued" as const, task: issuedTask })
    : canonicalRecord({ kind: "refused" as const, reason: problem });
}

/** Why `tail` is not the appendix `licensed` names, or null when it is. */
function tailProblem(tail: string, licensed: LicensedAppendixTail): string | null {
  const { kind } = licensed;
  if (kind === "none") {
    return tail === "" ? null : `the request licenses no retry appendix, but ${JSON.stringify(firstContentLine(tail))} follows the render`;
  }
  if (kind === "words") {
    // Equality, not shape: the appendix is composed from the rejection record
    // this run holds, so any other bytes are words the engine never issued.
    return tail === renderedTail(licensed.text) ? null : `the retry appendix after the render is not the one the request licenses ` +
      `(${firstDivergence(renderedTail(licensed.text), tail)})`;
  }
  return frameOnlyHolds(tail, licensed.frame) ? null : `the retry appendix after the render is not the licensed frame: ` +
    `expected ${JSON.stringify(firstLine(licensed.frame.before))} … ${JSON.stringify(lastLine(licensed.frame.after))} ` +
    `around one non-empty line of facts, got ${JSON.stringify(firstContentLine(tail))}`;
}

/** The appendix as a task's tail spells it: the render separates it by exactly
 *  one newline, so every tail comparison is against this one shape. */
const renderedTail = (appendix: string): string => `\n${appendix}`;

function frameOnlyHolds(tail: string, frame: DiagnosticFrame): boolean {
  const opening = renderedTail(frame.before);
  if (!tail.startsWith(opening) || !tail.endsWith(frame.after)) return false;
  if (tail.length <= opening.length + frame.after.length) return false;
  const facts = tail.slice(opening.length, tail.length - frame.after.length);
  return facts.trim() !== "" && !facts.includes("\n");
}

const firstLine = (text: string): string => text.split("\n")[0];
/** The first line that says anything: every tail begins with the separating
 *  newline (and a line frame's opening blank line), so the refusal must quote
 *  the first CONTENT line or it names the separator instead of the offence. */
const firstContentLine = (text: string): string => text.split("\n").find((line) => line.trim() !== "") ?? "";
const lastLine = (text: string): string => text.slice(text.lastIndexOf("\n") + 1);

/** The first line where two texts disagree, as `line N: fresh … / issued …`,
 *  so a dispatch refusal names the divergence instead of two opaque digests. */
function firstDivergence(rendered: string, issuedTask: string): string {
  const fresh = rendered.split("\n");
  const issued = issuedTask.split("\n");
  const index = fresh.findIndex((line, at) => line !== issued[at]);
  const at = index < 0 ? Math.min(fresh.length, issued.length) : index;
  return `line ${at + 1}: fresh ${JSON.stringify(fresh[at] ?? "<end>")} / issued ${JSON.stringify(issued[at] ?? "<end>")}`;
}

/**
 * The authority markers that bind a spawned task to its issued request
 * (ADR-0017): the request id, its Context Packet digest, and the packet's path
 * in the run directory. They are written by `renderSpawnTaskText` and read back
 * by `parseIssuedTaskIdentity` and `parseIssuedContextPath`, all in this
 * module, so the grammar has one writer and one reader.
 */
const REQUEST_ID_MARKER = "LOOM_REQUEST_ID";
const CONTEXT_DIGEST_MARKER = "LOOM_CONTEXT_DIGEST";
const CONTEXT_PATH_MARKER = "LOOM_CONTEXT_PATH";
/** Names the derived view a standalone successor panel reads in place of the packet; every other task has none. */
const PANEL_VIEW_MARKER = "LOOM_CONTEXT_VIEW_PATH";
type AuthorityMarker = typeof REQUEST_ID_MARKER | typeof CONTEXT_DIGEST_MARKER | typeof CONTEXT_PATH_MARKER | typeof PANEL_VIEW_MARKER;

/** The one marker-line grammar: `MARKER: value` on its own line. */
const authorityMarkerLine = (marker: AuthorityMarker, value: string): string => `${marker}: ${value}\n`;

/** One POSIX-shell single-quoted word. */
const shellQuote = (text: string): string => "'" + text.replaceAll("'", "'\\''") + "'";

/** Where a run directory keeps the Context Packet of `digest`, relative to it. */
const contextPacketLeaf = (digest: string): string => join("contexts", `${digest}.json`);

const contextPath = (facts: SpawnTaskFacts): string =>
  join(facts.runDirectory, contextPacketLeaf(facts.authority.contextDigest));

/** The Context Packet reader every reviewer delivery runs; the shell verifies it exists. */
export const contextPacketReaderPath = (packageRoot: string): string =>
  join(packageRoot, "scripts", "read-context-packet.ts");

/** The archived schema-1 reviewer instructions a v1 delivery names; the shell verifies they exist. */
export const archivedReviewerInstructionPaths = (packageRoot: string, role: string): Readonly<{ rolePath: string; wirePath: string }> =>
  Object.freeze({
    rolePath: join(packageRoot, "references", "reviewer-protocol-v1", "agents", `${role}.md`),
    wirePath: join(packageRoot, "references", "reviewer-protocol-v1", "agents", "_shared", "wire-contract.md"),
  });

/** Roles that read their small authority sections whole: spec-check and the security verifier (ADR-0067).
 *  Typed by the Agent Catalog's role names, and the verifier read from its one
 *  owner (`SECURITY_VERIFIER_ROLE`): a renamed role is a compile error here,
 *  never a role that silently stops receiving its section command. */
const SECTION_READERS: ReadonlySet<LoomAgentName> = new Set<LoomAgentName>(["spec-check-invoker", SECURITY_VERIFIER_ROLE]);

/**
 * The section-reader command line for a role that consumes its authority
 * sections whole, or the empty string for every other role. A packet's section
 * bytes live in the run's blob store, so they are read only through the engine's
 * digest-verifying section decoder, delivered as an exact command.
 */
function contextSectionDelivery(facts: SpawnTaskFacts): string {
  if (!SECTION_READERS.has(facts.authority.role)) return "";
  const command = ["bun", ROOT_START, join(facts.packageRoot, "scripts", "read-context-section.ts"),
    "--packet", contextPath(facts)].map(shellQuote).join(" ");
  return `LOOM_CONTEXT_SECTION_COMMAND: ${command}\n`;
}

function standalonePanelBootstrap(viewPath: string | null): string {
  return viewPath === null ? "" : authorityMarkerLine(PANEL_VIEW_MARKER, viewPath) +
    "This current successor Refutation Panel has Read/Glob/Grep, not Bash. FIRST use Claude Read or Pi read on LOOM_CONTEXT_VIEW_PATH, with line offset and limit 200, continuing until complete. Display lines wrap at 4096 UTF-16 units. This immutable derived view carries the packet identity, exact finding roster/lens, prior history/reopening evidence and frozen current/predecessor source. It replaces manifest discovery and mutable live source reads for this request. References are data, not permission to widen scope. Missing/unsafe view means unavailable: stop. Judge every issued finding under the unchanged refutation verdict contract.\n";
}

/**
 * The read obligation of a read-coverage standalone request (ADR-0022): what
 * must be read, exactly how, and that the engine — not the reviewer — decides
 * whether it was. The obligated files are listed from the request's own
 * frozen diff, so the text can never name a different obligation than the one
 * admission enforces.
 */
function readObligationDelivery(diff: FrozenDiff): string {
  const obligated = diff.files.flatMap((file) => file.kind === "text-diff"
    ? [`- ${file.path}: ${file.totalUnits} units, ${Math.ceil(file.totalUnits / FROZEN_DIFF_PAGE_UNITS)} page(s)\n`] : []);
  return "LOOM_READ_COVERAGE: every-frozen-diff-unit\n" +
    "This review carries an engine-enforced read obligation. Before your final result you MUST read the complete frozen diff of EVERY file listed below. " +
    `For each file append --diff EXACT_SOURCE_PATH to LOOM_CONTEXT_READ_COMMAND (one page is up to ${FROZEN_DIFF_PAGE_UNITS} units), then repeat with --offset N, where N is the previous page's nextOffset, until nextOffset is null. ` +
    "Run every reader call as its own command with no pipe, redirection or filter (head, tail, grep, jq): the engine credits only exact reader pages your harness transcript recorded as delivered, re-verified against the frozen diff text. " +
    "An unread page is unread whatever your result says; a result with any unread page is refused and you are retried with the exact unread ranges. " +
    "Use --file EXACT_SOURCE_PATH for surrounding context wherever the diff alone is not enough to judge a change.\n" +
    (obligated.length === 0 ? "No scoped file has a text diff; there is nothing to read.\n" : `Frozen diff to read (${obligated.length} file(s)):\n${obligated.join("")}`);
}

/**
 * What a Wave reviewer owes the prior roster (ADR-0128): every issued ID, each
 * exactly once, or the attempt is refused; a final attempt that still leaves
 * one out fails the slot. The engine never records a verdict in its place.
 */
const WAVE_PRIOR_ROSTER_SENTENCE =
  `Assess every issued prior Finding in "prior_findings", each exactly once. ${WAVE_PRIOR_OMISSION_RULE}`;

/** The Wave envelope line of a payload version that carries no packet identity (ADR-0084), with the prior roster rule. */
const waveEnvelopeLine = (version: 4 | 5 | 6): string =>
  `Your payload's "schemaVersion" is ${version} and its "kind" is "wave-review": follow your wire contract's "Wave review v${version}" section. ` +
  "Do not copy \"packetId\" or \"generation\"; the engine binds both from this request, and a payload that carries them is refused. " +
  `${WAVE_PRIOR_ROSTER_SENTENCE}\n`;

/**
 * The payload a Wave v4 reviewer must emit (ADR-0084): the engine binds the
 * Review Packet ID and Review Generation from the issued request, so the
 * reviewer copies neither, and the v2 Wave envelope is refused.
 */
export const WAVE_V4_PAYLOAD_LINE = waveEnvelopeLine(4);

/** What each issued key of a keyed Wave skeleton holds until the reviewer replaces it, by payload version. */
const SKELETON_PLACEHOLDERS = Object.freeze({
  5: { verdict: "resolved_by_remediation | still_present", reason: "<why, from the current source>" },
  6: "<your verdict>",
});
type KeyedWaveVersion = keyof typeof SKELETON_PLACEHOLDERS;

/**
 * The payload skeleton a keyed Wave reviewer fills (v5, ADR-0128; v6,
 * ADR-0182): every issued prior Finding ID is already a key of
 * `prior_findings`, so the obligation is on the page rather than recalled from
 * the packet. Each placeholder must be replaced; the request's schema requires
 * every key and refuses a placeholder left in place.
 */
export function wavePriorFindingsSkeleton(version: KeyedWaveVersion, priorFindingIds: readonly string[]): string {
  return JSON.stringify({
    schemaVersion: version,
    kind: "wave-review",
    prior_findings: Object.fromEntries(priorFindingIds.map((id) => [id, SKELETON_PLACEHOLDERS[version]])),
    findings: [],
  }, null, 2);
}

/** A keyed Wave request's envelope line and skeleton; `replacement` says what each placeholder becomes. */
const keyedWavePayloadLines = (version: KeyedWaveVersion, priorFindingIds: readonly string[], replacement: string): string =>
  waveEnvelopeLine(version) +
  (priorFindingIds.length === 0
    ? "This request issues no prior Finding: \"prior_findings\" is {}.\n"
    : `This request issues ${priorFindingIds.length} prior Finding(s). Start from this skeleton, keep every key, and replace each placeholder with ${replacement}:\n` +
      `${wavePriorFindingsSkeleton(version, priorFindingIds)}\n`);

/**
 * The payload a Wave v5 reviewer must emit (ADR-0128): the v4 envelope with the
 * prior roster keyed by the issued IDs, and the skeleton that names them all.
 */
export const waveV5PayloadLines = (priorFindingIds: readonly string[]): string =>
  keyedWavePayloadLines(5, priorFindingIds, "your verdict and reason");

/** The two forms a v6 verdict takes, each with the citations it requires (ADR-0182). */
const WAVE_V6_VERDICT_LINES =
  `- fixed: {"verdict": "resolved_by_remediation", "reason": "<why, from the current source>", "fixedAt": [...]}, where "fixedAt" is ${citationFormsText("fixedAt")}. ` +
  "When the fix deleted code or a file, cite that form instead of a line.\n" +
  `- not fixed: {"verdict": "still_present", "reason": "<why, from the current source>", "counterEvidence": [...]}, where "counterEvidence" is ${citationFormsText("counterEvidence")}.\n`;

/** What a v6 reviewer owes every place it names: the engine's rule, and where each form is described. */
const CITATION_LINE = `${CITATION_RULE} A finding's two "reference" fields are citations too: follow your wire contract's "Citations" section.\n`;

/** The payload a Wave v6 reviewer must emit (ADR-0182): the keyed envelope, whose verdicts carry citations. */
export const waveV6PayloadLines = (priorFindingIds: readonly string[]): string =>
  keyedWavePayloadLines(6, priorFindingIds, "one of the two verdict forms below") +
  (priorFindingIds.length === 0 ? "" : WAVE_V6_VERDICT_LINES) + CITATION_LINE;

/** The payload a standalone v6 reviewer must emit (ADR-0182). */
export const STANDALONE_V6_PAYLOAD_LINES =
  `Your payload's "schemaVersion" is 6 and its "kind" is "standalone-review".\n${CITATION_LINE}`;

/**
 * The payload kind a current v2 reviewer must emit. The issued schema admits
 * both arms, so without this a Wave reviewer can copy the standalone example
 * from its shared wire contract and be refused: four Wave reviewers did in the
 * G1 live pilot.
 */
export function reviewerPayloadKindLine(standalone: boolean): string {
  return standalone
    ? "Your payload's \"kind\" is \"standalone-review\".\n"
    : "Your payload's \"kind\" is \"wave-review\": copy \"packetId\" and \"generation\" from the Review Packet. " +
      `${WAVE_PRIOR_ROSTER_SENTENCE} A "standalone-review" payload is refused for this request.\n`;
}

const readObligationLines = (obligation: FrozenDiff | null): string => obligation === null ? "" : readObligationDelivery(obligation);

/**
 * The exact per-version reviewer delivery bootstrap. The command names its
 * packet by path alone: the file name is the digest, which covers the request,
 * role and Skill (ADR-0187). A reviewer types it anew for every page, so what
 * the digest already proves is not spelled out beside it. The path comes last:
 * a word or flag the reader does not know, found after a whole path, is taken for
 * something the reviewer appended.
 */
function reviewerDeliveryBootstrap(facts: SpawnTaskFacts, delivery: ReviewerDelivery): string {
  const purpose: readonly string[] = delivery.version === 3 ? ["--purpose", "standalone-successor"] : [];
  const command = ["bun", ROOT_START, contextPacketReaderPath(facts.packageRoot), ...purpose,
    "--packet", contextPath(facts)].map(shellQuote).join(" ");
  const reader = `LOOM_CONTEXT_READ_COMMAND: ${command}\n` +
    "Run that exact command using Claude Bash or Pi bash FIRST, then append --section LABEL or --file EXACT_SOURCE_PATH and --offset N --limit 4096 to page through the indexed context. Do not dump raw packet byte arrays. Copy the command character by character each time. A failed command says what was wrong: copy it again, or correct what you appended, and go on. Only when it says that the packet itself cannot be read, or an exact copy still fails, is the context unavailable: stop, never infer a protocol from payload. This read-only projection checks supplied identity/integrity; independent publication was proved by engine delivery, not by the helper.\n";
  return reader + match(delivery)
    .with({ version: 3 }, () =>
      "This is an explicitly issued standalone successor v3 request. Read standalone-lineage and standalone-frozen-source, then the frozen reviewer-payload-schema and reviewer-impact-rubric. Cover every inherited origin exactly once in issued order, retaining original identity and history. Reopening needs the exact prior decision reference and complete new evidence; unavailable context means not-assessable, never repaired. New assertions belong in findings as draft/relation, not reminted prior Findings.\n" +
      `Your payload's "schemaVersion" is 3 and its "kind" is "standalone-successor-review": follow your wire contract's "Successor review" section, never its standalone-review example, which this request refuses. ${STANDALONE_SUCCESSOR_ROSTER_RULE}\n` +
      "Browse predecessor-frozen-source with --section. Browse an exact predecessor-context:ROLE[:restart-N][:attempt-2] using --archive LABEL --archive-purpose v1-v2 (or standalone-successor for a v3 predecessor), then --section or --file and bounded offsets. These are retained data, not new issuance authority. Native capture records your one exact final payload; registered resume owns admission, retry and panel work.\n")
    .with({ version: 6 }, ({ review }) =>
      "Read the issued Context Packet FIRST; its frozen schema and rubric govern your final output.\n" +
      (review.kind === "wave-review" ? waveV6PayloadLines(review.priorFindingIds)
        : STANDALONE_V6_PAYLOAD_LINES + readObligationLines(review.readObligation)))
    .with({ version: 5 }, ({ priorFindingIds }) =>
      "Read the issued Context Packet FIRST; its frozen schema and rubric govern your final output.\n" + waveV5PayloadLines(priorFindingIds))
    .with({ version: 4 }, () =>
      "Read the issued Context Packet FIRST; its frozen schema and rubric govern your final output.\n" + WAVE_V4_PAYLOAD_LINE)
    .with({ version: 2 }, ({ readObligation }) =>
      "Read the issued Context Packet FIRST; its frozen schema and rubric govern your final output.\n" +
      reviewerPayloadKindLine(facts.standalone) + readObligationLines(readObligation))
    .with({ version: 1 }, ({ rolePath, wirePath }) =>
      `Read the issued Context Packet FIRST. This is an issued schema-1 reviewer request.\n` +
      `Load the archived role instructions at ${JSON.stringify(rolePath)} and shared wire contract at ${JSON.stringify(wirePath)}.\n` +
      "Those archived instructions govern this request; current v2 wire, severity and rubric guidance is inapplicable. Missing archive reads must fail visibly, never fall back to v2.\n")
    .exhaustive();
}

/**
 * Every engine-issued spawn task shares one shape: an optional
 * `LOOM_REVIEW_CONTEXT: standalone` marker, the authority markers that bind a
 * harness batch item to its issued request, the packet path (the exact
 * absolute `contexts/<digest>.json` artifact, so a child never infers
 * run-directory layout out of band), the required-Skill marker, the spec-check
 * section command, the issued emission descriptor (empty unless the route is
 * emission, so extraction-only requests advertise no tool — FR-001), the
 * reviewer delivery bootstrap, the standalone panel view, then the
 * instruction. The authority alone determines every marker line.
 */
export function renderSpawnTaskText(facts: SpawnTaskFacts): string {
  const { authority } = facts;
  return (facts.standalone ? "LOOM_REVIEW_CONTEXT: standalone\n" : "") +
    authorityMarkerLine(REQUEST_ID_MARKER, authority.requestId) +
    authorityMarkerLine(CONTEXT_DIGEST_MARKER, authority.contextDigest) +
    authorityMarkerLine(CONTEXT_PATH_MARKER, contextPath(facts)) +
    requiredSkillMarker(authority.requiredSkill) +
    contextSectionDelivery(facts) +
    facts.descriptor +
    (facts.reviewer === null ? "" : reviewerDeliveryBootstrap(facts, facts.reviewer)) +
    standalonePanelBootstrap(facts.panelViewPath) +
    facts.instruction;
}

/** The issued request a task's authority markers name: the one spelling of the
 *  pair, which the `bound` arm below carries. */
export type TaskIdentity = Readonly<{ requestId: RequestId; contextDigest: ContextDigest }>;

/**
 * What a task's authority markers claim. `unbound`: neither marker appears,
 * so the task claims no engine authority. `malformed`: a marker appears but
 * the pair is incomplete, contradictory or not canonical, which fails closed
 * wherever it is read. `bound`: exactly one canonical identity. The identity
 * only LOCATES issued authority; it is never authority on its own.
 */
export type IssuedTaskIdentity =
  | Readonly<{ kind: "unbound" }>
  | Readonly<{ kind: "malformed"; reason: string }>
  | (Readonly<{ kind: "bound" }> & TaskIdentity);

/**
 * One marker as the lines of a task carry it. Every line that starts with
 * `MARKER:` is a claim. A claim must have the exact `MARKER: value` shape with
 * a whitespace-free value, or the marker is contradictory. Identical repeats
 * name one identity and stay bound (a harmless re-render or echo); two
 * different values are contradictory, and the reader never picks the first.
 */
type TaskMarker =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "bound"; value: string }>
  | Readonly<{ kind: "contradictory" }>;

function taskMarker(lines: readonly string[], marker: AuthorityMarker): TaskMarker {
  const claimPrefix = `${marker}:`;
  const valuePrefix = `${marker}: `;
  const claims = lines.filter((line) => line.startsWith(claimPrefix));
  const values = claims
    .map((line) => line.startsWith(valuePrefix) ? line.slice(valuePrefix.length) : "")
    .filter((value) => value.length > 0 && !/\s/.test(value));
  if (values.length < claims.length) return canonicalRecord({ kind: "contradictory" as const });
  const distinct = new Set(values);
  if (distinct.size === 0) return canonicalRecord({ kind: "absent" as const });
  return distinct.size === 1
    ? canonicalRecord({ kind: "bound" as const, value: values[0] })
    : canonicalRecord({ kind: "contradictory" as const });
}

const markerReason = (state: TaskMarker): string =>
  state.kind === "bound" ? `names ${state.value}`
  : state.kind === "absent" ? "is absent"
  : "is contradictory";

/**
 * Parse the issued request identity a spawned task's authority markers name:
 * the one reader of what `renderSpawnTaskText` writes, total over any text.
 * Both markers or neither; each value through its branded parser.
 */
export function parseIssuedTaskIdentity(taskText: string): IssuedTaskIdentity {
  const lines = taskText.split("\n");
  const requestMarker = taskMarker(lines, REQUEST_ID_MARKER);
  const digestMarker = taskMarker(lines, CONTEXT_DIGEST_MARKER);
  if (requestMarker.kind === "absent" && digestMarker.kind === "absent") {
    return canonicalRecord({ kind: "unbound" as const });
  }
  if (requestMarker.kind !== "bound" || digestMarker.kind !== "bound") {
    return malformedIdentity(`task issuance identity is incomplete or contradictory: ${REQUEST_ID_MARKER} marker ${markerReason(requestMarker)}; ` +
      `${CONTEXT_DIGEST_MARKER} marker ${markerReason(digestMarker)}`);
  }
  const requestId = parseRequestId(requestMarker.value);
  if (!requestId.ok) return malformedIdentity(notCanonical(REQUEST_ID_MARKER, requestId.error.message));
  const contextDigest = parseContextDigest(digestMarker.value);
  if (!contextDigest.ok) return malformedIdentity(notCanonical(CONTEXT_DIGEST_MARKER, contextDigest.error.message));
  return canonicalRecord({ kind: "bound" as const, requestId: requestId.value, contextDigest: contextDigest.value });
}

const malformedIdentity = (reason: string): IssuedTaskIdentity => canonicalRecord({ kind: "malformed" as const, reason });

/**
 * The Context Packet path a task names for its bound `identity`: exactly one
 * `LOOM_CONTEXT_PATH` value, and one that ends in the `contexts/<digest>.json`
 * leaf `renderSpawnTaskText` writes for that identity's digest. An absent or
 * contradictory marker, or a path to any other packet, is refused. The path
 * only locates the run directory; the caller still anchors it before reading.
 */
export function parseIssuedContextPath(taskText: string, identity: TaskIdentity): DomainResult<string, string> {
  const marker = taskMarker(taskText.split("\n"), CONTEXT_PATH_MARKER);
  if (marker.kind !== "bound") return { ok: false, error: `task ${CONTEXT_PATH_MARKER} marker ${markerReason(marker)}` };
  const leaf = contextPacketLeaf(identity.contextDigest);
  return marker.value.endsWith(`/${leaf}`)
    ? { ok: true, value: marker.value }
    : { ok: false, error: `task ${CONTEXT_PATH_MARKER} marker names ${marker.value}, not the ${leaf} its ${CONTEXT_DIGEST_MARKER} binds` };
}

/**
 * The path of the derived view an issued successor panel reads, or null for a
 * task that names none. Like {@link parseIssuedContextPath}, it must be a file of
 * the packet the task's digest binds.
 */
export function parseIssuedPanelViewPath(taskText: string, identity: TaskIdentity): DomainResult<string | null, string> {
  const marker = taskMarker(taskText.split("\n"), PANEL_VIEW_MARKER);
  if (marker.kind === "absent") return { ok: true, value: null };
  if (marker.kind === "contradictory") return { ok: false, error: `task ${PANEL_VIEW_MARKER} marker ${markerReason(marker)}` };
  return marker.value.endsWith(`/${identity.contextDigest}.md`)
    ? { ok: true, value: marker.value }
    : { ok: false, error: `task ${PANEL_VIEW_MARKER} marker names ${marker.value}, not the view of the packet its ${CONTEXT_DIGEST_MARKER} binds` };
}

const notCanonical = (marker: AuthorityMarker, message: string): string => `task ${marker} marker is not canonical: ${message}`;
