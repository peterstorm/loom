/**
 * The decompose payload: the agent-authored JSON a decomposition answers with,
 * parsed once, in the two steps its callers need.
 *
 * `parseDecomposeEnvelope` admits the raw JSON value as a record with only the
 * decompose-contract fields and at least one Task. `parseDecomposeInput` then
 * reads the top-level fields and each Task against the exact Task field set
 * (`DECOMPOSE_TASK_FIELDS`), runs the roster rules its caller supplies over
 * the Tasks that parsed, and returns every defect together, so a refusal can
 * name them all to the decompose agent's retry.
 *
 * A Task is admitted only when it answers every field (ADR-0129, loom#328):
 *
 * - **Nothing is defaulted.** An omitted `depends_on`, `plan_context`,
 *   `judged_paths`, `plan_obligations`, `pinning_waivers`, `removed_symbols`,
 *   `reshaped_types`, `deleted_files` or `may_change_files` is refused; an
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
 * A failed parse always names at least one defect: its errors are
 * `NonEmpty`, so no caller handles a refusal that says nothing.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { parseLateContractReasons, type LateContractReason } from "./acceptance-contract";
import { KNOWN_AGENTS } from "./agent-catalog-projections";
import { isProtectedVerificationPath } from "./completion-suite";
import { parseDeletedFiles } from "./declared-deletions";
import { authoredDistillTaskRefusal, taskRolePolicy } from "./distill-task";
import { fileListEntryRefusal, parseFileListEntry } from "./file-list-entry";
import { parseJudgedPaths } from "./judged-paths";
import { parseMayChangeFiles } from "./may-change-files";
import { nonEmpty, nonEmptyOf, type NonEmpty } from "./orchestration-contract/identity";
import { answerRoleErrors, parsePlanObligationRefs, type PlanObligationRef } from "./plan-obligations";
import { parsePinningWaivers, type PinningWaiver } from "./pinning-tests";
import { isRecord } from "./plain-record";
import { DOC_SUFFIXES, reviewedFileClass } from "./reviewed-file";
import { parseRemovedSymbols, type NamedRemoval } from "./removals";
import { parseReshapes, type Reshape } from "./type-reshapes";
import type { AuthoredTask } from "./task-graph-population";
import { parseTaskId } from "./task-id";
import type { TestFileRule } from "./test-file-classification";
import {
  parseTaskVerificationPolicy,
  serializeVerificationPolicy,
  type VerificationPolicy,
} from "./verification-policy";

export type DecomposeParse<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; errors: NonEmpty<string> }>;

const parsed = <T>(value: T): DecomposeParse<T> => ({ ok: true, value });
const refused = (first: string, ...rest: readonly string[]): DecomposeParse<never> => ({ ok: false, errors: nonEmptyOf(first, ...rest) });

/**
 * A refusal carrying a borrowed parser's errors (one whose failure arm does
 * not prove it named a defect), or, when it named none, `fieldDefect`: the
 * field that parser judged invalid, so the refusal is never silent.
 */
const refusedWith = (errors: readonly string[], fieldDefect: string): DecomposeParse<never> =>
  ({ ok: false, errors: nonEmpty(errors) ?? nonEmptyOf(fieldDefect) });

const errorsOf = (result: DecomposeParse<unknown>): readonly string[] => (result.ok ? [] : result.errors);

type ParsedValues<Fields> = { readonly [Field in keyof Fields]: Fields[Field] extends DecomposeParse<infer T> ? T : never };

/**
 * Every field's value when each one parsed and the cross-field rules name no
 * defect; otherwise every defect: `before`, then each field's in field order,
 * then `after`. The one place a parse lists its fields.
 */
