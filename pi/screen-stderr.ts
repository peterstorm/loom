/**
 * Keeps stderr off the screen that Pi draws (imperative shell, ADR-0231).
 *
 * Loom reports to its operator on stderr. In Pi's own screen that is the terminal
 * Pi draws on, so each line stood over its input box until the next redraw wiped
 * it. While Pi draws, the lines go to a log instead.
 */

import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { describeCause } from "../engine/src/utils/describe-cause";

type StderrStream = Pick<NodeJS.WriteStream, "write">;

export type ScreenStderrPorts = Readonly<{
  stream: StderrStream;
  /** Whether Pi draws on the terminal right now. It does not after a crash, at its end, or while an editor is open. */
  isDrawing: () => boolean;
  /** Keeps what was written; throws when it cannot. */
  keep: (text: string) => void;
  /** Tells the operator, on Pi's screen, that something was kept. */
  kept: () => void;
  /** Tells the operator, on Pi's screen, what could not be kept and why. */
  lost: (text: string, why: string) => void;
}>;

/** Takes the stream's writes while Pi draws. Returns how to give them back. */
export function keepStderrOffScreen({ stream, isDrawing, keep, kept, lost }: ScreenStderrPorts): () => void {
  const original = stream.write;
  const guarded = ((chunk: string | Uint8Array, encoding?: unknown, callback?: unknown): boolean => {
    if (!isDrawing()) return Reflect.apply(original, stream, [chunk, encoding, callback]);
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    try {
      keep(text);
      kept();
    } catch (cause) {
      lost(text, describeCause(cause));
    }
    const done = typeof encoding === "function" ? encoding : callback;
    if (typeof done === "function") process.nextTick(done);
    return true;
  }) as typeof stream.write;
  stream.write = guarded;
  return () => {
    // Somebody who took the writes after this one still counts on it.
    if (stream.write === guarded) stream.write = original;
  };
}

const LOG_MAX_BYTES = 1_048_576;

const sizeOf = (path: string): number => statSync(path, { throwIfNoEntry: false })?.size ?? 0;

/** Appends to a log that only this user can read. One that has grown large becomes `<path>.old`, in place of the last. */
export function appendToLog(path: string, text: string, maxBytes: number = LOG_MAX_BYTES): void {
  mkdirSync(dirname(path), { recursive: true });
  if (sizeOf(path) >= maxBytes) renameSync(path, `${path}.old`);
  appendFileSync(path, text, { mode: 0o600 });
}

/** The guard of the session that runs in this process: one at a time, and Pi's screen names the log once it holds something. */
export function createScreenStderr(path: string): Readonly<{
  start: (ui: Pick<ExtensionUIContext, "notify" | "setStatus">) => void;
  end: () => void;
}> {
  let giveBack = (): void => {};
  return {
    start: (ui) => {
      giveBack();
      giveBack = keepStderrOffScreen({
        stream: process.stderr,
        isDrawing: () => process.stdin.isRaw === true,
        keep: (text) => appendToLog(path, text),
        kept: () => ui.setStatus("loom-stderr", `loom log: ${path}`),
        lost: (text, why) => ui.notify(`${text.trimEnd()}\n(not in ${path}: ${why})`, "warning"),
      });
    },
    end: () => giveBack(),
  };
}
