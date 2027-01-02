/**
 * Durable per-child spawn metadata sidecars for Antigravity CLI (`agy`) subagents
 * (ADR-0233).
 *
 * When a parent `agy` session launches a subagent via `invoke_subagent`, Parent
 * `PostToolUse` learns the child's `conversationId` and writes one atomic
 * sidecar under `subagentDir()`:
 *   `<sidecarKey(rootConversationId)>.<sidecarKey(childConversationId)>.agy-spawn.json`
 *
 * All filesystem operations are anchored through `no-follow-fs` after resolving
 * the base directory (`ensureResolvedBaseDirectory` / `resolveBaseDirectory`) so
 * macOS `/tmp -> /private/tmp` works cleanly while symlinks, FIFOs, and oversize
 * files inside `subagentDir()` fail closed.
 */

import { join } from "node:path";
import { subagentDir } from "../config";
import { parseAgentName } from "../core/model-profiles";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import { isRecord } from "../core/plain-record";
import { AGY_SPAWN_SUFFIX, sidecarKey } from "../machine/evidence";
import { describeCause } from "../utils/describe-cause";
import {
  closeAnchorGuarded,
  ensureResolvedBaseDirectory,
  openDirectoryNoFollow,
  readDirectoryFileNoFollow,
  removeDirectoryFileNoFollow,
  resolveBaseDirectory,
  writeDirectoryFileAtomicModeNoFollow,
  type AnchoredDirectory,
} from "../utils/no-follow-fs";

/** Hard read cap for one child spawn sidecar (4 MiB — large briefs fit comfortably while preventing OOM). */
export const MAX_AGY_SIDECAR_BYTES = 4_194_304;

export type AgyChildStartState = "pending" | "ready" | "failed";

export type AgySpawnSidecar = Readonly<{
  schemaVersion: 1;
  rootConversationId: string;
  childConversationId: string;
  agentType: string;
  isLoomAgent: boolean;
  prompt: string;
  model: string | null;
  workspace: string | null;
  createdAtMs: number;
  startState: AgyChildStartState;
  startError: string | null;
}>;

export function agySpawnSidecarLeaf(rootConversationId: string, childConversationId: string): string {
  return `${sidecarKey(rootConversationId)}.${sidecarKey(childConversationId)}${AGY_SPAWN_SUFFIX}`;
}

export function agySpawnSidecarPath(
  rootConversationId: string,
  childConversationId: string,
  directory: string = subagentDir(),
): string {
  return join(directory, agySpawnSidecarLeaf(rootConversationId, childConversationId));
}

const isStartState = (value: unknown): value is AgyChildStartState =>
  value === "pending" || value === "ready" || value === "failed";

function parseAgySpawnSidecar(
  raw: unknown,
  expectedRoot: string,
  expectedChild: string,
): DomainResult<AgySpawnSidecar, string> {
  if (!isRecord(raw) || raw.schemaVersion !== 1) return failure("malformed agy spawn sidecar");
  if (
    typeof raw.rootConversationId !== "string" || raw.rootConversationId === "" ||
    typeof raw.childConversationId !== "string" || raw.childConversationId === "" ||
    typeof raw.agentType !== "string" ||
    typeof raw.isLoomAgent !== "boolean" ||
    typeof raw.prompt !== "string" ||
    (raw.model !== null && typeof raw.model !== "string") ||
    (raw.workspace !== null && typeof raw.workspace !== "string") ||
    typeof raw.createdAtMs !== "number" || !Number.isFinite(raw.createdAtMs) ||
    !isStartState(raw.startState) ||
    (raw.startError !== null && typeof raw.startError !== "string")
  ) {
    return failure("agy spawn sidecar violates its field contract");
  }
  if (raw.rootConversationId !== expectedRoot || raw.childConversationId !== expectedChild) {
    return failure("agy spawn sidecar conversation identity mismatch");
  }
  if (raw.isLoomAgent) {
    const parsedAgent = parseAgentName(raw.agentType);
    if (!parsedAgent.ok || parsedAgent.value !== raw.agentType) {
      return failure(`agy spawn sidecar names unknown Loom agent ${JSON.stringify(raw.agentType)}`);
    }
  }
  return success(Object.freeze({
    schemaVersion: 1 as const,
    rootConversationId: raw.rootConversationId,
    childConversationId: raw.childConversationId,
    agentType: raw.agentType,
    isLoomAgent: raw.isLoomAgent,
    prompt: raw.prompt,
    model: raw.model,
    workspace: raw.workspace,
    createdAtMs: raw.createdAtMs,
    startState: raw.startState,
    startError: raw.startError,
  }));
}

type AnchoredOutcome<T> =
  | Readonly<{ kind: "returned"; value: T }>
  | Readonly<{ kind: "threw"; error: unknown }>;

