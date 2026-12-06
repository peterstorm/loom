/**
 * The decompose payload: the agent-authored JSON a decomposition answers with,
 * parsed in the two steps its callers need.
 *
 * `parseDecomposeEnvelope` admits the raw JSON value as a record with only the
 * decompose-contract fields and at least one Task. `parseDecomposeInput` then
 * reads each Task against the exact Task field set (`DECOMPOSE_TASK_FIELDS`)
 * and returns every defect of every Task, so a refusal can name them all to
 * the decompose agent's retry.
 *
 * A Task is admitted only when it answers every field (ADR-0129, loom#328):
 *
 * - **Nothing is defaulted.** An omitted `depends_on`, `plan_context`,
 *   `judged_paths`, `plan_obligations` or `pinning_waivers` is refused; an
 *   explicit `[]` (or `""`) is the answer "none".
 * - **Nothing is dropped.** A key outside the field set is refused by name, so
 *   a misspelled dependency list is never read as an omitted one, and a
 *   payload that pre-stamps execution state (`status`, `test_result`) is
 *   refused rather than stripped.
 * - **A waiver agrees with the declared paths' classes.** `documentation-only`
 *   admits only documentation files, and `generated-artifact` only the paths
 *   of the Task that answers the plan's pipeline codegen; anything else is a
 *   source or test file the waiver would let settle untested.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { KNOWN_AGENTS } from "./agent-catalog-projections";
import { isProtectedVerificationPath } from "./completion-suite";
import { authoredDistillTaskRefusal, taskRolePolicy } from "./distill-task";
import { parseJudgedPaths } from "./judged-paths";
import { answerRoleErrors, parsePlanObligationRefs, type PlanObligationRef } from "./plan-obligations";
import { parsePinningWaivers, type PinningWaiver } from "./pinning-tests";
import { isRecord } from "./plain-record";
import { DOC_SUFFIXES, reviewedFileClass } from "./review-change";
import { parseReviewPath } from "./review-path";
import type { AuthoredTask } from "./task-graph-population";
import { parseTaskId } from "./task-id";
import {
  parseTaskVerificationPolicy,
  serializeVerificationPolicy,
  type VerificationPolicy,
} from "./verification-policy";

export type DecomposeParse<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; errors: readonly string[] }>;

const parsed = <T>(value: T): DecomposeParse<T> => ({ ok: true, value });
const refused = (...errors: readonly string[]): DecomposeParse<never> => ({ ok: false, errors: Object.freeze([...errors]) });

/** The fields the decompose contract admits at the top level. */
export const DECOMPOSE_FIELDS: readonly string[] = Object.freeze([
  "spec_trace_version",
  "plan_title",
  "plan_file",
  "spec_file",
  "tasks",
]);

/** The exact field set of a decompose Task: every one is required, and no other key is admitted. */
export const DECOMPOSE_TASK_FIELDS = Object.freeze([
  "id",
  "description",
  "agent",
  "wave",
  "depends_on",
  "spec_anchors",
  "spec_contributions",
  "verification_policy",
  "plan_context",
  "file_list",
  "judged_paths",
  "plan_obligations",
  "pinning_waivers",
] as const);

/** A decompose payload whose top-level shape is admitted; its field values are still unread. */
export type DecomposeEnvelope = Readonly<Record<string, unknown>> & Readonly<{ tasks: readonly [unknown, ...unknown[]] }>;

/**
 * One admitted decompose Task: the authored Task population installs, with
 * every field answered, plus the decompose-time answers population checks but
 * does not persist (judged paths, plan obligations, pinning waivers).
 */
export type DecomposeTask = AuthoredTask & Readonly<{
  depends_on: readonly string[];
  spec_anchors: readonly string[];
  spec_contributions: readonly string[];
  plan_context: string;
  judged_paths: readonly string[];
  plan_obligations: readonly PlanObligationRef[];
  pinning_waivers: readonly PinningWaiver[];
}>;

/** The typed decompose input: what TaskGraph Population reads of an admitted payload. */
export type DecomposeInput = Readonly<{
  plan_title: string;
  plan_file?: string;
  spec_file?: string;
  tasks: readonly [DecomposeTask, ...DecomposeTask[]];
}>;

/** What classifying a declared path needs: the test-file suffixes in force. */
export type DecomposeParseContext = Readonly<{ testFileSuffixes: readonly string[] }>;

