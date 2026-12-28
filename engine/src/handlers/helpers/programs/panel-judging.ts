/**
 * The `architecture-panel` facade program (ADR-0213): the architecture panel's
 * judges, issued one per derived criterion, captured through the native capture
 * path, admitted, retried once, and written as the panel run's verdict files.
 *
 * This is a SHELL over `core/panel-judging`. The run lives inside the panel run
 * it judges, so each drive reads that run again, stops when a file its judges
 * were issued over has moved, and hands the criteria to the shared drive of a
 * two-attempt program.
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { buildContextPacket, encodeByteSection, type ContextPacket } from "../../../core/context-packets";
import { sha256Bytes } from "../../../core/digest";
import { parseRequestId } from "../../../core/orchestration-contract";
import { serializeJudgeVerdict, type AdmittedPanelRun, type JudgeVerdict } from "../../../core/panel-contract";
import {
  decidePanelJudgeSlot,
  movedPanelFiles,
  panelJudgeBriefText,
  panelJudgeIdentities,
  panelJudgeSlots,
  PANEL_JUDGE_BRIEF_SECTION,
  PANEL_JUDGE_ROLE,
  PANEL_JUDGE_RUNS_DIRECTORY,
  PANEL_JUDGING_RESULT_FILE,
  registerPanelJudging,
  serializePanelVerdicts,
  type PanelFile,
  type PanelJudgeSlot,
  type PanelJudgingStart,
  type RegisteredPanelJudgingProgram,
} from "../../../core/panel-judging";
import { slotRequestIds } from "../../../core/two-attempt-slots";
import { parseRunDirectoryReference, type RunDirHandle } from "../../../orchestration/run-directory-handle";
import { CONTEXT_PACKET_MAX_BYTES } from "../../../orchestration/stored-context-packets";
import { describeCause } from "../../../utils/describe-cause";
import { readRunBytesNoFollow } from "../../../utils/no-follow-fs";
import { ARCHITECTURE_LAYOUT, contractError, parseRunBoundary, readPanelRun, realRunDir, verdictFiles, verdictPath } from "../panel-run";
import { failed, type FacadeDriveResult, type ProgramParse } from "./program-result";
import { blockedRun, deriveSlotsOutcome, driveSlots, publishRunResult, writeOnce, type AnsweredSlot, type SlotPlan, type TwoAttemptProgram } from "./two-attempt-program";

/** The durable effect label every judge batch is published under. */
const LABEL = "architecture-panel";
const BLOCKED = "architecture-panel-blocked" as const;

const OUTPUT_CONTRACT =
  `Rank every candidate the ${PANEL_JUDGE_BRIEF_SECTION} section names, best first, on its one criterion, and return ` +
  "exactly one judge verdict: criterion, and rankings of candidate, score (0 to 10), fatal_flaw (null when none) and strongest_idea.";

/** A panel run as it stands: admitted, with each candidate's text and the digest of every file read. */
type PanelSnapshot = Readonly<{
  run: AdmittedPanelRun;
  candidates: readonly Readonly<{ filename: string; text: string }>[];
  files: readonly PanelFile[];
}>;

/** Read the panel run in `directory`; its manifest names its files from where the panel was started.
 *  A file no packet could carry is refused here, before a run is claimed for it. */
function readSnapshot({ manifest, designers }: PanelJudgingStart, directory: string): ProgramParse<PanelSnapshot> {
  const admitted = readPanelRun(directory, dirname(manifest), designers, "with-candidates");
  if (!admitted.ok) return { ok: false, message: contractError(admitted.failure.contract, admitted.failure.errors).message };
  const run = admitted.value;
  const read = (path: string) => {
    try {
      const bytes = readRunBytesNoFollow(join(directory, path), CONTEXT_PACKET_MAX_BYTES);
      return { file: { path, digest: sha256Bytes(bytes) }, text: bytes.toString("utf8") };
    } catch (cause) {
      throw new Error(`cannot read ${path} of the panel run: ${describeCause(cause)}`, { cause });
    }
  };
  try {
    const authority = ["manifest.json", ARCHITECTURE_LAYOUT.contextJson, ARCHITECTURE_LAYOUT.contextMd].map(read);
    const candidates = run.candidates.map((filename) => ({ filename, ...read(`${ARCHITECTURE_LAYOUT.itemDir}/${filename}`) }));
    return { ok: true, value: { run, candidates, files: [...authority, ...candidates].map(({ file }) => file) } };
  } catch (error) {
    return { ok: false, message: describeCause(error) };
  }
}

/**
 * Prepare a run: the panel run must be a direct child of its runs root inside
 * the working directory, whole and valid, and the destination a child of its own
 * `judge-runs`. Nothing is written, so a refused start leaves no claimed
 * directory behind.
 */
export function preparePanelJudgingFacadeStart(
  input: PanelJudgingStart,
  runsRoot: string,
  run: string,
): ProgramParse<RegisteredPanelJudgingProgram> {
  const destination = parseRunDirectoryReference(runsRoot, run);
  if (!destination.ok) return { ok: false, message: destination.error.message };
  const named = dirname(input.manifest);
  const boundary = parseRunBoundary(dirname(named), input.manifest);
  if (!boundary.ok) return { ok: false, message: contractError("panel run boundary", boundary.errors).message };
  const directory = resolve(named);
  const place = join(directory, PANEL_JUDGE_RUNS_DIRECTORY);
  const real = realRunDir(place);
  if (!real.ok) return { ok: false, message: real.errors.join("; ") };
  if (dirname(destination.value.runDirectory) !== place || real.value !== place) {
    return { ok: false, message: `the judging of ${named} runs in ${place}, which no symbolic link may stand for, not in ${destination.value.runDirectory}` };
  }
  const judged = verdictsBeforeStart(directory, destination.value.runDirectory);
  if (judged !== null) return { ok: false, message: judged };
  const snapshot = readSnapshot(input, directory);
  if (!snapshot.ok) return snapshot;
  const registration = registerPanelJudging(destination.value.runId, input, snapshot.value.files);
  return registration.ok ? { ok: true, value: registration.value } : { ok: false, message: registration.error };
}

