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

type StderrStream = Pick<NodeJS.WriteStream, "write" | "isTTY">;

/** What became of a text that was taken off the screen. */
export type OffScreen =
  | Readonly<{ kind: "kept" }>
  | Readonly<{ kind: "lost"; text: string; why: string }>;

export type ScreenStderrPorts = Readonly<{
  stream: StderrStream;
  /** Whether Pi draws on its terminal right now. It does not after a crash, at its end, or while an editor is open. */
  isDrawing: () => boolean;
  /** Keeps what was written; throws when it cannot. */
  keep: (text: string) => void;
  /** Tells the operator on Pi's screen. */
  tell: (became: OffScreen) => void;
}>;

function keepText(keep: ScreenStderrPorts["keep"], text: string): OffScreen {
  try {
    keep(text);
    return { kind: "kept" };
  } catch (cause) {
    return { kind: "lost", text, why: describeCause(cause) };
  }
}

/** Takes the stream's writes while Pi draws, where they would land on its screen. Returns how to give them back. */
export function keepStderrOffScreen({ stream, isDrawing, keep, tell }: ScreenStderrPorts): () => void {
  const original = stream.write;
  let isOver = false;
  const guarded = ((chunk: string | Uint8Array, encoding?: unknown, callback?: unknown): boolean => {
    const writeThrough = (): boolean => Reflect.apply(original, stream, [chunk, encoding, callback]);
    if (isOver || !stream.isTTY || !isDrawing()) return writeThrough();
    try {
      tell(keepText(keep, typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")));
    } catch {
      // unread-failure: a screen that takes no notice leaves the terminal as the one place to write to
      return writeThrough();
    }
    const done = typeof encoding === "function" ? encoding : callback;
    if (typeof done === "function") process.nextTick(done);
    return true;
  }) as typeof stream.write;
  stream.write = guarded;
  return () => {
    isOver = true;
    // Somebody who took the writes after this one still counts on it, and gets them written through.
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

/** The guard of the session that runs in this process, one at a time. Pi's footer names the log once it holds something. */
export function createScreenStderr(
  path: string,
  { stderr, stdin }: Readonly<{ stderr: StderrStream; stdin: Pick<NodeJS.ReadStream, "isRaw"> }> = process,
): Readonly<{ start: (ui: Pick<ExtensionUIContext, "notify" | "setStatus">) => void; end: () => void }> {
  let end = (): void => {};
  return {
    start: (ui) => {
      end();
      end = keepStderrOffScreen({
        stream: stderr,
        isDrawing: () => stdin.isRaw === true,
        keep: (text) => appendToLog(path, text),
        tell: (became) => became.kind === "kept"
          ? ui.setStatus("loom-stderr", `loom log: ${path}`)
          : ui.notify(`${became.text.trimEnd()}\n(not in ${path}: ${became.why})`, "warning"),
      });
    },
    end: () => end(),
  };
}
