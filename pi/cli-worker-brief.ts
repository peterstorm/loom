/**
 * What a CLI worker is given to judge an engine-issued request.
 *
 * An issued task names its Context Packet in the run directory, and some roles
 * read it with a shell command. A CLI worker has neither: it reads files below
 * the folders it was started with and nothing else. So the packet is copied into
 * one of those, in the run directory's own layout, and the prompt names each copy.
 * Which requests that is enough for is decided in `core/cli-worker-request.ts`.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ContextDigest } from "../engine/src/core/orchestration-contract";
import type { IssuedCliTaskIdentity } from "../engine/src/core/cli-worker-request";
import { parseIssuedContextPath } from "../engine/src/core/spawn-task-text";
import { parseContextPacket } from "../engine/src/orchestration/context-packets";
import {
  CONTEXT_PACKET_BOUNDS,
  CONTEXT_SECTION_BLOBS,
  readStoredContextPacketFile,
} from "../engine/src/orchestration/stored-context-packets";

/** One packet section, as a file the worker can read. */
type BriefSection = Readonly<{ label: string; path: string }>;

export type CliWorkerBrief = Readonly<{ packetPath: string; sections: readonly BriefSection[] }>;

const briefDirectory = (folder: string, digest: ContextDigest): string => join(folder, `.loom-brief-${digest.slice(0, 16)}`);

/**
 * Copy the Context Packet an issued task names into `folder`. Throws when the
 * packet cannot be read or is not the one the task's digest names: a worker
 * without its brief would still answer.
 */
export function deliverCliWorkerBrief(folder: string, task: string, identity: IssuedCliTaskIdentity): CliWorkerBrief {
  const unavailable = (detail: string): Error => new Error(`Cannot give the worker its brief: ${detail}`);
  const source = parseIssuedContextPath(task, identity);
  if (!source.ok) throw unavailable(source.error);
  const stored = readStoredContextPacketFile(source.value, CONTEXT_PACKET_BOUNDS);
  if (!stored.ok) throw unavailable(stored.error);
  const packet = parseContextPacket(stored.value.record);
  if (!packet.ok) throw unavailable(packet.error.message);
  if (packet.value.digest !== identity.contextDigest) throw unavailable("the packet is not the one the task's digest names");

  const root = briefDirectory(folder, identity.contextDigest);
  // Not recursive: a path of the repository already there must not be taken for the brief.
  for (const directory of [root, join(root, "contexts"), join(root, CONTEXT_SECTION_BLOBS)]) mkdirSync(directory);
  const packetPath = join(root, "contexts", `${identity.contextDigest}.json`);
  writeFileSync(packetPath, stored.value.fileBytes);
  const sections = [...packet.value.fixedContext, ...packet.value.variableContext].map(({ label, digest, bytes }) => {
    const path = join(root, CONTEXT_SECTION_BLOBS, digest);
    writeFileSync(path, Uint8Array.from(bytes));
    return Object.freeze({ label, path });
  });
  return Object.freeze({ packetPath, sections: Object.freeze(sections) });
}

/** What the prompt says about the brief: every copied path, and which of the task's instructions it replaces. */
export function cliWorkerBriefText(brief: CliWorkerBrief): string {
  return "Loom copied the Context Packet of this request for you. Read these files FIRST, in full, " +
    "wherever your role or task names LOOM_CONTEXT_PATH, a section of the packet, or a command that reads one. If one cannot be read, say so and stop.\n" +
    `- packet: ${brief.packetPath}\n` +
    brief.sections.map(({ label, path }) => `- section ${label}: ${path}\n`).join("");
}
