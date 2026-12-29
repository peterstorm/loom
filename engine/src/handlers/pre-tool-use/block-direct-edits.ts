/**
 * Block Edit/Write/MultiEdit from the MAIN agent during loom orchestration.
 * IMPLEMENTATION subagent Edit/Write is allowed — detected via the configured
 * subagent directory (`LOOM_SUBAGENT_DIR`, default `/tmp/claude-subagents`).
 * Being on the active roster is NOT itself a write grant, and another Agent's
 * row grants nothing: `shouldBlockDirectEdit` judges the CALLING subagent by its
 * own row — an implementation role by its binding, a phase agent or panel
 * writer inside its role's artifact roots (`artifactWriteRoots`: spec and plan
 * dirs, plus the lint-rule dirs for architecture). The main agent, review
 * agents, judges, verifiers and decompose stay read-only whoever is running.
 *
 * Claude Code wrapper — delegates the DECISION to core/ and owns the I/O the
 * decision needs: the roster read, the calling implementation Agent's exact
 * attempt binding (an implementation role writes only once BOUND), and
 * canonicalizing the target path (realpath) and observing the resolved root of
 * the graph's project, so the core compares symlink-free absolute paths, and
 * resolving the orchestrated repository (the canonical root of the repository
 * owning each TaskGraph that armed the session, plus Loom's canonical protected
 * directories) so core can let writes outside all of them through. Pi reuses
 * the same resolvers, supplying its session TaskGraph pointer through
 * `SessionGraphPointerSource`.
 */

import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { match } from "ts-pattern";
import type { HookHandler, PreToolUseInput } from "../../types";
import {
  shouldBlockDirectEdit,
  type CallerAttempt,
  type CallerWriteMode,
  UNRESOLVED,
  unresolvedTargets,
  type ActiveRosterProbe,
  type ArtifactWriteRequest,
  type AttemptWriteTree,
  type EditSite,
  type EditTargets,
  type OrchestratedRepository,
} from "../../core/block-direct-edits";
import { nonEmpty } from "../../core/acceptance-contract/kernel";
import type { ImplementationBinding } from "../../core/implementation-binding";
import { observeAttemptWriteTree } from "../../orchestration/attempt-code-root";
import { StateManager } from "../../state-manager";
import { callerWriteModeOf, type TaskGraphSource } from "../attestation-mode";
import { governingTaskGraph, observeTaskGraphProjectBoundary, protectedDirs, subagentDir, pathExistsFailClosed } from "../../config";
import { observeGraphProject } from "../../orchestration/graph-project";
import { readActiveAgentRoles, type ActiveAgent } from "../../machine/ledger";
import { parseCanonicalTaskGraphPointer } from "../../machine/task-graph-pointer";
import {
  parseReportedAgentId,
  parseSessionId,
  TASK_GRAPH_POINTER_SUFFIX,
  type SessionId,
} from "../../machine/evidence";
import { describeCause } from "../../utils/describe-cause";
import type { ResolvedBaseDirectory } from "../../utils/no-follow-fs";
import { failClosedGuard } from "./pre-tool-use-input";
import { ensureReadyImplementationBinding } from "../implementation-binding";

/** The session's `.active` roster: its entries, null when the session has none, or why it could not be read. */
type ActiveRosterObservation =
  | Readonly<{ kind: "read"; roster: readonly ActiveAgent[] | null }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

function observeActiveRoster(sessionId: SessionId): ActiveRosterObservation {
  const activeFile = `${subagentDir()}/${sessionId}.active`;
  try {
    return { kind: "read", roster: statSync(activeFile).size === 0 ? null : readActiveAgentRoles(sessionId) };
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "read", roster: null }
      : { kind: "unreadable", reason: `cannot check ${activeFile}: ${describeCause(e)}` };
  }
}

/**
 * Adapter for core's `ActiveRosterProbe`: the session's `.active` roster, or
 * `null` when no active subagent can be proven.
 *
 * `null` covers BOTH an absent roster and an unreadable one — neither proves a
 * subagent is running, and the gate fails closed on that answer. The failure is
 * announced rather than swallowed: silence here would make a permissions or
 * race problem indistinguishable from "no subagent active".
 *
 * `sessionId` is already the BRANDED SessionId — core parses it before calling
 * the port — so the interpolation below is path-safe by construction, the same
 * guarantee `ledger.ts`'s `sessionScopedPath` provides.
 */
