/**
 * `helper panel-program architecture < program.json`: replay the journal
 * `/loom --panel` keeps through the architecture dispatch program and print
 * the resulting state and next action (ADR-0096). Parsing, replay and the
 * refusal text are pure (`core/panel-program`); this shell only reads stdin,
 * reads the parent harness from the environment, and writes stdout. A printed
 * spawn batch carries that parent's Spawn Width and its ordered Spawn Chunks
 * (ADR-0156), as a façade batch does.
 */
import type { HookHandler } from "../../types";
import {
  describeArchitectureReplayError,
  parseArchitecturePanelJournal,
  replayArchitecturePanelJournal,
  type ArchitectureProgramState,
  type ProgramStep,
  type SpawnBatchAction,
} from "../../core/panel-program";
import type { EmissionParent } from "../../core/spawn-emission-gate";
import { sizedSpawnBatch, type SizedSpawnBatch } from "../../core/spawn-width";
import { emissionParentOf } from "../../utils/emission-environment";

const USAGE = "Usage: helper panel-program architecture < program.json";

type ArchitectureStep = ProgramStep<ArchitectureProgramState>;

/** A replayed step as printed: unchanged, or a spawn batch carrying its parent's sizing. */
export type PrintedPanelStep =
  | ArchitectureStep
  | Readonly<{ state: ArchitectureProgramState; action: SizedSpawnBatch<SpawnBatchAction, string> }>;

/** `step` as printed to `parent`: a spawn batch also carries the parent's Spawn Width and its request ids in Spawn Chunks. */
export function printedPanelStep(step: ArchitectureStep, parent: EmissionParent): PrintedPanelStep {
  const { action } = step;
  return action?.type === "spawn-batch"
    ? Object.freeze({ ...step, action: sizedSpawnBatch(action, ({ id }) => id, parent) })
    : step;
}

const handler: HookHandler = async (stdin, args) => {
  if (args[0] !== "architecture") return { kind: "error", message: USAGE };
  let raw: unknown;
  try { raw = JSON.parse(stdin); }
  catch (error) { return { kind: "error", message: `Panel program input is invalid JSON: ${error}` }; }
  const journal = parseArchitecturePanelJournal(raw);
  if (!journal.ok) return { kind: "error", message: journal.error };
  const replayed = replayArchitecturePanelJournal(journal.value);
  if (!replayed.ok) return { kind: "error", message: describeArchitectureReplayError(replayed.error) };
  process.stdout.write(JSON.stringify(printedPanelStep(replayed.value, emissionParentOf(process.env)), null, 2) + "\n");
  return { kind: "passthrough" };
};

export default handler;
