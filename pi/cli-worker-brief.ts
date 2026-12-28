/**
 * What a CLI worker is given to judge an engine-issued request.
 *
 * An issued task names its Context Packet in the run directory, and some roles
 * read it with a shell command. A CLI worker has neither: it reads files below
 * the folders it was started with and nothing else. So the packet is copied into
 * one of those, in the run directory's own layout, and the prompt names each copy.
 * Which requests that is enough for is decided in `core/cli-worker-request.ts`.
 *
 * Nor can it reach another repository, an earlier revision or a file its copy
 * leaves out. A verifier that cannot see the code it judges would vote that
 * nothing proves the finding, so a request about source the worker is not shown
 * is refused. An architecture judge is not such a request: the candidates it
 * ranks are in its packet, and they name files that are yet to be written.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { citedFiles, unseenCitation } from "../engine/src/core/cited-source";
import type { ContextDigest } from "../engine/src/core/orchestration-contract";
import type { IssuedCliTaskIdentity } from "../engine/src/core/cli-worker-request";
import { parseBriefAudit, VERIFICATION_BRIEF_SECTION } from "../engine/src/core/security-verification";
import { PANEL_JUDGE_BRIEF_SECTION } from "../engine/src/core/panel-judging";
import { parseIssuedContextPath, parseIssuedPanelViewPath } from "../engine/src/core/spawn-task-text";
import { parseContextPacket } from "../engine/src/orchestration/context-packets";
import { STANDALONE_PANEL_VIEW_MAX_BYTES } from "../engine/src/orchestration/standalone-panel-context";
import { changedPathsSince, repositoryContext } from "../engine/src/utils/git";
import { readRunBytesNoFollow } from "../engine/src/utils/no-follow-fs";
import {
  CONTEXT_PACKET_BOUNDS,
  CONTEXT_SECTION_BLOBS,
  readStoredContextPacketFile,
} from "../engine/src/orchestration/stored-context-packets";

/** One packet section, as a file the worker can read. */
type BriefSection = Readonly<{ label: string; path: string }>;

export type CliWorkerBrief = Readonly<{
  packetPath: string;
  sections: readonly BriefSection[];
  /** The readable view a successor panel judges from; null for every other request. */
  viewPath: string | null;
}>;

const briefDirectory = (folder: string, digest: ContextDigest): string => join(folder, `.loom-brief-${digest.slice(0, 16)}`);

/** What a worker sees of the repository around `cwd`: the repository itself, or the root of a copy of it. */
export type WorkerSight = Readonly<{ cwd: string; copy: string | null }>;

/** Why the files below `root` are not the source a verification brief is about, or null when they are. */
function otherThanAudited(briefText: string, root: string): string | null {
  const audit = parseBriefAudit(briefText);
  if (!audit.ok) return audit.error;
  const { target, commit } = audit.value;
  const audited = repositoryContext(target);
  if (!audited.ok) return audited.error;
  if (root !== audited.root) return `the audit is about ${audited.root}, and this worker sees only ${root}`;
  const changed = changedPathsSince(root, commit);
  return changed.length === 0 ? null : `the audit is about commit ${commit}, and ${changed.length} files in ${root} differ from it, such as ${changed[0]}`;
}

type SectionText = Readonly<{ label: string; text: string }>;

/** Why the worker is not shown the source the packet's findings are about, or null when it is. */
function unseenSource(sections: readonly SectionText[], { cwd, copy }: WorkerSight): string | null {
  const repository = repositoryContext(cwd);
  if (!repository.ok) return repository.error;
  const { root } = repository;
  if (sections.some(({ label }) => label === PANEL_JUDGE_BRIEF_SECTION)) return null;
  const brief = sections.find(({ label }) => label === VERIFICATION_BRIEF_SECTION);
  const other = brief === undefined ? null : otherThanAudited(brief.text, root);
  return other ?? unseenCitation(sections.flatMap(({ text }) => citedFiles(text)), {
    inRepository: (path) => existsSync(join(root, path)),
    shown: (path) => existsSync(join(copy ?? root, path)),
  });
}

/**
 * Copy the Context Packet an issued task names into `folder`. Throws when the
 * packet cannot be read, is not the one the task's digest names, or is about
 * source `sight` does not show: a worker without its brief or its source would
 * still answer.
 */
export function deliverCliWorkerBrief(folder: string, sight: WorkerSight, task: string, identity: IssuedCliTaskIdentity): CliWorkerBrief {
  const unavailable = (detail: string): Error => new Error(`Cannot give the worker its brief: ${detail}`);
  const source = parseIssuedContextPath(task, identity);
  if (!source.ok) throw unavailable(source.error);
  const stored = readStoredContextPacketFile(source.value, CONTEXT_PACKET_BOUNDS);
  if (!stored.ok) throw unavailable(stored.error);
  const packet = parseContextPacket(stored.value.record);
  if (!packet.ok) throw unavailable(packet.error.message);
  if (packet.value.digest !== identity.contextDigest) throw unavailable("the packet is not the one the task's digest names");

  const packetSections = [...packet.value.fixedContext, ...packet.value.variableContext];
  const view = parseIssuedPanelViewPath(task, identity);
  if (!view.ok) throw unavailable(view.error);
  // A panel view brings the source it is about with it.
  const unseen = view.value === null ? unseenSource(packetSections.map(({ label, bytes }) => ({ label, text: Buffer.from(bytes).toString("utf8") })), sight) : null;
  if (unseen !== null) throw unavailable(unseen);

  const root = briefDirectory(folder, identity.contextDigest);
  // Not recursive: a path of the repository already there must not be taken for the brief.
  for (const directory of [root, join(root, "contexts"), join(root, CONTEXT_SECTION_BLOBS)]) mkdirSync(directory);
  const packetPath = join(root, "contexts", `${identity.contextDigest}.json`);
  writeFileSync(packetPath, stored.value.fileBytes);
  const sections = packetSections.map(({ label, digest, bytes }) => {
    const path = join(root, CONTEXT_SECTION_BLOBS, digest);
    writeFileSync(path, Uint8Array.from(bytes));
    return Object.freeze({ label, path });
  });
  return Object.freeze({ packetPath, sections: Object.freeze(sections), viewPath: view.value === null ? null : copyPanelView(view.value, root) });
}

/** Copy a successor panel's view beside its packet. Loom proves the original against the packet when it issues the task and again when it takes the answer. */
function copyPanelView(source: string, root: string): string {
  const path = join(root, "panel-view.md");
  writeFileSync(path, readRunBytesNoFollow(source, STANDALONE_PANEL_VIEW_MAX_BYTES));
  return path;
}

/** What the prompt says about the brief: every copied path, and which of the task's instructions it replaces. */
export function cliWorkerBriefText(brief: CliWorkerBrief): string {
  return "Loom copied the Context Packet of this request for you. Read these files FIRST, in full, " +
    "wherever your role or task names LOOM_CONTEXT_PATH, a section of the packet, or a command that reads one. If one cannot be read, say so and stop.\n" +
    `- packet: ${brief.packetPath}\n` +
    brief.sections.map(({ label, path }) => `- section ${label}: ${path}\n`).join("") +
    (brief.viewPath === null ? "" : `Your task names LOOM_CONTEXT_VIEW_PATH. Read this copy of it instead, to its end; it stands in for the packet and its sections:\n- view: ${brief.viewPath}\n`);
}