/** Why a run that does not exist yet may not start: the panel run already holds
 *  verdicts, which the new judges' would collide with only once all had answered. */
function verdictsBeforeStart(directory: string, runDirectory: string): string | null {
  if (existsSync(runDirectory)) return null;
  const listed = verdictFiles(join(directory, ARCHITECTURE_LAYOUT.verdictDir));
  if (!listed.ok) return listed.errors.join("; ");
  return listed.value.length === 0 ? null
    : `the panel run already holds ${listed.value.map(({ name }) => name).join(", ")} in ${ARCHITECTURE_LAYOUT.verdictDir}/: ` +
      "remove them to have it judged again";
}

export async function startPanelJudgingFacade(
  handle: RunDirHandle,
  registration: RegisteredPanelJudgingProgram,
): Promise<FacadeDriveResult> {
  const stored = await handle.registerProgram(registration);
  return stored.ok ? resumePanelJudgingFacade(handle, registration) : failed(stored.error.message);
}

/** What one attempt reads: its brief, then every candidate as a section named as its file. */
function judgePacket({ run, candidates }: PanelSnapshot, slot: PanelJudgeSlot, attempt: 1 | 2): ProgramParse<ContextPacket> {
  const requestId = parseRequestId(slotRequestIds(slot.slotId)[attempt - 1]);
  if (!requestId.ok) return { ok: false, message: requestId.error.message };
  const sections = [];
  for (const [label, text] of [
    [PANEL_JUDGE_BRIEF_SECTION, panelJudgeBriefText({ slot, run, requestId: requestId.value, attempt })] as const,
    ...candidates.map(({ filename, text }) => [filename, text] as const),
  ]) {
    const section = encodeByteSection(label, text);
    if (!section.ok) return { ok: false, message: section.error.message };
    sections.push(section.value);
  }
  const packet = buildContextPacket({ requestId: requestId.value, role: PANEL_JUDGE_ROLE, requiredSkill: "none",
    outputContract: OUTPUT_CONTRACT, fixedContext: sections, variableContext: [] });
  return packet.ok ? { ok: true, value: packet.value } : { ok: false, message: packet.error.message };
}

function judgingProgram(registration: RegisteredPanelJudgingProgram, snapshot: PanelSnapshot): ProgramParse<TwoAttemptProgram<PanelJudgeSlot, JudgeVerdict>> {
  const plans: SlotPlan<PanelJudgeSlot>[] = [];
  for (const slot of panelJudgeSlots(registration, snapshot.run.criteria)) {
    const first = judgePacket(snapshot, slot, 1);
    if (!first.ok) return first;
    const retry = judgePacket(snapshot, slot, 2);
    if (!retry.ok) return retry;
    plans.push({ slot, packets: [first.value, retry.value],
      identities: panelJudgeIdentities(registration.runId, slot, [first.value.digest, retry.value.digest]) });
  }
  return { ok: true, value: { label: LABEL, plans, decide: decidePanelJudgeSlot(snapshot.run.candidates), blockedAs: BLOCKED,
    retryAppendix: (diagnostic) => ({ kind: "panel-judge-retry", diagnostic }) } };
}

/** Write each verdict where `helper panel-contract aggregate` reads it, then the run's own result. */
function publishVerdicts(
  handle: RunDirHandle, panelDirectory: string, answers: readonly AnsweredSlot<PanelJudgeSlot, JudgeVerdict>[],
): FacadeDriveResult {
  for (const [index, { answer }] of answers.entries()) {
    const written = writeOnce(verdictPath(panelDirectory, ARCHITECTURE_LAYOUT, index), Buffer.from(`${serializeJudgeVerdict(answer)}\n`, "utf8"));
    if (!written.ok) return failed(written.message);
  }
  return publishRunResult(handle, PANEL_JUDGING_RESULT_FILE, serializePanelVerdicts(answers.map(({ answer }) => answer)));
}

export async function resumePanelJudgingFacade(
  handle: RunDirHandle,
  registration: RegisteredPanelJudgingProgram,
): Promise<FacadeDriveResult> {
  try {
    // The run is <panel run>/judge-runs/<run id>: wherever the drive is called from.
    const panelDirectory = dirname(dirname(handle.runDirectory));
    const snapshot = readSnapshot(registration.input, panelDirectory);
    if (!snapshot.ok) return blockedRun(handle, BLOCKED, [snapshot.message]);
    const moved = movedPanelFiles(registration.files, snapshot.value.files);
    if (moved !== null) return blockedRun(handle, BLOCKED, [moved]);
    const program = judgingProgram(registration, snapshot.value);
    if (!program.ok) return program;
    const outcome = await deriveSlotsOutcome(handle, program.value);
    if (!outcome.ok) return outcome;
    return await driveSlots(handle, program.value, outcome.value, (answers) => publishVerdicts(handle, panelDirectory, answers));
  } catch (error) {
    return failed(describeCause(error));
  }
}