export const activeRosterProbe: ActiveRosterProbe = (sessionId) => {
  const observed = observeActiveRoster(sessionId);
  if (observed.kind === "read") return observed.roster;
  process.stderr.write(`block-direct-edits: ${observed.reason} — falling through to block\n`);
  return null;
};

/**
 * Symlink-safe canonical form of an absolute path that may not exist yet: the
 * realpath of its nearest existing ancestor with the missing remainder
 * re-appended. `null` when it cannot be proven — a dangling symlink (a write
 * would follow it wherever it points), or any error other than ENOENT.
 */
export function canonicalWritePath(absolute: string): string | null {
  try {
    return realpathSync(absolute);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return null;
    if (isDanglingSymlink(absolute)) return null;
    const parent = dirname(absolute);
    if (parent === absolute) return null;
    const canonicalParent = canonicalWritePath(parent);
    return canonicalParent === null ? null : join(canonicalParent, basename(absolute));
  }
}

const isDanglingSymlink = (path: string): boolean => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

const FILE_PATH_TOOLS: ReadonlySet<string> = new Set(["Edit", "Write", "MultiEdit"]);

/**
 * The orchestrated repository for core's `editPlacement`: the canonical root of
 * the repository owning each armed TaskGraph, by the engine's ONE boundary rule
 * (`observeTaskGraphProjectBoundary` — the Git working tree holding the State
 * File, else its documented `.claude/state` / `.pi/state` layout), so a
 * `LOOM_STATE_PATH` override is judged exactly like a discovered graph.
 *
 * It carries the canonical `protectedDirectories` too (the caller passes
 * config's `protectedDirs()`): each is canonicalised like a write target, through its
 * nearest existing ancestor, so a symlinked or not-yet-created subagent dir is
 * still compared by its real location.
 *
 * No armed graph answers `unresolved` silently — nothing failed. Every failure
 * that has a cause — a Git probe that cannot answer, a non-canonical layout, an
 * uncanonicalisable repository root or protected directory — answers
 * `unresolved` and is announced. Either way the guard stays on for every
 * target.
 */
export function orchestratedRepositoryOf(
  graphPaths: readonly string[],
  protectedDirectories: readonly [string, ...string[]],
): OrchestratedRepository {
  const roots: string[] = [];
  for (const graphPath of graphPaths) {
    let boundaryRoot: string;
    try {
      boundaryRoot = observeTaskGraphProjectBoundary(graphPath).root;
    } catch (e) {
      process.stderr.write(
        `block-direct-edits: cannot resolve the repository owning ${graphPath}: ${e instanceof Error ? e.message : String(e)} — guarding every target\n`,
      );
      return UNRESOLVED;
    }
    const root = canonicalWritePath(boundaryRoot);
    if (root === null) {
      process.stderr.write(`block-direct-edits: cannot canonicalize repository root ${boundaryRoot} — guarding every target\n`);
      return UNRESOLVED;
    }
    if (!roots.includes(root)) roots.push(root);
  }
  const resolved = nonEmpty(roots);
  if (resolved === null) return UNRESOLVED;
  const protectedRoots = canonicalProtectedRoots(protectedDirectories);
  return protectedRoots === null ? UNRESOLVED : Object.freeze({ kind: "resolved", roots: resolved, protectedRoots });
}

/** The canonical protected directories, or `null` (announced) when any cannot be canonicalised. */
function canonicalProtectedRoots(dirs: readonly [string, ...string[]]): readonly [string, ...string[]] | null {
  const canonical: string[] = [];
  for (const dir of dirs) {
    const root = canonicalWritePath(resolve(dir));
    if (root === null) {
      process.stderr.write(`block-direct-edits: cannot canonicalize protected directory ${dir} — guarding every target\n`);
      return null;
    }
    if (!canonical.includes(root)) canonical.push(root);
  }
  return nonEmpty(canonical);
}

/**
 * What a session's `<session>.task_graph` pointer says: no pointer, the
 * canonical TaskGraph it names, or `unreadable` — present but not provably
 * one canonical path, which leaves the repository unresolved.
 */