function withAnchoredSidecarDir<T>(base: string, operation: string, use: (anchor: AnchoredDirectory) => T): T {
  const anchor = openDirectoryNoFollow(base);
  let outcome: AnchoredOutcome<T>;
  try {
    outcome = { kind: "returned", value: use(anchor) };
  } catch (error) {
    outcome = { kind: "threw", error };
  }
  const closeError = closeAnchorGuarded(anchor, outcome.kind === "threw" ? outcome.error : null, operation);
  if (closeError !== null) throw closeError;
  if (outcome.kind === "threw") throw outcome.error;
  return outcome.value;
}

/** Atomically write or replace one child spawn sidecar using anchored no-follow I/O. */
export function writeAgySpawnSidecar(
  sidecar: AgySpawnSidecar,
  directory: string = subagentDir(),
): DomainResult<string, string> {
  const leaf = agySpawnSidecarLeaf(sidecar.rootConversationId, sidecar.childConversationId);
  try {
    const base = ensureResolvedBaseDirectory(directory);
    withAnchoredSidecarDir(base, `write of ${leaf}`, (anchor) => {
      writeDirectoryFileAtomicModeNoFollow(anchor, leaf, `${JSON.stringify(sidecar)}\n`, 0o600);
    });
    return success(join(base, leaf));
  } catch (error) {
    return failure(`cannot write agy spawn sidecar ${join(directory, leaf)}: ${describeCause(error)}`);
  }
}

export type AgySpawnSidecarLookup =
  | Readonly<{ kind: "found"; sidecar: AgySpawnSidecar }>
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

/** Read one child spawn sidecar with anchored O_NOFOLLOW | O_NONBLOCK and size cap. */
export function readAgySpawnSidecar(
  rootConversationId: string,
  childConversationId: string,
  directory: string = subagentDir(),
): AgySpawnSidecarLookup {
  const leaf = agySpawnSidecarLeaf(rootConversationId, childConversationId);
  let text: string;
  try {
    const base = resolveBaseDirectory(directory);
    text = withAnchoredSidecarDir(base, `read of ${leaf}`, (anchor) =>
      readDirectoryFileNoFollow(anchor, leaf, MAX_AGY_SIDECAR_BYTES).toString("utf8"),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    return { kind: "unreadable", reason: `cannot read agy spawn sidecar ${join(directory, leaf)}: ${describeCause(error)}` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { kind: "unreadable", reason: `invalid JSON in agy spawn sidecar ${leaf}: ${describeCause(error)}` };
  }
  const parsed = parseAgySpawnSidecar(raw, rootConversationId, childConversationId);
  return parsed.ok
    ? { kind: "found", sidecar: parsed.value }
    : { kind: "unreadable", reason: `${leaf}: ${parsed.error}` };
}

/** Wait briefly for Parent `PostToolUse(invoke_subagent)` to publish the child's spawn sidecar. */
export async function waitForAgySpawnSidecar(
  rootConversationId: string,
  childConversationId: string,
  directory: string = subagentDir(),
  timeoutMs = 3_000,
  intervalMs = 25,
): Promise<AgySpawnSidecarLookup> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const lookup = readAgySpawnSidecar(rootConversationId, childConversationId, directory);
    if (lookup.kind !== "absent" || Date.now() >= deadline) return lookup;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** Mark an existing sidecar initialized (`startState: "ready"`) once SessionStart bindings succeed. */
export function markAgyStartReady(
  sidecar: AgySpawnSidecar,
  directory: string = subagentDir(),
): DomainResult<string, string> {
  return writeAgySpawnSidecar(Object.freeze({ ...sidecar, startState: "ready" as const, startError: null }), directory);
}

/** Record a SessionStart failure on an existing sidecar so Child PreInvocation and PreToolUse fail closed. */
export function recordAgyStartError(
  sidecar: AgySpawnSidecar,
  startError: string,
  directory: string = subagentDir(),
): DomainResult<string, string> {
  return writeAgySpawnSidecar(Object.freeze({ ...sidecar, startState: "failed" as const, startError }), directory);
}

/** Remove one child spawn sidecar after Child Stop settles (anchored no-follow). */
export function removeAgySpawnSidecar(
  rootConversationId: string,
  childConversationId: string,
  directory: string = subagentDir(),
): void {
  const leaf = agySpawnSidecarLeaf(rootConversationId, childConversationId);
  try {
    const base = resolveBaseDirectory(directory);
    withAnchoredSidecarDir(base, `remove of ${leaf}`, (anchor) => {
      removeDirectoryFileNoFollow(anchor, leaf);
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      process.stderr.write(`loom(agy): cannot remove spawn sidecar ${leaf}: ${describeCause(error)}\n`);
    }
  }
}
