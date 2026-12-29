/**
 * Where each catalog role is told the format of the answer the engine parses
 * (ADR-0214).
 *
 * An agent's definition comes from the installed plugin, which is not always
 * the revision of the engine that reads its answer, so the definition is never
 * the only place a format is stated. `ANSWER_FORMATS` is a record over the
 * Agent Catalog: a new role does not compile until it says which of these
 * holds.
 *
 * - `issued`: an engine-issued request states the format in its instruction,
 *   on both attempts; `issuedRequestInstruction` reads it here.
 * - `spawned`: the parent writes the prompt, and the spawn boundary appends
 *   the format (`withAnswerFormat`).
 * - `carried`: the text the role already receives from the engine states it, so
 *   nothing here repeats it.
 * - `document`: the role writes a document that the phase's own gate judges;
 *   its final message is not parsed.
 * - `unparsed`: the engine reads nothing the role answers.
 *
 * Every format is built from the constant or schema its parser runs. The
 * decompose parser reads its values field by field and runs no schema, so that
 * format holds the key names only; the retry names every value it refuses.
 *
 * Pure module: no I/O, no clock, no randomness.
 */
import { answerShape } from "./answer-shape";
import { DECOMPOSE_FIELDS, DECOMPOSE_TASK_FIELDS } from "./decompose-payload";
import { parseAgentName, type LoomAgentName } from "./model-profiles";
import { INTERVIEW_DIGEST_FORMAT, judgeVerdictV1Schema } from "./panel-contract";
import { refutationVerdictV1Schema } from "./review-panel";
import { CRITIC_ANSWER_RULES, CRITIC_RESULT_SHAPE, HUNTER_RESULT_SHAPE, HUNTER_UNIT_RULES } from "./security-coverage";
import { VERIFICATION_RESULT_SHAPE } from "./security-verification";
import { SPEC_CHECK_FOOTER_FORMAT } from "./spec-check-footer";
import { SPEC_TRACE_VERSION } from "./spec-trace";

export type AnswerFormat =
  | Readonly<{ kind: "issued"; format: string }>
  | Readonly<{ kind: "spawned"; format: string }>
  | Readonly<{ kind: "carried"; by: "context-packet" | "implementation-brief" }>
  | Readonly<{ kind: "document" }>
  | Readonly<{ kind: "unparsed" }>;

/**
 * One JSON object, and the rules its shape cannot say. A role whose request may
 * name an emission tool gives its "answer": the object is then the tool's
 * arguments, and a demand for the final message would contradict the request.
 */
const jsonAnswer = (given: "answer" | "final message", shape: string, rule: string): string =>
  `Your ${given} is exactly one JSON object of this shape ("key"? may be left out, no other key is accepted) and nothing else:\n${shape}\n${rule}`;

const REFUTATION_ANSWER_FORMAT = jsonAnswer(
  "answer",
  answerShape(refutationVerdictV1Schema),
  "Copy criterion from your brief, and judge every finding id you were given exactly once.",
);

const JUDGE_ANSWER_FORMAT = jsonAnswer(
  "answer",
  answerShape(judgeVerdictV1Schema),
  "Copy criterion from your brief, and rank every candidate it names exactly once, highest score first.",
);

const SECURITY_VERIFIER_ANSWER_FORMAT = jsonAnswer(
  "final message",
  VERIFICATION_RESULT_SHAPE,
  "Give one verdict per fingerprint in the brief; missingFact is null when no fact is missing.",
);

const DECOMPOSE_ANSWER_FORMAT = [
  "Your final message is exactly one JSON object on one line and nothing else, with exactly these keys: " +
    `${DECOMPOSE_FIELDS.map((field) => (field === "spec_trace_version" ? `${field} (${SPEC_TRACE_VERSION})` : field)).join(", ")}.`,
  `tasks is a non-empty array, and every Task has exactly these keys: ${DECOMPOSE_TASK_FIELDS.join(", ")}.`,
  "Leave none out: an empty list or string is the answer \"none\".",
].join("\n");

const HUNTER_ANSWER_FORMAT = jsonAnswer(
  "final message",
  HUNTER_RESULT_SHAPE,
  `${HUNTER_UNIT_RULES}\nA trace runs entrypoint, propagation, sink; a source check has a null artifact, a local check names its receipt.`,
);

const CRITIC_ANSWER_FORMAT = jsonAnswer(
  "final message",
  CRITIC_RESULT_SHAPE,
  `${CRITIC_ANSWER_RULES}\nA block is <lens>#<class>, and attack_class is a class a lens defines. Write every list, [] when it holds nothing.`,
);

const REVIEWER = Object.freeze({ kind: "carried", by: "context-packet" } as const);
const IMPLEMENTER = Object.freeze({ kind: "carried", by: "implementation-brief" } as const);
const DOCUMENT = Object.freeze({ kind: "document" } as const);
const UNPARSED = Object.freeze({ kind: "unparsed" } as const);
const issued = (format: string): AnswerFormat => Object.freeze({ kind: "issued", format });
const spawned = (format: string): AnswerFormat => Object.freeze({ kind: "spawned", format });

export const ANSWER_FORMATS: Readonly<Record<LoomAgentName, AnswerFormat>> = Object.freeze({
  "adr-writer-agent": IMPLEMENTER,
  "arch-designer-agent": DOCUMENT,
  "arch-interviewer-agent": spawned(INTERVIEW_DIGEST_FORMAT),
  "architecture-agent": DOCUMENT,
  "architecture-tech-lead": REVIEWER,
  "arch-judge-agent": issued(JUDGE_ANSWER_FORMAT),
  "brainstorm-agent": DOCUMENT,
  "clarify-agent": DOCUMENT,
  "code-implementer-agent": IMPLEMENTER,
  "code-reviewer": REVIEWER,
  "code-simplifier": REVIEWER,
  "comment-analyzer": REVIEWER,
  "decompose-agent": spawned(DECOMPOSE_ANSWER_FORMAT),
  "deepen-agent": UNPARSED,
  "distill-agent": IMPLEMENTER,
  "frontend-agent": IMPLEMENTER,
  "grill-agent": UNPARSED,
  "java-test-agent": IMPLEMENTER,
  "plan-alignment-agent": DOCUMENT,
  "pr-test-analyzer": REVIEWER,
  "review-verifier-agent": issued(REFUTATION_ANSWER_FORMAT),
  "security-hunter-agent": spawned(HUNTER_ANSWER_FORMAT),
  "security-verifier-agent": issued(SECURITY_VERIFIER_ANSWER_FORMAT),
  "security-critic-agent": spawned(CRITIC_ANSWER_FORMAT),
  "security-agent": IMPLEMENTER,
  "silent-failure-hunter": REVIEWER,
  "skill-content-reviewer": UNPARSED,
  "spec-check-invoker": issued(SPEC_CHECK_FOOTER_FORMAT),
  "specify-agent": DOCUMENT,
  "ts-test-agent": IMPLEMENTER,
  "type-design-analyzer": REVIEWER,
});

/**
 * The prompt a parent wrote for `agent`, with the role's answer format after
 * it. A prompt that already carries the format, and one for any other role, is
 * returned as it is, so a repeated expansion adds nothing.
 */
export function withAnswerFormat(agent: unknown, prompt: string): string {
  const named = parseAgentName(agent);
  if (!named.ok) return prompt;
  const answer = ANSWER_FORMATS[named.value];
  return answer.kind !== "spawned" || prompt.includes(answer.format) ? prompt : `${prompt}\n\n${answer.format}`;
}