export type SessionGraphPointer =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "names"; graphPath: string }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

/**
 * Port: the TaskGraph pointer of one session. Pi arms a session through its
 * pointer too, so it supplies `sessionGraphPointerFile`; Claude Code arms only
 * on the cwd-resolved graph and supplies `noSessionGraphPointer`.
 */
export type SessionGraphPointerSource = (sessionId: SessionId) => SessionGraphPointer;

const NO_POINTER: SessionGraphPointer = Object.freeze({ kind: "absent" });

/** The pointer source of a harness that arms on no session pointer. */
export const noSessionGraphPointer: SessionGraphPointerSource = () => NO_POINTER;

/**
 * The pointer file under the subagent dir. Only a proven ENOENT is absent;
 * any other read failure, or bytes that are not one exact canonical absolute
 * path, are `unreadable`.
 */
export const sessionGraphPointerFile: SessionGraphPointerSource = (sessionId) => {
  const pointerPath = `${subagentDir()}/${sessionId}${TASK_GRAPH_POINTER_SUFFIX}`;
  let raw: string;
  try {
    raw = readFileSync(pointerPath, "utf-8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return NO_POINTER;
    return Object.freeze({ kind: "unreadable", reason: `cannot read ${pointerPath}: ${e instanceof Error ? e.message : String(e)}` });
  }
  const pointer = parseCanonicalTaskGraphPointer(raw);
  return pointer.ok
    ? Object.freeze({ kind: "names", graphPath: pointer.value })
    : Object.freeze({ kind: "unreadable", reason: `${pointerPath}: ${pointer.error}` });
};

/** What differs between harnesses when observing the graphs that armed a session. */
export type SessionGraphHarness = Readonly<{
  /** Fail-closed existence probe: only ENOENT answers false. */
  graphExists: (path: string) => boolean;
  sessionPointer: SessionGraphPointerSource;
  /** The harness's operator sink for a refusal that has a cause. */
  announce: (line: string) => void;
}>;

/** How a harness observes the TaskGraphs that armed one session. */
export type SessionGraphPorts = SessionGraphHarness & Readonly<{
  /** The session's cwd-resolved TaskGraph path: a Claude Code hook runs in the
   *  session's directory (`taskGraphPath()`), Pi may not (`sessionTaskGraphPath`). */
  taskGraph: string;
  protectedDirectories: readonly [string, ...string[]];
}>;

/**
 * The ONE rule both harnesses use for which graphs armed this session: the
 * cwd-resolved TaskGraph when it exists, plus the graph the session's pointer
 * names. Their repository roots and Loom's protected directories then resolve
 * through `orchestratedRepositoryOf`. An unreadable pointer answers
 * `unresolved`, announced through the harness's sink: the guard stays on for
 * every target.
 */
export function sessionOrchestratedRepository(
  sessionId: SessionId | null,
  ports: SessionGraphPorts,
): OrchestratedRepository {
  const pointer = sessionId === null ? NO_POINTER : ports.sessionPointer(sessionId);
  if (pointer.kind === "unreadable") {
    ports.announce(`cannot read the session TaskGraph pointer: ${pointer.reason} — guarding every target`);
    return UNRESOLVED;
  }
  const graphPaths = [
    ...(ports.graphExists(ports.taskGraph) ? [ports.taskGraph] : []),
    ...(pointer.kind === "names" ? [pointer.graphPath] : []),
  ];
  return orchestratedRepositoryOf(graphPaths, ports.protectedDirectories);
}

/**
 * `sessionOrchestratedRepository` over the live `protectedDirs()`, so each
 * harness names only what differs: its session's cwd-resolved TaskGraph, the
 * path its guard armed on, and its `SessionGraphHarness`.
 */
export const liveSessionRepository = (sessionId: SessionId | null, taskGraph: string, harness: SessionGraphHarness): OrchestratedRepository =>
  sessionOrchestratedRepository(sessionId, { ...harness, taskGraph, protectedDirectories: protectedDirs() });

/** Claude Code arms only on the cwd-resolved graph (`governingTaskGraph`). */
const CLAUDE_SESSION_GRAPHS: SessionGraphHarness = Object.freeze({
  graphExists: pathExistsFailClosed,
  sessionPointer: noSessionGraphPointer,
  announce: (line: string) => { process.stderr.write(`block-direct-edits: ${line}\n`); },
});

/** Canonical write targets resolved against `cwd`; one failure leaves all unresolved. */
export function canonicalEditTargets(paths: readonly string[], cwd: string): EditTargets {
  const canonical: string[] = [];
  for (const path of paths) {
    const target = canonicalWritePath(resolve(cwd, path));
    if (target === null) return unresolvedTargets(`cannot canonicalize write target ${path}`);
    canonical.push(target);
  }
  const resolved = nonEmpty(canonical);
  return resolved === null ? unresolvedTargets("the call names no write target") : Object.freeze({ kind: "resolved", paths: resolved });
}

/** The raw `file_path` a Claude Code file tool names, or `null`. */
const claudeFilePath = (input: PreToolUseInput): string | null => {
  const filePath = input.tool_input["file_path"];
  return FILE_PATH_TOOLS.has(input.tool_name) && typeof filePath === "string" && filePath !== "" ? filePath : null;
};

/**
 * Lazy site of one Claude Code write: the target, and the repository owning
 * `graph`, the one this hook armed on, with Loom's protected directories.
 */
const claudeEditSite = (input: PreToolUseInput, sessionId: SessionId | null, graph: string | null) => (): EditSite => {
  const filePath = claudeFilePath(input);
  return {
    repository: graph === null ? UNRESOLVED : liveSessionRepository(sessionId, graph, CLAUDE_SESSION_GRAPHS),
    targets: filePath === null
      ? unresolvedTargets("the call names no file_path")
      : canonicalEditTargets([filePath], input.cwd ?? process.cwd()),
  };
};

/**
 * The project of the graph that armed this hook, under which a phase agent's
 * artifacts lie, wherever the session was launched: `none` with no graph,
 * `unknown` when it cannot be told.
 */
export type ArmedProject =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "unknown"; reason: string }>
  | Readonly<{ kind: "root"; root: ResolvedBaseDirectory }>;

