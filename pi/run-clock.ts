/** The time a run may take, in which the time it waits for the user does not count (imperative shell: it reads the clock). */

/** Counts the time during which at least one question is open. */
export function waitingClock(): Readonly<{ begin: () => void; end: () => void; elapsed: () => number }> {
  let [open, since, before] = [0, 0, 0];
  const elapsed = (): number => before + (open === 0 ? 0 : performance.now() - since);
  return Object.freeze({
    begin: () => { if (open === 0) since = performance.now(); open += 1; },
    end: () => { before = elapsed(); since = performance.now(); open -= 1; },
    elapsed,
  });
}

/** The shortest pause before a limit that has not passed yet is looked at again. */
const LOOK_AGAIN_MS = 250;

/** Calls `expire` once `limitMs` have passed beside the time `waitedMs` counts, unless it is cancelled first. */
export function countDown(limitMs: number, waitedMs: () => number, expire: () => void): () => void {
  const [began, waitedBefore] = [performance.now(), waitedMs()];
  const look = (): void => {
    const waited = waitedMs() - waitedBefore;
    const left = limitMs - (performance.now() - began - waited);
    if (left <= 0) return expire();
    timer = setTimeout(look, Math.max(left, LOOK_AGAIN_MS));
  };
  let timer = setTimeout(look, limitMs);
  return () => clearTimeout(timer);
}
