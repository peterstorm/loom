#!/usr/bin/env bun
/**
 * Decode one whole section of an issued Context Packet as UTF-8 text.
 *
 * Usage: bun read-context-section.ts --packet <absolute contexts/<digest>.json> --section <label>
 *        [--digest <the packet's digest>], as a command issued before ADR-0187 names it
 *
 * Read-only, for agents (spec-check) that consume small authority sections
 * whole rather than paging through the reviewer reader. Section bytes resolve
 * from the run's blob store and every section is re-hashed by the packet
 * parser; a packet that does not prove the digest its path or --digest names is refused.
 * The grammar is `parseContextSectionArguments` in `core/context-reader-arguments`,
 * the section `contextSectionText` in `core/context-packet-projection`, each
 * beside the paged reader's.
 */
import { contextSectionText } from "../engine/src/core/context-packet-projection";
import { parseContextSectionArguments } from "../engine/src/core/context-reader-arguments";
import type { ContextRead } from "../engine/src/core/context-read-refusal";
import { printReaderOutput, readCommandPacket, readerOutput } from "../engine/src/orchestration/context-reader-command";
import { CONTEXT_PACKET_BOUNDS } from "../engine/src/orchestration/stored-context-packets";

function read(args: readonly string[]): ContextRead<string> {
  const input = parseContextSectionArguments(args);
  if (!input.ok) return input;
  const packet = readCommandPacket(input.value.path, CONTEXT_PACKET_BOUNDS);
  return packet.ok ? contextSectionText(packet.value, input.value) : packet;
}

printReaderOutput(readerOutput("Context Packet section read", () => read(process.argv.slice(2))));