const hasTasks = (record: Readonly<Record<string, unknown>>): record is DecomposeEnvelope =>
  Array.isArray(record.tasks) && record.tasks.length > 0;

/** Admit a JSON value as a decompose payload: an object, contract fields only, at least one Task. */
export function parseDecomposeEnvelope(raw: unknown): DecomposeParse<DecomposeEnvelope> {
  if (!isRecord(raw)) return refused("Decompose JSON must be an object");
  const surplusFields = Object.keys(raw).filter((field) => !DECOMPOSE_FIELDS.includes(field)).sort();
  if (surplusFields.length > 0) {
    return refused(`Decompose JSON contains unsupported field(s): ${surplusFields.join(", ")}`);
  }
  return hasTasks(raw) ? parsed(raw) : refused("No tasks in decompose JSON");
}

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value as unknown) && (value as readonly unknown[]).every((entry) => typeof entry === "string");

/** An optional top-level string field: absent, or the string it is. */
function optionalString(record: Readonly<Record<string, unknown>>, field: string): DecomposeParse<string | undefined> {
  const value = record[field];
  return value === undefined || typeof value === "string"
    ? parsed(value)
    : refused(`Decompose JSON: '${field}' must be a string when present`);
}

/** The hint each omitted field's refusal carries: the explicit answer for "none". */
const OMISSION_HINTS: Readonly<Record<string, string>> = {
  depends_on: " (use [] when the Task depends on none)",
  plan_context: " (use \"\" when the plan has nothing for this Task)",
  file_list: " (use [] for an explicit no-artifact task)",
};

/** A field's value, or the refusal of its omission. */
function present(raw: Readonly<Record<string, unknown>>, field: string, label: string): DecomposeParse<unknown> {
  return raw[field] === undefined ? refused(`${label}: missing required '${field}'${OMISSION_HINTS[field] ?? ""}`) : parsed(raw[field]);
}

/** A required string: present, and a string meeting `admits`. */
function requiredString(
  raw: Readonly<Record<string, unknown>>,
  field: string,
  label: string,
  admits: (value: string) => boolean,
  wrong: string,
): DecomposeParse<string> {
  const value = present(raw, field, label);
  if (!value.ok) return value;
  return typeof value.value === "string" && admits(value.value) ? parsed(value.value) : refused(`${label}: ${wrong}`);
}

/** A required array of strings. Spec-trace fields keep the trace parser's own wording, so one defect reads once. */
function requiredStrings(raw: Readonly<Record<string, unknown>>, field: string, label: string): DecomposeParse<readonly string[]> {
  if (field === "spec_anchors" || field === "spec_contributions") {
    const value = raw[field];
    return isStringArray(value) && value.every((entry) => entry.trim() !== "")
      ? parsed(value)
      : refused(`${label}: ${field} must be an array of non-empty strings`);
  }
  const value = present(raw, field, label);
  if (!value.ok) return value;
  return isStringArray(value.value) ? parsed(value.value) : refused(`${label}: '${field}' must be an array of strings`);
}

function parseId(raw: unknown, label: string): DecomposeParse<string> {
  if (raw === undefined) return refused(`${label}: missing required 'id'`);
  return typeof raw === "string" && parseTaskId(raw).ok
    ? parsed(raw)
    : refused(`${label}: id must match T\\d+, got ${JSON.stringify(raw)}`);
}

function parseWave(raw: Readonly<Record<string, unknown>>, label: string): DecomposeParse<number> {
  const wave = present(raw, "wave", label);
  if (!wave.ok) return wave;
  return typeof wave.value === "number" && Number.isSafeInteger(wave.value) && wave.value >= 1
    ? parsed(wave.value)
    : refused(`${label}: wave must be integer >= 1 within the safe-integer range`);
}

function parseAgent(raw: Readonly<Record<string, unknown>>, label: string, taskId: string): DecomposeParse<string> {
  const agent = present(raw, "agent", label);
  if (!agent.ok) return agent;
  if (typeof agent.value !== "string" || agent.value.trim() === "") return refused(`${label}: 'agent' must be a non-empty string`);
  if (!KNOWN_AGENTS.has(agent.value)) return refused(`${label}: unknown agent '${agent.value}'`);
  return taskRolePolicy({ agent: agent.value }).authorable ? parsed(agent.value) : refused(authoredDistillTaskRefusal(taskId));
}