function armedProjectOf(graph: string | null): ArmedProject {
  if (graph === null) return { kind: "none" };
  const project = observeGraphProject(graph);
  return project.ok ? { kind: "root", root: project.value.root } : { kind: "unknown", reason: project.error };
}

/**
 * The root artifacts may be written under. An unknown project admits no
 * artifact write, and is announced: the refusal does not carry the reason.
 */
const artifactRoot = (project: ArmedProject): ResolvedBaseDirectory | null => match(project)
  .with({ kind: "none" }, () => null)
  .with({ kind: "unknown" }, ({ reason }) => {
    process.stderr.write(`block-direct-edits: ${reason} — no artifact-writer admission for this call\n`);
    return null;
  })
  .with({ kind: "root" }, ({ root }) => root)
  .exhaustive();

/** Who is writing what, for core. The caller is named on every call. */
export function artifactWriteRequest(input: PreToolUseInput, project: ArmedProject): ArtifactWriteRequest {
  const cwd = input.cwd ?? process.cwd();
  const filePath = claudeFilePath(input);
  const targetPath = filePath === null ? null : canonicalWritePath(resolve(cwd, filePath));
  return { callerAgentId: input.agent_id ?? null, targetPath, projectRoot: artifactRoot(project) };
}

/** The calling Agent and its attempted binding (`null` binding: not a rostered implementation Agent). */
export type CallerBinding = Readonly<{ callerId: string; binding: ImplementationBinding | null }>;

/**
 * The caller's own binding, attempted HERE, before the decision, inside the
 * same handler that decides — Claude runs separate PreToolUse hooks in
 * parallel, so no other hook's work can be relied on to have landed first. An
 * attempt with a worktree of its own is bound only once that is prepared.
 */
function callerBinding(
  input: PreToolUseInput,
  sessionId: SessionId,
  roster: readonly ActiveAgent[] | null,
): CallerBinding | null {
  const callerId = parseReportedAgentId(input.agent_id ?? "");
  return callerId === null
    ? null
    : { callerId, binding: ensureReadyImplementationBinding({ sessionId, agentId: callerId, roster, directory: input.cwd ?? process.cwd() }) };
}

