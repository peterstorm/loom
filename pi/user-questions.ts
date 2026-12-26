/**
 * The questions an Agent puts to the user, and the dialogs that show them. The
 * same for every program an Agent runs in: a Pi child asks through its own tool
 * (`pi/ask-user-question.ts`), `claude` and `agy` through a desk (`pi/question-desk.ts`).
 * It reaches the user only through `QuestionDialogs`.
 */

import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { failure, success, type DomainResult } from "../engine/src/core/orchestration-contract/identity";

const OptionSchema = Type.Object({
  label: Type.String({ minLength: 1, description: "Short option label" }),
  description: Type.String({ description: "What choosing this option means" }),
  preview: Type.Optional(Type.String({ description: "Optional detailed preview" })),
});

const QuestionSchema = Type.Object({
  question: Type.String({ minLength: 1, description: "Complete question to show the user" }),
  header: Type.String({ minLength: 1, maxLength: 32, description: "Short question heading" }),
  options: Type.Array(OptionSchema, { minItems: 1, maxItems: 8 }),
  multiSelect: Type.Boolean({ description: "Whether the user may select multiple options" }),
});

/** What the tool is called with. */
export const UserQuestionsSchema = Type.Object({
  questions: Type.Array(QuestionSchema, { minItems: 1, maxItems: 4 }),
});

type UserQuestions = Static<typeof UserQuestionsSchema>;
type Question = UserQuestions["questions"][number];
type QuestionOption = Question["options"][number];

export const QUESTION_TOOL_DESCRIPTION = "Ask the user up to four questions and continue this same agent turn with their answers.";

/** Pi's own dialogs; undefined is a dialog the user, or an abort, closed without an answer. */
export type QuestionDialogs = Readonly<{
  select: (title: string, options: string[]) => Promise<string | undefined>;
  input: (title: string, placeholder: string) => Promise<string | undefined>;
}>;

export type QuestionAnswer = Readonly<{
  header: string;
  question: string;
  answers: readonly string[];
  cancelled: boolean;
}>;

const OTHER = "Type a different answer…";
const DONE = "Done selecting";

/** `raw` as questions, for a program that does not check them itself. */
export const parseUserQuestions = (raw: unknown): DomainResult<UserQuestions, string> => Check(UserQuestionsSchema, raw)
  ? success(raw)
  : failure("the questions do not fit the tool's schema: one to four of them, each with a question, a header of at most 32 characters, one to eight options with a label and a description, and multiSelect");

/** An answer names its option by the label alone, so two of one question cannot share one. */
function repeatedLabel({ questions }: UserQuestions): string | null {
  for (const { header, options } of questions) {
    const labels = options.map(({ label }) => label);
    const repeated = labels.find((label, index) => labels.indexOf(label) !== index);
    if (repeated !== undefined) return `${header}: option labels must be unique; repeated label ${JSON.stringify(repeated)}`;
  }
  return null;
}

const displayOption = (option: QuestionOption, index: number, selected = false): string => {
  const marker = selected ? "[x] " : "[ ] ";
  const detail = option.preview?.trim() || option.description.trim();
  return `${marker}${index + 1}. ${option.label}${detail.length > 0 ? ` — ${detail}` : ""}`;
};

const titleOf = ({ header, question }: Question): string => `${header}: ${question}`;

const answered = ({ header, question }: Question, answers: readonly string[]): QuestionAnswer =>
  Object.freeze({ header, question, answers: Object.freeze([...answers]), cancelled: false });

const cancelled = ({ header, question }: Question): QuestionAnswer =>
  Object.freeze({ header, question, answers: Object.freeze([]), cancelled: true });

async function askSingle(question: Question, dialogs: QuestionDialogs): Promise<QuestionAnswer> {
  const rendered = question.options.map((option, index) => displayOption(option, index));
  const selected = await dialogs.select(titleOf(question), [...rendered, OTHER]);
  if (selected === OTHER) {
    const custom = await dialogs.input(titleOf(question), "Type your answer");
    return custom === undefined ? cancelled(question) : answered(question, [custom]);
  }
  const option = selected === undefined ? undefined : question.options[rendered.indexOf(selected)];
  return option === undefined ? cancelled(question) : answered(question, [option.label]);
}

async function askMultiple(question: Question, dialogs: QuestionDialogs): Promise<QuestionAnswer> {
  const selected = new Set<number>();
  const chosen = (): readonly string[] => question.options.filter((_option, index) => selected.has(index)).map(({ label }) => label);
  while (true) {
    const options = question.options.map((option, index) => displayOption(option, index, selected.has(index)));
    const choice = await dialogs.select(titleOf(question), [...options, OTHER, DONE]);
    if (choice === undefined) return cancelled(question);
    if (choice === DONE) return answered(question, chosen());
    if (choice === OTHER) {
      const custom = await dialogs.input(titleOf(question), "Type an additional answer");
      return custom === undefined ? cancelled(question) : answered(question, [...chosen(), custom]);
    }
    const index = options.indexOf(choice);
    if (index < 0) return cancelled(question);
    if (!selected.delete(index)) selected.add(index);
  }
}

/** Asks one question after the other, up to one the user cancels; a failure is a call no dialog was opened for. */
export async function askUser(asked: UserQuestions, dialogs: QuestionDialogs): Promise<DomainResult<readonly QuestionAnswer[], string>> {
  const repeated = repeatedLabel(asked);
  if (repeated !== null) return failure(repeated);
  const answers: QuestionAnswer[] = [];
  for (const question of asked.questions) {
    const answer = await (question.multiSelect ? askMultiple : askSingle)(question, dialogs);
    answers.push(answer);
    if (answer.cancelled) break;
  }
  return success(Object.freeze(answers));
}

/** The answers as the Agent reads them. */
export const answerText = (answers: readonly QuestionAnswer[]): string =>
  answers.map(({ header, answers: given, cancelled: wasCancelled }) =>
    `${header}: ${wasCancelled ? "user cancelled" : given.join(", ") || "no options selected"}`).join("\n");