/** The declared paths: canonical, repository-relative, distinct, never protected verification infrastructure. */
function parseFileList(raw: Readonly<Record<string, unknown>>, label: string): DecomposeParse<readonly string[]> {
  const value = present(raw, "file_list", label);
  if (!value.ok) return value;
  if (!Array.isArray(value.value) || !(value.value as readonly unknown[]).every((file) => typeof file === "string" && file.trim() !== "")) {
    return refused(`${label}: 'file_list' must be an array of non-empty strings`);
  }
  const errors: string[] = [];
  const paths: string[] = [];
  for (const [index, entry] of (value.value as readonly unknown[]).entries()) {
    const path = parseReviewPath(entry, `${label}: file_list[${index}]`);
    if (!path.ok) errors.push(...path.errors);
    else if (isProtectedVerificationPath(path.value)) {
      errors.push(`${label}: file_list path '${path.value}' is protected verification infrastructure; remove it from this Task`);
    } else if (paths.includes(path.value)) errors.push(`${label}: file_list repeats '${path.value}'`);
    else paths.push(path.value);
  }
  return errors.length > 0 ? refused(...errors) : parsed(Object.freeze(paths));
}

function parsePolicy(raw: Readonly<Record<string, unknown>>, label: string): DecomposeParse<VerificationPolicy> {
  if (raw.verification_policy === undefined) return refused(`${label}: missing required 'verification_policy'`);
  const policy = parseTaskVerificationPolicy({ verification_policy: raw.verification_policy }, label, "authored");
  return policy.ok ? parsed(policy.value.policy) : refused(...policy.errors);
}

type ClassBoundWaiver = "documentation-only" | "generated-artifact";

/** The class-bound waiver reasons a policy claims, each with the arms that claim it. */
function classBoundWaivers(policy: VerificationPolicy): ReadonlyMap<ClassBoundWaiver, readonly string[]> {
  const claims = new Map<ClassBoundWaiver, string[]>();
  for (const [arm, requirement] of [["regression", policy.regression], ["new_tests", policy.newTests]] as const) {
    if (requirement.kind !== "waived") continue;
    const reason = requirement.reason;
    if (reason !== "documentation-only" && reason !== "generated-artifact") continue;
    claims.set(reason, [...(claims.get(reason) ?? []), arm]);
  }
  return claims;
}

/**
 * The waiver-class conflicts of one Task (loom#328 C1). A declared path is a
 * test, doc or source file by `reviewedFileClass`; it is generated only on the
 * Task that answers the plan's pipeline codegen, the one Task whose outputs
 * the plan declares generated.
 */
function waiverClassErrors(
  policy: VerificationPolicy,
  fileList: readonly string[],
  answers: readonly PlanObligationRef[],
  context: DecomposeParseContext,
  label: string,
): readonly string[] {
  const declaresGenerated = answers.some((ref) => ref.kind === "pipeline-codegen");
  return [...classBoundWaivers(policy)].flatMap(([reason, arms]) => {
    const claim = `${label}: verification_policy waives ${arms.join(" and ")} as '${reason}'`;
    if (reason === "generated-artifact" && !declaresGenerated) {
      return [
        `${claim}, but the Task answers no pipeline codegen, so its paths are source, not generated; only the Task whose ` +
          "plan_obligations hold {\"kind\":\"pipeline-codegen\"} declares generated paths. Require the tests, or waive new " +
          "tests as existing-tests-sufficient",
      ];
    }
    return fileList.flatMap((path) => {
      const pathClass = reviewedFileClass(path, context.testFileSuffixes);
      if (reason === "documentation-only") {
        return pathClass === "doc"
          ? []
          : [
              `${claim}, but file_list path '${path}' is a ${pathClass} file; documentation-only admits only documentation ` +
                `files (${DOC_SUFFIXES.join(", ")}). Require the tests, waive new tests as existing-tests-sufficient, or move ` +
                "the path to another Task",
            ];
      }
      return pathClass === "source"
        ? []
        : [`${claim}, but file_list path '${path}' is a ${pathClass} file; a generated-artifact waiver admits only generated paths. Move it to another Task`];
    });
  });
}

const errorsOf = (result: DecomposeParse<unknown>): readonly string[] => (result.ok ? [] : result.errors);