/**
 * Adapter for core's `callerWriteMode` (ADR-0085): the caller's bound attempt
 * names its Task, whose mode the session's recorded TaskGraph answers (the
 * graph the attempt binding reads; `graphOf` is that resolver). A caller with
 * no bound attempt answers `undefined`.
 */
export const claudeCallerWriteMode = (
  sessionId: SessionId | null,
  caller: CallerBinding | null,
  graphOf: (sessionId: SessionId) => TaskGraphSource = (id) => () => StateManager.fromSession(id),
) => (): CallerWriteMode | undefined => {
  const binding = caller?.binding;
  if (sessionId === null || binding?.kind !== "bound") return undefined;
  return callerWriteModeOf(binding.authority.taskId, graphOf(sessionId), `session ${sessionId}`);
};

/** The worktree the caller's bound attempt works in; `undefined` for one that works in the main tree. */
const claudeAttemptTree = (sessionId: SessionId | null, caller: CallerBinding | null) => (): AttemptWriteTree | undefined => {
  const binding = caller?.binding;
  if (sessionId === null || binding?.kind !== "bound") return undefined;
  const graph = StateManager.fromSession(sessionId);
  return graph === null
    ? { kind: "unresolved", reason: `session ${sessionId} records no TaskGraph` }
    : observeAttemptWriteTree(graph, binding.authority.taskId);
};

/**
 * The attempt of the Claude Code caller of one hook call, read exactly as
 * this handler reads it for an edit: the caller's binding attempted here (the
 * idempotent `ensureReadyImplementationBinding`, since sibling hooks run in
 * parallel), then its Task's mode. The attesting Bash guard (ADR-0127) asks
 * this, so a Bash call and an edit of one attempt meet one decision: a
 * rostered implementation caller whose binding is pending or refused answers
 * `unbound`, and the guard fails closed on it as the edit guard does.
 * `undefined` when the call has no parseable session or its caller is no
 * rostered implementation Agent. A subagent whose session's roster cannot be
 * read may be one, so it answers `unbound` too.
 */
export function claudeHookCallerAttempt(input: PreToolUseInput): CallerAttempt | undefined {
  const sessionId = parseSessionId(input.session_id);
  if (sessionId === null) return undefined;
  const observed = observeActiveRoster(sessionId);
  if (observed.kind === "unreadable") {
    return parseReportedAgentId(input.agent_id ?? "") === null
      ? undefined
      : Object.freeze({ kind: "unbound", binding: Object.freeze({ kind: "pending", reason: observed.reason }) });
  }
  const caller = callerBinding(input, sessionId, observed.roster);
  const binding = caller?.binding ?? null;
  if (binding === null) return undefined;
  if (binding.kind !== "bound") return Object.freeze({ kind: "unbound", binding });
  const bound = claudeCallerWriteMode(sessionId, caller)();
  return bound === undefined ? undefined : Object.freeze({ kind: "bound", caller: bound });
}

// Malformed hook input on a guard route fails CLOSED: a crash would exit 1 —
// NON-blocking for PreToolUse — silently waving the edit past the guard.
const handler: HookHandler = failClosedGuard("block-direct-edits", (parsed) => {
  // One roster read feeds both the binding attempt and the decision. An
  // unparseable session id reaches core unchanged, which blocks on it.
  const sessionId = parseSessionId(parsed.session_id);
  const roster = sessionId === null ? null : activeRosterProbe(sessionId);
  const caller = sessionId === null ? null : callerBinding(parsed, sessionId, roster);
  // One graph arms the guard, places the edit and owns the artifacts.
  const graph = governingTaskGraph();
  return shouldBlockDirectEdit(
    parsed.tool_name,
    parsed.session_id,
    () => graph !== null,
    () => roster,
    {
      caller: { kind: "named", request: artifactWriteRequest(parsed, armedProjectOf(graph)), binding: caller?.binding ?? null },
      locateEdit: claudeEditSite(parsed, sessionId, graph),
      callerWriteMode: claudeCallerWriteMode(sessionId, caller),
      attemptTree: claudeAttemptTree(sessionId, caller),
    },
  );
});

export default handler;
