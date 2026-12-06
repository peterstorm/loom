/**
 * The Wave rules every Task roster is held to, stored or authored: Waves are
 * contiguous, and an ADR Task sits alone in the final Wave, after every
 * implementation Wave, so it documents what already shipped.
 *
 * One owner for both callers: the stored graph's validator
 * (`validateFull`) and the decompose admission's roster rules read the same
 * records through these two functions.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { DECISION_RECORD_AGENT } from "./model-profiles";

/** What the Wave rules read of one Task record; a field of the wrong type is skipped, its own parser names it. */
export type WaveRosterRecord = Readonly<{ id?: unknown; agent?: unknown; wave?: unknown }>;

const waveOf = (task: WaveRosterRecord): number | null =>
  typeof task.wave === "number" && Number.isSafeInteger(task.wave) ? task.wave : null;

/** The distinct Waves the roster names, ascending. */
const wavesOf = (tasks: readonly WaveRosterRecord[]): readonly number[] =>
  [...new Set(tasks.flatMap((task) => { const wave = waveOf(task); return wave === null ? [] : [wave]; }))].sort((a, b) => a - b);

/** Every gap between consecutive Waves (waves must be 1, 2, 3, not 1, 3, 5). */
export function waveGapErrors(tasks: readonly WaveRosterRecord[]): readonly string[] {
  const waves = wavesOf(tasks);
  return waves.slice(1).flatMap((wave, index) =>
    wave === waves[index] + 1 ? [] : [`Wave gap: ${waves[index]} → ${wave} (waves must be contiguous)`]);
}

/** Every ADR Task not in the final Wave, or not after the last implementation Wave. */
export function adrWaveErrors(tasks: readonly WaveRosterRecord[]): readonly string[] {
  const waves = wavesOf(tasks);
  const adrTasks = tasks.filter((task) => task.agent === DECISION_RECORD_AGENT);
  if (adrTasks.length === 0 || waves.length === 0) return [];
  const maxWave = waves[waves.length - 1];
  const implWaves = wavesOf(tasks.filter((task) => task.agent !== DECISION_RECORD_AGENT));
  const maxImplWave = implWaves.length > 0 ? implWaves[implWaves.length - 1] : 0;
  return adrTasks.flatMap((task) => {
    const id = String(task.id);
    const wave = task.wave;
    return [
      ...(wave !== maxWave ? [`Task ${id}: ADR task must be in the final wave (wave ${maxWave}); found wave ${String(wave)}`] : []),
      ...(maxImplWave > 0 && typeof wave === "number" && wave <= maxImplWave
        ? [`Task ${id}: ADR task wave (${wave}) must be greater than max impl wave (${maxImplWave})`]
        : []),
    ];
  });
}
