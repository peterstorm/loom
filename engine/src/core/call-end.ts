/**
 * Which signals end an engine call, and with what exit status (loom#544,
 * ADR-0201). The shell (`orchestration/call-end.ts`) listens for them.
 */

/** The signals that ask a call to end, each with its number. */
const SIGNAL_NUMBERS = Object.freeze({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 });
export type EndingSignal = keyof typeof SIGNAL_NUMBERS;

const ENDING_SIGNALS: readonly EndingSignal[] = Object.freeze(
  Object.keys(SIGNAL_NUMBERS).filter((name): name is EndingSignal => Object.hasOwn(SIGNAL_NUMBERS, name)));

/** What a shell reports for a process that `signal` ended. */
export const exitStatusOf = (signal: EndingSignal): number => 128 + SIGNAL_NUMBERS[signal];

/**
 * The signals to listen for, given `/proc/self/status`, or null where there is
 * none. One this process was started to ignore stays ignored: `nohup` does that
 * with SIGHUP, and a shell with SIGINT for a command it starts in the background.
 */
export function signalsToObey(status: string | null): readonly EndingSignal[] {
  const ignored = BigInt(`0x${/^SigIgn:\s*([0-9a-f]+)$/mu.exec(status ?? "")?.[1] ?? "0"}`);
  return ENDING_SIGNALS.filter((signal) => ((ignored >> BigInt(SIGNAL_NUMBERS[signal] - 1)) & 1n) === 0n);
}

/** The last line of a call that `signal` ended. `left` says of each command it started that may still run why that is. */
export function callEndedLine(signal: EndingSignal, left: readonly string[]): string {
  const note = left.length === 0
    ? "the command it was running, if any, was ended too and decided nothing"
    : `the command it was running, if any, decided nothing, and a command it started may still run: ${left.join("; ")}`;
  return JSON.stringify({ kind: "call-ended-by-signal", signal, note });
}
