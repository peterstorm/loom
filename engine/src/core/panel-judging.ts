/**
 * Panel judging (ADR-0213): the architecture panel's judges as issued, captured
 * requests instead of spawns the parent composes and pipes back.
 *
 * This module is the functional core of the `architecture-panel` program. It decides
 *
 *   - which files of the panel run the judges are issued over, and that none of
 *     them moved since;
 *   - the slot of each derived criterion, one judge each;
 *   - what a judge is given to read, and what its answer admits;
 *   - the verdicts the run ends with, in criterion order.
 *
 * The slot decisions themselves are `core/two-attempt-slots`; the verdict contract
 * is `core/panel-contract`.
 *
 * Pure module: no I/O, no clock, no randomness. Every refusal is data.
 */
import { isSha256Hex, sha256Hex } from "./digest";
import type { LoomAgentName } from "./model-profiles";
import { failure, parseOrchestrationRunId, success, type DomainResult, type OrchestrationRunId } from "./orchestration-contract/identity";
import { ARCHITECTURE_PANEL_PROGRAM } from "./orchestration-contract/programs";
import type { AgentRosterSlotIdentities } from "./orchestration-contract/roster";
import { exactRecordErrors, parseExactRecord } from "./plain-record";
import { parseJudgeVerdict, serializeJudgeVerdict, type AdmittedPanelRun, type ArchitectureCriterion, type CandidateFilename, type JudgeVerdict } from "./panel-contract";
import { decideSlot, slotIdentities, type AttemptEvidence, type SlotDecision } from "./two-attempt-slots";

export const PANEL_JUDGE_ROLE = "arch-judge-agent" as const satisfies LoomAgentName;

/** The packet section that holds a judge's criterion, the interview and the candidates' names. */
export const PANEL_JUDGE_BRIEF_SECTION = "panel-judge-brief";

/** The runs root of a panel run's judging, inside the panel run's own directory. */
export const PANEL_JUDGE_RUNS_DIRECTORY = "judge-runs";

/** The judging run's result: the array of its verdicts, in criterion order. */
export const PANEL_JUDGING_RESULT_FILE = "result.json";

// --- The start input and the registration ---

export type PanelJudgingStart = Readonly<{
  schemaVersion: 1;
  /** The panel run's manifest, as `helper panel-contract` is given it. */
  manifest: string;
  designers: number;
}>;

type Fields = Readonly<Record<string, unknown>>;

/** `raw` as a record of exactly `fields`. */
function exactFields(raw: unknown, fields: readonly string[], what: string): DomainResult<Fields, string> {
  const exact = parseExactRecord(raw, fields, what);
  return exact.ok ? success(exact.value) : failure(exactRecordErrors(exact, what, "an object").join("; "));
}

const isText = (raw: unknown): raw is string => typeof raw === "string" && raw.length > 0;
const isCount = (raw: unknown): raw is number => typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0;

export function parsePanelJudgingStart(raw: unknown): DomainResult<PanelJudgingStart, string> {
  const fields = exactFields(raw, ["schemaVersion", "manifest", "designers"], "architecture-panel input");
  if (!fields.ok) return fields;
  const { schemaVersion, manifest, designers } = fields.value;
  if (schemaVersion !== 1) return failure("architecture-panel input.schemaVersion must be 1");
  if (!isText(manifest)) return failure("architecture-panel input.manifest must name the panel run's manifest");
  if (!isCount(designers)) return failure("architecture-panel input.designers must be a positive integer");
  return success(Object.freeze({ schemaVersion, manifest, designers }));
}

/** One file of the panel run the judges are issued over, named from the run's directory. */
export type PanelFile = Readonly<{ path: string; digest: string }>;

function parsePanelFile(raw: unknown): DomainResult<PanelFile, string> {
  const fields = exactFields(raw, ["path", "digest"], "architecture-panel registration.files entry");
  if (!fields.ok) return fields;
  const { path, digest } = fields.value;
  return isText(path) && isSha256Hex(digest)
    ? success(Object.freeze({ path, digest }))
    : failure("architecture-panel registration.files must name each file and its sha256 digest");
}

/** The registered program. The criteria and candidates are not in it: they are
 *  derived from the files it is bound to, on every drive. */
export type RegisteredPanelJudgingProgram = Readonly<{
  schemaVersion: 1;
  kind: typeof ARCHITECTURE_PANEL_PROGRAM;
  runId: OrchestrationRunId;
  input: PanelJudgingStart;
  files: readonly PanelFile[];
}>;