function allParsed<Fields extends Readonly<Record<string, DecomposeParse<unknown>>>>(
  fields: Fields,
  { before = [], after = [] }: Readonly<{ before?: readonly string[]; after?: readonly string[] }> = {},
): DecomposeParse<ParsedValues<Fields>> {
  const defects = nonEmpty([...before, ...Object.values(fields).flatMap(errorsOf), ...after]);
  if (defects !== null) return { ok: false, errors: defects };
  const values = Object.fromEntries(Object.entries(fields).map(([field, result]) => [field, result.ok ? result.value : undefined]));
  // Every entry is ok here (none named a defect), so each value is its field's parsed value.
  return parsed(values as ParsedValues<Fields>);
}

/** The fields the decompose contract admits at the top level. */
export const DECOMPOSE_FIELDS: readonly string[] = Object.freeze([
  "spec_trace_version",
  "plan_title",
  "plan_file",
  "spec_file",
  "late_contracts",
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
  "removed_symbols",
  "reshaped_types",
  "deleted_files",
  "may_change_files",
] as const);

/** A decompose payload whose top-level shape is admitted; its field values are still unread. */
export type DecomposeEnvelope = Readonly<Record<string, unknown>> & Readonly<{ tasks: readonly [unknown, ...unknown[]] }>;

/**
 * One admitted decompose Task: the authored Task population installs, with
 * every field answered (its Declared Deletions, May-Change Files and
 * Reshapes included, `[]` for none), plus the decompose-time answers population checks but does not
 * persist (judged paths, plan obligations, pinning waivers, removed symbols).
 */
export type DecomposeTask = AuthoredTask & Readonly<{
  deleted_files: readonly string[];
  may_change_files: readonly string[];
  depends_on: readonly string[];
  spec_anchors: readonly string[];
  spec_contributions: readonly string[];
  plan_context: string;
  judged_paths: readonly string[];
  plan_obligations: readonly PlanObligationRef[];
  pinning_waivers: readonly PinningWaiver[];
  removed_symbols: readonly NamedRemoval[];
  reshaped_types: readonly Reshape[];
}>;

/** The typed decompose input: what TaskGraph Population reads of an admitted payload. */
export type DecomposeInput = Readonly<{
  plan_title: string;
  plan_file: string;
  spec_file: string;
  /** The reason for each contract the plan builds for two or more Waves before a gate can test it (ADR-0227). */
  late_contracts: readonly LateContractReason[];
  tasks: readonly [DecomposeTask, ...DecomposeTask[]];
}>;

/** What classifying a declared path needs: the rule in force for what a test file is. */
export type DecomposeParseContext = Readonly<{ testFiles: TestFileRule }>;

/**
 * The rules over the whole authored roster (duplicate ids, dependencies, the
 * Spec Trace, Judged Paths, coupled sets, Waves), given the envelope and the
 * Tasks that parsed, so a defect of one Task never hides a roster defect.
 */
export type DecomposeRosterRules = (envelope: DecomposeEnvelope, tasks: readonly DecomposeTask[]) => readonly string[];

const hasTasks = (record: Readonly<Record<string, unknown>>): record is DecomposeEnvelope =>
  Array.isArray(record.tasks) && record.tasks.length > 0;

/**
 * Admit a JSON value as a decompose payload's envelope: an object holding at
 * least one Task. Its fields, the top-level ones included, are read by
 * `parseDecomposeInput`, which names every defect together.
 */
export function parseDecomposeEnvelope(raw: unknown): DecomposeParse<DecomposeEnvelope> {
  if (!isRecord(raw)) return refused("Decompose JSON must be an object");
  return hasTasks(raw) ? parsed(raw) : refused("No tasks in decompose JSON");
}

/** The top-level fields the decompose contract does not admit, as one defect, or none. */
function surplusFieldErrors(envelope: DecomposeEnvelope): readonly string[] {
  const surplus = Object.keys(envelope).filter((field) => !DECOMPOSE_FIELDS.includes(field)).sort();
  return surplus.length === 0 ? [] : [`Decompose JSON contains unsupported field(s): ${surplus.join(", ")}`];
}

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && (value as readonly unknown[]).every((entry) => typeof entry === "string");