/** Every field of one Task, each defect named; the Task only when all of them are answered. */
export function parseDecomposeTask(raw: unknown, index: number, context: DecomposeParseContext): DecomposeParse<DecomposeTask> {
  if (!isRecord(raw)) return refused(`Task [${index}]: must be an object`);
  const taskId = typeof raw.id === "string" && raw.id !== "" ? raw.id : `[${index}]`;
  const label = `Task ${taskId}`;
  const unknown = Object.keys(raw)
    .filter((key) => !(DECOMPOSE_TASK_FIELDS as readonly string[]).includes(key))
    .map((key) => `${label}: unknown field ${JSON.stringify(key)}; a decompose Task carries exactly ${DECOMPOSE_TASK_FIELDS.join(", ")}`);
  const id = parseId(raw.id, label);
  const description = requiredString(raw, "description", label, (text) => text.trim() !== "", "'description' must be a non-empty string");
  const agent = parseAgent(raw, label, taskId);
  const wave = parseWave(raw, label);
  const dependsOn = requiredStrings(raw, "depends_on", label);
  const specAnchors = requiredStrings(raw, "spec_anchors", label);
  const specContributions = requiredStrings(raw, "spec_contributions", label);
  const policy = parsePolicy(raw, label);
  const planContext = requiredString(raw, "plan_context", label, () => true, "'plan_context' must be a string");
  const fileList = parseFileList(raw, label);
  const judgedPaths: DecomposeParse<readonly string[]> = parseJudgedPaths(raw.judged_paths, taskId);
  const obligations: DecomposeParse<readonly PlanObligationRef[]> = parsePlanObligationRefs(raw.plan_obligations, label);
  const waivers: DecomposeParse<readonly PinningWaiver[]> =
    parsePinningWaivers(raw.pinning_waivers, label, fileList.ok ? fileList.value : [], context.testFileSuffixes);
  const roleErrors = agent.ok && obligations.ok ? answerRoleErrors(agent.value, obligations.value, label) : [];
  const classErrors = policy.ok && fileList.ok && obligations.ok
    ? waiverClassErrors(policy.value, fileList.value, obligations.value, context, label)
    : [];
  const errors = [
    ...unknown,
    ...[id, description, agent, wave, dependsOn, specAnchors, specContributions, policy, planContext, fileList, judgedPaths,
      obligations, waivers].flatMap(errorsOf),
    ...roleErrors,
    ...classErrors,
  ];
  if (!id.ok || !description.ok || !agent.ok || !wave.ok || !dependsOn.ok || !specAnchors.ok || !specContributions.ok ||
      !policy.ok || !planContext.ok || !fileList.ok || !judgedPaths.ok || !obligations.ok || !waivers.ok || errors.length > 0) {
    return refused(...errors);
  }
  return parsed(Object.freeze({
    id: id.value,
    description: description.value,
    agent: agent.value,
    wave: wave.value,
    depends_on: dependsOn.value,
    spec_anchors: specAnchors.value,
    spec_contributions: specContributions.value,
    verification_policy: serializeVerificationPolicy(policy.value),
    plan_context: planContext.value,
    file_list: fileList.value,
    judged_paths: judgedPaths.value,
    plan_obligations: obligations.value,
    pinning_waivers: waivers.value,
  }));
}

/**
 * Read the typed decompose input from an admitted envelope. Every defect of
 * every Task and of the top-level fields is returned together; a Task carries
 * exactly its decompose fields.
 */
export function parseDecomposeInput(envelope: DecomposeEnvelope, context: DecomposeParseContext): DecomposeParse<DecomposeInput> {
  const planTitle = typeof envelope.plan_title === "string" ? parsed(envelope.plan_title) : refused("Field 'plan_title' must be a string");
  const planFile = optionalString(envelope, "plan_file");
  const specFile = optionalString(envelope, "spec_file");
  const tasks = envelope.tasks.map((raw, index) => parseDecomposeTask(raw, index, context));
  const errors = [planTitle, planFile, specFile, ...tasks].flatMap(errorsOf);
  const admitted = tasks.flatMap((task) => (task.ok ? [task.value] : []));
  const [first, ...rest] = admitted;
  if (!planTitle.ok || !planFile.ok || !specFile.ok || first === undefined || errors.length > 0) return refused(...errors);
  return parsed({
    plan_title: planTitle.value,
    ...(planFile.value === undefined ? {} : { plan_file: planFile.value }),
    ...(specFile.value === undefined ? {} : { spec_file: specFile.value }),
    tasks: [first, ...rest],
  });
}
