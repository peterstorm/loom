/**
 * The shell both Context Packet reader scripts share: read the packet file a
 * command names, and turn a read into what the script prints. Whose fault a
 * refused read is, and what the agent is told, is `core/context-read-refusal`.
 */
import { lstatSync } from "node:fs";
import { contextReadRefusalLine, missingPacketPath, refuseRead, type ContextRead } from "../core/context-read-refusal";
import { safeIoCause } from "../core/safe-io-cause";
import { readStoredContextPacketFile, type StoredPacketBounds } from "./stored-context-packets";

/** Whether something is at `path`. Only its absence counts as missing: a path that may not be looked at is there. */
function isPresent(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (cause) {
    return !["ENOENT", "ENOTDIR"].includes(safeIoCause(cause));
  }
}

/**
 * The stored record a reader command names. A path that names nothing is the
 * command's fault, and the refusal says which part of it is missing.
 */
export function readCommandPacket(packetPath: string, bounds: StoredPacketBounds): ContextRead<unknown> {
  const stored = readStoredContextPacketFile(packetPath, bounds);
  if (stored.ok) return { ok: true, value: stored.value.record };
  const missing = missingPacketPath(packetPath, isPresent);
  return missing === null ? refuseRead("packet", stored.error) : { ok: false, error: missing };
}

/** What one reader command prints: the text it read, or the one line of its refusal. */
export type ReaderOutput =
  | Readonly<{ stream: "stdout"; text: string; exitCode: 0 }>
  | Readonly<{ stream: "stderr"; text: string; exitCode: 1 }>;

export function readerOutput(subject: string, read: () => ContextRead<string>): ReaderOutput {
  const result = attempted(read);
  return result.ok
    ? Object.freeze({ stream: "stdout", text: `${result.value}\n`, exitCode: 0 })
    : Object.freeze({ stream: "stderr", text: contextReadRefusalLine(subject, result.error), exitCode: 1 });
}

function attempted(read: () => ContextRead<string>): ContextRead<string> {
  try {
    return read();
  } catch (cause) {
    return refuseRead("packet", `it could not be read (${safeIoCause(cause)})`);
  }
}

type Printed = Readonly<{ write: (text: string) => unknown }>;
/** The part of a process that a reader's output reaches. */
export type ReaderProcess = { readonly stdout: Printed; readonly stderr: Printed; exitCode?: number | string | null };

/** Print a reader's output and set the exit code of the process. */
export function printReaderOutput({ stream, text, exitCode }: ReaderOutput, to: ReaderProcess = process): void {
  to[stream].write(text);
  to.exitCode = exitCode;
}