export function parseRegisteredPanelJudgingProgram(raw: unknown): DomainResult<RegisteredPanelJudgingProgram, string> {
  const fields = exactFields(raw, ["schemaVersion", "kind", "runId", "input", "files"], "architecture-panel registration");
  if (!fields.ok) return fields;
  const { schemaVersion, kind, runId, input, files } = fields.value;
  if (schemaVersion !== 1 || kind !== ARCHITECTURE_PANEL_PROGRAM) return failure("architecture-panel registration must be of schemaVersion 1 and that kind");
  const parsedRun = parseOrchestrationRunId(runId);
  if (!parsedRun.ok) return failure(parsedRun.error.message);
  const start = parsePanelJudgingStart(input);
  if (!start.ok) return start;
  if (!Array.isArray(files) || files.length === 0) return failure("architecture-panel registration.files must be a non-empty array");
  const parsedFiles: PanelFile[] = [];
  const entries: readonly unknown[] = files;
  for (const entry of entries) {
    const file = parsePanelFile(entry);
    if (!file.ok) return file;
    parsedFiles.push(file.value);
  }
  return success(Object.freeze({ schemaVersion, kind, runId: parsedRun.value, input: start.value, files: Object.freeze(parsedFiles) }));
}

export const registerPanelJudging = (
  runId: OrchestrationRunId, input: PanelJudgingStart, files: readonly PanelFile[],
): RegisteredPanelJudgingProgram =>
  Object.freeze({ schemaVersion: 1, kind: ARCHITECTURE_PANEL_PROGRAM, runId, input, files });

/** Which files of the panel run are not the ones its judges were issued over, or null when all are. */
export function movedPanelFiles(issued: readonly PanelFile[], observed: readonly PanelFile[]): string | null {
  const digests = new Map(observed.map(({ path, digest }) => [path, digest] as const));
  const moved = issued.filter(({ path, digest }) => digests.get(path) !== digest).map(({ path }) => path);
  const added = observed.filter(({ path }) => !issued.some((file) => file.path === path)).map(({ path }) => path);
  const changed = [...moved, ...added];
  return changed.length === 0 ? null : `the panel run changed since its judges were issued: ${changed.join(", ")}`;
}

// --- The slots ---

/** One judge's slot: the criterion it ranks by. */
export type PanelJudgeSlot = Readonly<{ slotId: string; criterion: ArchitectureCriterion }>;

/** Every judge slot id's prefix, before the 32 hex digits it derives. */
const PANEL_JUDGE_SLOT_PREFIX = "panel-judge-slot:";

/** One slot per criterion, in order. The id binds the run and every file it is
 *  about: a harness finds a spawn's run by its request id, so no two judging runs
 *  may share one. */
export const panelJudgeSlots = (
  { runId, files }: Pick<RegisteredPanelJudgingProgram, "runId" | "files">,
  criteria: readonly ArchitectureCriterion[],
): readonly PanelJudgeSlot[] => criteria.map((criterion) => Object.freeze({
  slotId: `${PANEL_JUDGE_SLOT_PREFIX}${sha256Hex(JSON.stringify([runId, files, criterion])).slice(0, 32)}`,
  criterion,
}));

export const panelJudgeIdentities = (
  runId: string, { slotId }: PanelJudgeSlot, contextDigests: readonly [string, string],
): AgentRosterSlotIdentities =>
  slotIdentities({ runId, program: ARCHITECTURE_PANEL_PROGRAM, role: PANEL_JUDGE_ROLE }, slotId, contextDigests);

/**
 * The brief one attempt reads: its criterion, the validated interview, and the
 * candidates to rank, each of which is a packet section of its own named as its
 * file. The request id and attempt are part of the bytes, so each attempt's
 * packet, and with it its context digest, is distinct.
 */
export const panelJudgeBriefText = (input: Readonly<{
  slot: PanelJudgeSlot;
  run: Pick<AdmittedPanelRun, "interview" | "candidates">;
  requestId: string;
  attempt: 1 | 2;
}>): string => JSON.stringify({
  schemaVersion: 1,
  kind: PANEL_JUDGE_BRIEF_SECTION,
  requestId: input.requestId,
  attempt: input.attempt,
  criterion: input.slot.criterion,
  interview: input.run.interview,
  candidates: input.run.candidates,
}, null, 2);

/** One judge's next step, from its two attempts' durable evidence. */
export const decidePanelJudgeSlot = (candidates: readonly CandidateFilename[]) =>
  ({ criterion }: PanelJudgeSlot, first: AttemptEvidence, retry: AttemptEvidence): SlotDecision<JudgeVerdict> =>
    decideSlot(`the judge of '${criterion}'`, (text) => {
      const verdict = parseJudgeVerdict(text, criterion, candidates);
      return verdict.ok ? success(verdict.value) : failure(verdict.errors.join("; "));
    }, first, retry);

/** The run's result: its verdicts as one canonical JSON array. */
export const serializePanelVerdicts = (verdicts: readonly JudgeVerdict[]): string =>
  `[\n${verdicts.map(serializeJudgeVerdict).join(",\n")}\n]\n`;
