/**
 * The shell both Context Packet reader scripts share: read the packet file a
 * command names, and turn a read into what the script prints. Whose fault a
 * refused read is, and what the agent is told, is `core/context-read-refusal`.
 */
import { existsSync } from "node:fs";
import { contextReadRefusalLine, missingPacketPath, refuseRead, type ContextReadRefusal } from "../core/context-read-refusal";
import type { DomainResult } from "../core/orchestration-contract";
import { safeIoCause } from "../core/safe-io-cause";
import { readStoredContextPacketFile, type StoredPacketBounds } from "./stored-context-packets";

/**
 * The stored record a reader command names. A path that names nothing is the
 * command's fault, and the refusal says which part of it is missing.
 */
export function readCommandPacket(packetPath: string, bounds: StoredPacketBounds): DomainResult<unknown, ContextReadRefusal> {
  const stored = readStoredContextPacketFile(packetPath, bounds);
  if (stored.ok) return { ok: true, value: stored.value.record };
  const missing = missingPacketPath(packetPath, existsSync);
  return missing === null ? refuseRead("packet", stored.error) : { ok: false, error: missing };
}

/** What one reader command prints: the text it read, or the one line of its refusal. */
export type ReaderOutput = Readonly<{ stream: "stdout" | "stderr"; text: string; exitCode: 0 | 1 }>;

export function readerOutput(subject: string, read: () => DomainResult<string, ContextReadRefusal>): ReaderOutput {
  const result = attempted(read);
  return result.ok
    ? Object.freeze({ stream: "stdout", text: `${result.value}\n`, exitCode: 0 })
    : Object.freeze({ stream: "stderr", text: contextReadRefusalLine(subject, result.error), exitCode: 1 });
}

function attempted(read: () => DomainResult<string, ContextReadRefusal>): DomainResult<string, ContextReadRefusal> {
  try {
    return read();
  } catch (cause) {
    return refuseRead("packet", `it could not be read (${safeIoCause(cause)})`);
  }
}

/** Print a reader's output and set the exit code of the process. */
export function printReaderOutput({ stream, text, exitCode }: ReaderOutput): void {
  process[stream].write(text);
  process.exitCode = exitCode;
}
