#!/usr/bin/env bun
/**
 * Read-only projection. No Run handle, publication, mutable source or execution authority.
 *
 * The shell only reads the packet file the arguments name and prints the
 * bounded projection: the projection is `core/context-packet-projection`, and
 * the whole `--archive` path (predecessor expansion and its trust rules) is
 * `projectArchivedPredecessor` in `core/predecessor-archive`, with the stored
 * packet reader injected as its one published-packet port. A refusal is
 * `core/context-read-refusal`'s: it says whether the command, the selection or
 * the packet is at fault.
 */
import { parseContextProjectionArguments, projectContextPacket } from "../engine/src/core/context-packet-projection";
import { refuseRead, type ContextReadRefusal } from "../engine/src/core/context-read-refusal";
import { parsePredecessorArchiveArguments, projectArchivedPredecessor, type ResolvePublishedPacket } from "../engine/src/core/predecessor-archive";
import type { DomainResult } from "../engine/src/core/orchestration-contract";
import { printReaderOutput, readCommandPacket, readerOutput } from "../engine/src/orchestration/context-reader-command";
import { CONTEXT_PACKET_MAX_BYTES, openStoredContextPacketFile } from "../engine/src/orchestration/stored-context-packets";

// A retained archive expands to at most one stored Context Packet, whichever encoding retained it.
const ARCHIVE_BOUNDS = { expandedBytes: CONTEXT_PACKET_MAX_BYTES, encodedBytes: CONTEXT_PACKET_MAX_BYTES };
const OUTPUT_BOUND = 48 * 1024;

/** The production published-packet port: the exact file bytes, bounded by the
 *  reference's own length, and its run's blob lookup — never a decoded record. */
const resolveReference: ResolvePublishedPacket = (reference) =>
  openStoredContextPacketFile(reference.path, { file: reference.byteLength, section: CONTEXT_PACKET_MAX_BYTES });

function read(args: readonly string[]): DomainResult<string, ContextReadRefusal> {
  const split = parsePredecessorArchiveArguments(args);
  if (!split.ok) return split;
  const { regular, selection } = split.value;
  const input = parseContextProjectionArguments(regular);
  if (!input.ok) return input;
  // Existing reader ceiling is not a reviewer response or whole-Run budget.
  const ceiling = input.value.purpose === "standalone-successor" ? CONTEXT_PACKET_MAX_BYTES : 128 * 1024 * 1024;
  const packet = readCommandPacket(input.value.path, { file: ceiling, section: ceiling });
  if (!packet.ok) return packet;
  const projected = selection.kind === "none"
    ? projectContextPacket(packet.value, input.value)
    : projectArchivedPredecessor(packet.value, input.value, selection, { bounds: ARCHIVE_BOUNDS, resolveReference });
  if (!projected.ok) return projected;
  const output = JSON.stringify(projected.value);
  return Buffer.byteLength(output) > OUTPUT_BOUND
    ? refuseRead("selection", `the page exceeds the output bound of ${OUTPUT_BOUND} bytes; ask for less with --limit`)
    : { ok: true, value: output };
}

printReaderOutput(readerOutput("Context Packet read", () => read(process.argv.slice(2))));
