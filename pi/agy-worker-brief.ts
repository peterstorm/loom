/**
 * What an agy worker is given to judge an engine-issued request.
 *
 * An issued task names its Context Packet in the run directory, and some roles
 * read it with a shell command. An agy worker has neither: it reads files of
 * its disposable worktree and nothing else. So the packet is copied into that
 * worktree, in the run directory's own layout, and the prompt names each copy.
 *
 * `agyRequestOf` is the one rule for which requests that is enough for. The
 * spawn lifecycle asks it before any attempt is claimed, and delivery again. The brief
 * also carries the schema agy holds the final answer to: the real agy put a
 * correct verdict in a code fence, and the run refused it (loom#438).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ContextDigest } from "../engine/src/core/orchestration-contract";
import type { LoomAgentName } from "../engine/src/core/model-profiles";
import { REFUTATION_VERDICT_SCHEMA_V1 } from "../engine/src/core/review-panel";
import { SECURITY_VERIFIER_ROLE } from "../engine/src/core/security-adjudication";
import { VERIFICATION_RESULT_JSON_SCHEMA } from "../engine/src/core/security-verification";
import {
  namesPanelView,
  parseIssuedContextPath,
  parseIssuedTaskIdentity,
} from "../engine/src/core/spawn-task-text";
import { parseContextPacket } from "../engine/src/orchestration/context-packets";
import {
  CONTEXT_PACKET_BOUNDS,
  CONTEXT_SECTION_BLOBS,
  readStoredContextPacketFile,
} from "../engine/src/orchestration/stored-context-packets";

/**
 * The JSON Schema of the answer, for each role whose issued request is settled
 * by the final answer alone. Every other role owes reads, or an emission call,
 * that agy cannot prove.
 */
const ANSWER_SCHEMAS: ReadonlyMap<LoomAgentName, string> = new Map<LoomAgentName, string>([
  ["review-verifier-agent", REFUTATION_VERDICT_SCHEMA_V1],
  [SECURITY_VERIFIER_ROLE, VERIFICATION_RESULT_JSON_SCHEMA],
]);

type IssuedTaskIdentity = Extract<ReturnType<typeof parseIssuedTaskIdentity>, { contextDigest: ContextDigest }>;

/** What a task asks of an agy worker: no issued request, one it cannot do, or one whose answer must fit `answerSchema`. */
type AgyRequest =
  | Readonly<{ kind: "unbound" }>
  | Readonly<{ kind: "refused"; reason: string }>
  | Readonly<{ kind: "issued"; identity: IssuedTaskIdentity; answerSchema: string }>;

function agyRequestOf(agent: LoomAgentName, task: string): AgyRequest {
  const identity = parseIssuedTaskIdentity(task);
  if (identity.kind === "unbound") return { kind: "unbound" };
  if (identity.kind === "malformed") return { kind: "refused", reason: `loom_agy_worker refuses this task: ${identity.reason}` };
  const refused = (reason: string): AgyRequest =>
    ({ kind: "refused", reason: `loom_agy_worker cannot do issued request ${identity.requestId}: ${reason}; use subagent.` });
  const answerSchema = ANSWER_SCHEMAS.get(agent);
  if (answerSchema === undefined) return refused(`it returns only a final answer, and ${agent} must also prove what it read`);
  return namesPanelView(task)
    ? refused("this panel reads a view of the predecessor run, which an agy worker is not given")
    : { kind: "issued", identity, answerSchema };
}

/** Why an agy worker cannot do this spawn's issued request, or null when it can, or when the task carries no request. */
export function agyWorkerRequestRefusal(agent: LoomAgentName, task: string): string | null {
  const request = agyRequestOf(agent, task);
  return request.kind === "refused" ? request.reason : null;
}

/** One packet section, as a file the worker can read. */
type BriefSection = Readonly<{ label: string; path: string }>;

export type AgyWorkerBrief = Readonly<{ packetPath: string; sections: readonly BriefSection[]; answerSchema: string }>;

const briefDirectory = (worktreeRoot: string, digest: ContextDigest): string => join(worktreeRoot, `.loom-brief-${digest.slice(0, 16)}`);

/**
 * Copy the Context Packet an issued task names into the worktree. Null when
 * the task carries no request. Throws when an agy worker cannot do the request,
 * or the packet cannot be read or is not the one the task's digest names: a
 * worker without its brief would still answer.
 */
export function deliverAgyWorkerBrief(worktreeRoot: string, agent: LoomAgentName, task: string): AgyWorkerBrief | null {
  const request = agyRequestOf(agent, task);
  if (request.kind === "unbound") return null;
  if (request.kind === "refused") throw new Error(request.reason);
  const { identity, answerSchema } = request;
  const unavailable = (detail: string): Error => new Error(`Cannot give the agy worker its brief: ${detail}`);
  const source = parseIssuedContextPath(task, identity);
  if (!source.ok) throw unavailable(source.error);
  const stored = readStoredContextPacketFile(source.value, CONTEXT_PACKET_BOUNDS);
  if (!stored.ok) throw unavailable(stored.error);
  const packet = parseContextPacket(stored.value.record);
  if (!packet.ok) throw unavailable(packet.error.message);
  if (packet.value.digest !== identity.contextDigest) throw unavailable("the packet is not the one the task's digest names");

  const root = briefDirectory(worktreeRoot, identity.contextDigest);
  // Not recursive: a path of the repository already there must not be taken for the brief.
  for (const directory of [root, join(root, "contexts"), join(root, CONTEXT_SECTION_BLOBS)]) mkdirSync(directory);
  const packetPath = join(root, "contexts", `${identity.contextDigest}.json`);
  writeFileSync(packetPath, stored.value.fileBytes);
  const sections = [...packet.value.fixedContext, ...packet.value.variableContext].map(({ label, digest, bytes }) => {
    const path = join(root, CONTEXT_SECTION_BLOBS, digest);
    writeFileSync(path, Uint8Array.from(bytes));
    return Object.freeze({ label, path });
  });
  return Object.freeze({ packetPath, sections: Object.freeze(sections), answerSchema });
}

/** What the prompt says about the brief: every copied path, and which of the task's instructions it replaces. */
export function agyWorkerBriefText(brief: AgyWorkerBrief): string {
  return "Loom copied the Context Packet of this request into the worktree. Read these files FIRST, in full, " +
    "wherever your role or task names LOOM_CONTEXT_PATH, a section of the packet, or a command that reads one. If one cannot be read, say so and stop.\n" +
    `- packet: ${brief.packetPath}\n` +
    brief.sections.map(({ label, path }) => `- section ${label}: ${path}\n`).join("");
}