/** A required top-level string: a non-empty string, as the stored graph's validator words it. */
function requiredTopString(record: Readonly<Record<string, unknown>>, field: string): DecomposeParse<string> {
  const value = record[field];
  if (value === undefined || value === null || value === "") return refused(`Missing required field: ${field}`);
  return typeof value === "string" ? parsed(value) : refused(`Field '${field}' must be a string`);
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

/** A required array of strings: present, and every entry a string. */
function requiredStrings(raw: Readonly<Record<string, unknown>>, field: string, label: string): DecomposeParse<readonly string[]> {
  const value = present(raw, field, label);
  if (!value.ok) return value;
  return isStringArray(value.value) ? parsed(value.value) : refused(`${label}: '${field}' must be an array of strings`);
}

/**
 * A Spec Trace field: an array of non-empty strings. Its omission and a wrong
 * value read alike, in the trace contract's own wording, so one defect is
 * named once whichever rule finds it.
 */
function specTraceStrings(
  raw: Readonly<Record<string, unknown>>,
  field: "spec_anchors" | "spec_contributions",
  label: string,
): DecomposeParse<readonly string[]> {
  const value = raw[field];
  return isStringArray(value) && value.every((entry) => entry.trim() !== "")
    ? parsed(value)
    : refused(`${label}: ${field} must be an array of non-empty strings`);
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

/**
 * The declared paths: canonical, repository-relative, distinct, never protected
 * verification infrastructure, and each a repository path, never a glob or a
 * directory (ADR-0142), so a plan's pattern line is listed file by file.
 */
function parseFileList(raw: Readonly<Record<string, unknown>>, label: string, taskId: string): DecomposeParse<readonly string[]> {
  const value = present(raw, "file_list", label);
  if (!value.ok) return value;
  if (!Array.isArray(value.value) || !(value.value as readonly unknown[]).every((file) => typeof file === "string" && file.trim() !== "")) {
    return refused(`${label}: 'file_list' must be an array of non-empty strings`);
  }
  const errors: string[] = [];
  const paths: string[] = [];
  for (const [index, entry] of (value.value as readonly string[]).entries()) {
    const at = `${label}: file_list[${index}]`;
    const path = parseFileListEntry(entry, at);
    if (!path.ok) {
      errors.push(...(path.error.kind === "malformed" ? path.error.errors : [fileListEntryRefusal(taskId, entry, path.error)]));
    } else if (isProtectedVerificationPath(path.value)) {
      errors.push(`${label}: file_list path '${path.value}' is protected verification infrastructure; remove it from this Task`);
    } else if (paths.includes(path.value)) errors.push(`${label}: file_list repeats '${path.value}'`);
    else paths.push(path.value);
  }
  const [first, ...rest] = errors;
  return first === undefined ? parsed(Object.freeze(paths)) : refused(first, ...rest);
}

function parsePolicy(raw: Readonly<Record<string, unknown>>, label: string): DecomposeParse<VerificationPolicy> {
  if (raw.verification_policy === undefined) return refused(`${label}: missing required 'verification_policy'`);
  const policy = parseTaskVerificationPolicy({ verification_policy: raw.verification_policy }, label, "authored");
  return policy.ok ? parsed(policy.value.policy) : refusedWith(policy.errors, `${label}: verification_policy is invalid`);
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
      const pathClass = reviewedFileClass(path, context.testFiles);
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

/** Every field of one Task, each defect named; the Task only when all of them are answered. */
export function parseDecomposeTask(raw: unknown, index: number, context: DecomposeParseContext): DecomposeParse<DecomposeTask> {
  if (!isRecord(raw)) return refused(`Task [${index}]: must be an object`);
  const taskId = typeof raw.id === "string" && raw.id !== "" ? raw.id : `[${index}]`;
  const label = `Task ${taskId}`;
  const unknownFields = Object.keys(raw)
    .filter((key) => !(DECOMPOSE_TASK_FIELDS as readonly string[]).includes(key))
    .map((key) => `${label}: unknown field ${JSON.stringify(key)}; a decompose Task carries exactly ${DECOMPOSE_TASK_FIELDS.join(", ")}`);
  const agent = parseAgent(raw, label, taskId);
  const verificationPolicy = parsePolicy(raw, label);
  const fileList = parseFileList(raw, label, taskId);
  const declared = fileList.ok ? fileList.value : [];
  const deletedFiles = parseDeletedFiles(raw.deleted_files, label, declared);
  const planObligations = parsePlanObligationRefs(raw.plan_obligations, label);
  const roleErrors = agent.ok && planObligations.ok ? answerRoleErrors(agent.value, planObligations.value, label) : [];
  const classErrors = verificationPolicy.ok && fileList.ok && planObligations.ok
    ? waiverClassErrors(verificationPolicy.value, fileList.value, planObligations.value, context, label)
    : [];
  const fields = allParsed({
    id: parseId(raw.id, label),
    description: requiredString(raw, "description", label, (text) => text.trim() !== "", "'description' must be a non-empty string"),
    agent,
    wave: parseWave(raw, label),
    depends_on: requiredStrings(raw, "depends_on", label),
    spec_anchors: specTraceStrings(raw, "spec_anchors", label),
    spec_contributions: specTraceStrings(raw, "spec_contributions", label),
    verification_policy: verificationPolicy,
    plan_context: requiredString(raw, "plan_context", label, () => true, "'plan_context' must be a string"),
    file_list: fileList,
    judged_paths: parseJudgedPaths(raw.judged_paths, taskId),
    plan_obligations: planObligations,
    pinning_waivers: parsePinningWaivers(raw.pinning_waivers, label, declared, context.testFiles),
    removed_symbols: parseRemovedSymbols(raw.removed_symbols, label, declared),
    reshaped_types: parseReshapes(raw.reshaped_types, label, declared),
    deleted_files: deletedFiles,
    may_change_files: parseMayChangeFiles(raw.may_change_files, label, { fileList: declared, deleted: deletedFiles.ok ? deletedFiles.value : [] }),
  }, { before: unknownFields, after: [...roleErrors, ...classErrors] });
  if (!fields.ok) return fields;
  return parsed(Object.freeze({ ...fields.value, verification_policy: serializeVerificationPolicy(fields.value.verification_policy) }));
}

/**
 * Read the typed decompose input from an admitted envelope, parsing each Task
 * once. Every defect is returned together: any unsupported top-level field,
 * then the top-level fields', then each Task's, then the roster rules' over
 * the Tasks that parsed.
 */
export function parseDecomposeInput(
  envelope: DecomposeEnvelope,
  context: DecomposeParseContext,
  rosterRules: DecomposeRosterRules,
): DecomposeParse<DecomposeInput> {
  const results = envelope.tasks.map((raw, index) => parseDecomposeTask(raw, index, context));
  const admitted = results.flatMap((task) => (task.ok ? [task.value] : []));
  const top = allParsed({
    plan_title: requiredTopString(envelope, "plan_title"),
    plan_file: requiredTopString(envelope, "plan_file"),
    spec_file: requiredTopString(envelope, "spec_file"),
    late_contracts: parseLateContractReasons(envelope.late_contracts),
  }, { before: surplusFieldErrors(envelope), after: [...results.flatMap(errorsOf), ...rosterRules(envelope, admitted)] });
  if (!top.ok) return top;
  const [first, ...rest] = admitted;
  // Unreachable: no Task named a defect, and the envelope holds at least one.
  if (first === undefined) return refused("No tasks in decompose JSON");
  return parsed(Object.freeze({ ...top.value, tasks: Object.freeze([first, ...rest] as const) }));
}
