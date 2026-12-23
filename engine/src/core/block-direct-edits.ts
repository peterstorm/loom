/**
 * Core: Block Edit/Write/MultiEdit from the MAIN agent during loom orchestration.
 * Harness-agnostic — no stdin parsing. Pure GIVEN ITS PORTS: every read it needs
 * (the task graph's existence, the session's active roster) arrives as an
 * injected function, and every path arrives already canonical, so the decision
 * itself performs no I/O.
 *
 * Two admission stages: first one roster check — an active implementation-role
 * agent or Pi write-grant holder; then, when the caller supplies an
 * `ArtifactWriteRequest` (Claude Code), the CALLING phase/panel subagent writing
 * inside its role's artifact roots (`artifactWriteRoots`). Everything else is
 * blocked.
 *
 * This is the ONE artifact-writer admission. Pi supplies no request: it cannot
 * name the calling agent here, and its phase/panel writers instead hold scoped
 * write grants — admitted as grant holders above, then confined here to the
 * grant's `deriveArtifactWriteScope` dirs (`WriteGrantScope`). Both paths
 * classify writers through the same `artifact-write-scope` role policy.
 *
 * The guard protects the orchestrated repository — the repository that owns
 * the live TaskGraph — and Loom's protected directories (the subagent dir with
 * its evidence ledger, roster and pointers; the machine-definitions dir),
 * wherever those lie. A write whose every canonical target lies outside both
 * (another worktree, a sibling directory, a session scratchpad) cannot touch
 * the orchestration and is allowed before any admission runs
 * (`editPlacement`). The shell resolves every side (`EditSite`); anything it
 * cannot resolve stays guarded.
 *
 * On Claude Code an implementation role is not by itself a write grant: the
 * Agent's exact Implementation Attempt is bound lazily (`core/implementation-
 * binding`), and only a `bound` Agent admits. The harness supplies that state
 * through `ImplementationBindingProbe`; Pi binds authority at spawn (write
 * grants) and supplies none, so its role admission is unchanged.
 *
 * Attestation is enforced here (ADR-0085): once a write is admitted, the
 * calling implementation Agent's Task write mode (`callerWriteMode`, each
 * harness naming the caller's Task its own way) refuses the write of a Task
 * armed for attestation, and of one whose mode cannot be observed.
 */

import { isAbsolute, join, relative, sep } from "node:path";
import { RETRO_DIRECTORY } from "./orchestration-records";
import { match } from "ts-pattern";
import type { HookResult } from "../types";
import { IMPL_AGENTS } from "./agent-catalog-projections";
import { artifactWriteRoots } from "./artifact-write-scope";
import { attestationWriteRefusal, unobservableWriteModeRefusal, type TaskWriteMode } from "./attestation-writes";
import { PENDING_BINDING_ESCALATION, type ImplementationBinding } from "./implementation-binding";
import {
  parseGrantedAgentId,
  parseSessionId,
  type AgentId,
  type AgentType,
  type SessionId,
} from "../machine/evidence";

const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "edit", "write", "multi_edit"]);

/** One row of a session's `.active` roster: who is running, and as what role. */
export type ActiveRosterEntry = Readonly<{ agentId: AgentId; agentType: AgentType | null }>;

/**
 * Port: the session's active-subagent roster, or `null` when no active subagent
 * can be PROVEN — an absent flag file and an unreadable one both answer `null`,
 * because neither proves a subagent is running and this gate fails closed.
 *
 * A port rather than a direct read because the roster lives in the machine's
 * filesystem shell (`machine/ledger`), and `engine/src/core/` may not import the
 * shell — its allowlist denies `machine/ledger` by omission. Taking the read as
 * a parameter is the same move `taskGraphExists` below, `SpawnAdmissionPorts`,
 * and `validate-phase-order`'s `ArtifactProbe` already make; it also lets the
 * roster-authorization branch be exercised with plain arrays instead of real
 * files under SUBAGENT_DIR.
 *
 * The parameter is a BRANDED SessionId, parsed by this module before the port
 * is ever called, so an adapter interpolating it into a path is path-safe by
 * construction — the same guarantee `ledger.ts`'s `sessionScopedPath` provides.
 */
export type ActiveRosterProbe = (sessionId: SessionId) => readonly ActiveRosterEntry[] | null;

/**
 * Two admissions, not one: an agent whose id is an implementation-role id
 * (`IMPL_AGENTS`), or one holding a minted Pi write grant. Review agents and
 * refutation verifiers match neither and stay read-only.
 *
 * Write-grant agent IDs are minted by the Pi write-grant system, which verifies
 * the grant's token digest, binding MAC, expiry, agent identity, Task ID, and
 * cwd before minting — then BURNS the record, so nothing downstream can re-run
 * that verification. The identity is therefore recognised by namespace, and the
 * namespace is what has to be exclusive: `parseGrantedAgentId` is the only
 * constructor that admits it, and `parseReportedAgentId` — the only constructor
 * applied to harness-reported ids on their way onto the `.active` roster this
 * function reads — refuses it. A self-reported id shaped like a grant identity
 * therefore never reaches here. The prefix test that used to stand in for this
 * had no such boundary: it accepted whatever the roster's identity column held.
 */
function isWriteAuthorizedAgent(agentId: string): boolean {
  return IMPL_AGENTS.has(agentId) || parseGrantedAgentId(agentId) !== null;
}

/**
 * No roster reader supplied — answer `null`, i.e. "cannot prove a subagent is
 * running", which falls through to block. There is deliberately NO filesystem
 * default here: a default that read the shell would put the import this port
 * exists to remove straight back into the functional core. Callers that need
 * the real roster pass `activeRosterProbe` from
 * `handlers/pre-tool-use/block-direct-edits`.
 */
const noActiveRoster: ActiveRosterProbe = () => null;

/**
 * Port: the exact-authority binding of one rostered implementation Agent.
 * Supplied only by a harness that binds implementation authority after spawn
 * (Claude Code). The shell has already ATTEMPTED the caller's binding before
 * the decision, so the answer for the caller is that attempt's outcome; any
 * other row answers its observed state.
 */
export type ImplementationBindingProbe = (agentId: AgentId) => ImplementationBinding;

const isImplementationRole = (entry: ActiveRosterEntry): boolean =>
  entry.agentType !== null && IMPL_AGENTS.has(entry.agentType);

/** A binding that names no attempt yet, or never will: what an implementation caller holds before it is bound. */
export type UnboundImplementationBinding = Exclude<ImplementationBinding, Readonly<{ kind: "bound" }>>;

/**
 * The refusal of a call by an implementation Agent whose binding is not
 * bound: retriable while `pending`, final once `refused`. `blocked` names
 * what stays blocked (its writes, or its commands).
 */
export const unboundBindingRefusal = (binding: UnboundImplementationBinding, blocked: "Reads" | "Writes" | "Commands"): string =>
  match(binding)
    .with({ kind: "pending" }, ({ reason }) =>
      `BLOCKED: implementation authority binding not yet available for this agent — ${reason}. ` +
      `This is retriable: retry the same call. ${PENDING_BINDING_ESCALATION}`)
    .with({ kind: "refused" }, ({ reason }) =>
      `BLOCKED: implementation authority binding refused for this agent — ${reason}. ` +
      `${blocked} stay blocked; report this to the orchestrator.`)
    .exhaustive();

/** Write admission for an implementation Agent by its own binding state. */
export const implementationWriteVerdict = (binding: ImplementationBinding): HookResult =>
  binding.kind === "bound" ? { kind: "allow" } : { kind: "block", message: unboundBindingRefusal(binding, "Writes") };

/**
 * Who is writing what, for the artifact-writer admission. Supplied only by a
 * harness that can name the CALLING agent (Claude Code sets `agent_id` in
 * PreToolUse input only for calls made inside a subagent).
 *
 * `targetPath` and `projectRoot` must be absolute and symlink-canonical — the
 * shell resolves them; a `null` target (unresolvable, no `file_path`) is never
 * admitted.
 */
export type ArtifactWriteRequest = Readonly<{
  callerAgentId: string | null;
  targetPath: string | null;
  projectRoot: string;
}>;

/** Outcome of the artifact-writer admission. */
type ArtifactWriteVerdict =
  | Readonly<{ kind: "inside-roots" }>
  /** The caller is an artifact writer, but the target is outside its roots. */
  | Readonly<{ kind: "outside-roots"; agentType: string; allowedRoots: readonly string[]; targetPath: string | null }>
  /** The caller is unknown, the main agent, or a role that writes no artifacts. */
  | Readonly<{ kind: "not-a-writer" }>;

/**
 * The repository the guard protects: the symlink-canonical root of every
 * repository owning a live TaskGraph that armed this session (Claude Code arms
 * on one graph; Pi may also be armed by its session's TaskGraph pointer), or
 * `unresolved` when the shell could not prove one — then every target stays
 * guarded. The shell derives each root from the resolved graph path
 * (`observeTaskGraphProjectBoundary`), never from the caller's cwd.
 *
 * A resolved repository also carries `protectedRoots`: the symlink-canonical
 * protected Loom directories (`protectedDirs()` — the subagent dir and the
 * machine-definitions dir). They usually lie OUTSIDE every repository root,
 * yet a write into them forges evidence, fakes attribution or rewrites the
 * gate's rules, so they are guarded wherever they lie. Requiring them on the
 * only variant that can place a write `outside` makes "forgot the protected
 * directories" unrepresentable.
 */
export type OrchestratedRepository =
  | Readonly<{
    kind: "resolved";
    roots: readonly [string, ...string[]];
    protectedRoots: readonly [string, ...string[]];
  }>
  | Readonly<{ kind: "unresolved" }>;

/**
 * Every path one write call targets, absolute and symlink-canonical (a missing
 * file is canonicalised through its nearest existing ancestor), or
 * `unresolved` — with the shell's reason — when any target is absent,
 * malformed, or uncanonicalisable.
 */
export type EditTargets =
  | Readonly<{ kind: "resolved"; paths: readonly [string, ...string[]] }>
  | Readonly<{ kind: "unresolved"; reason: string }>;

/** Where one write call lands: the repository the guard protects and every
 *  target the call names, both resolved by the shell. */
export type EditSite = Readonly<{ repository: OrchestratedRepository; targets: EditTargets }>;

/**
 * The confinement of a Pi scoped write grant (a phase or panel writer): the
 * symlink-canonical artifact dirs its holder may write inside the guarded
 * area, or `unresolved` when the shell could not canonicalise them or prove
 * the grant recorded an authorizing cwd equal to the tool's cwd — then
 * nothing guarded is writable. Absent for unscoped (implementation) grants and ungranted
 * sessions. The twin of Claude Code's artifact-writer roots.
 */
export type WriteGrantScope =
  | Readonly<{ kind: "resolved"; dirs: readonly [string, ...string[]] }>
  | Readonly<{ kind: "unresolved"; reason: string }>;

/** The worktree a Task's attempt works in, beside the main tree it was made from (ADR-0167); `unresolved` when it cannot be observed. */
export type AttemptWriteTree =
  | Readonly<{ kind: "resolved"; worktree: string; mainTree: string }>
  | Readonly<{ kind: "unresolved"; reason: string }>;

/** Where one write call lands relative to the orchestrated repository and
 *  Loom's protected directories: `inside` means guarded by either. */
export type EditPlacement = Readonly<{ kind: "inside" }> | Readonly<{ kind: "outside" }>;

/** The one `unresolved` answer for `OrchestratedRepository`. */
export const UNRESOLVED = Object.freeze({ kind: "unresolved" as const });

/** Unresolved write targets, with the reason a scoped-grant refusal names. */
export const unresolvedTargets = (reason: string): EditTargets => Object.freeze({ kind: "unresolved", reason });

/** No site supplied: nothing is resolved, so the call is judged inside. */
const UNPLACED_SITE: EditSite = Object.freeze({
  repository: UNRESOLVED,
  targets: unresolvedTargets("the harness supplied no write targets"),
});

const INSIDE: EditPlacement = Object.freeze({ kind: "inside" });
const OUTSIDE: EditPlacement = Object.freeze({ kind: "outside" });

/**
 * True when `target` is `root` itself or lies below it, on a path-SEGMENT
 * boundary (`/repo-foo` is not inside `/repo`). A non-absolute input cannot be
 * placed and answers true: the guard fails closed.
 */
export function guardedByRoot(root: string, target: string): boolean {
  if (!isAbsolute(root) || !isAbsolute(target)) return true;
  const rel = relative(root, target);
  return rel === "" || !(isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`));
}

/**
 * Pure placement of one write call: `outside` only when the repository and
 * every target are resolved and no root — repository or protected — guards any
 * target. One target inside — or anything unresolved — places the whole call
 * `inside`.
 */
export function editPlacement(repository: OrchestratedRepository, targets: EditTargets): EditPlacement {
  if (repository.kind === "unresolved" || targets.kind === "unresolved") return INSIDE;
  const roots = [...repository.roots, ...repository.protectedRoots];
  const guarded = targets.paths.some((target) => roots.some((root) => guardedByRoot(root, target)));
  return guarded ? INSIDE : OUTSIDE;
}

/**
 * Whether every resolved target of `site` is a Markdown file directly in
 * `RETRO_DIRECTORY` under one of the orchestrated repository's roots (never a
 * protected Loom directory). An unresolved repository or target is not one.
 */
export function retroDocumentWrite(site: EditSite): boolean {
  const { repository, targets } = site;
  if (repository.kind === "unresolved" || targets.kind === "unresolved") return false;
  return targets.paths.every((target) => repository.roots.some((root) => {
    if (!strictlyInside(root, target)) return false;
    const parts = relative(root, target).split(sep);
    const directory = RETRO_DIRECTORY.split("/");
    return parts.length === directory.length + 1 &&
      directory.every((segment, index) => parts[index] === segment) &&
      (parts.at(-1) ?? "").endsWith(".md");
  }));
}

/** True when `target` lies strictly below `root`; both must be absolute. */
function strictlyInside(root: string, target: string): boolean {
  if (!isAbsolute(root) || !isAbsolute(target)) return false;
  const rel = relative(root, target);
  return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

function artifactWriteVerdict(
  roster: readonly ActiveRosterEntry[],
  request: ArtifactWriteRequest,
): ArtifactWriteVerdict {
  const { callerAgentId, targetPath, projectRoot } = request;
  if (callerAgentId === null) return { kind: "not-a-writer" };
  const agentType = roster.find(({ agentId }) => agentId === callerAgentId)?.agentType ?? null;
  if (agentType === null) return { kind: "not-a-writer" };
  const roots = artifactWriteRoots(agentType);
  if (roots === null) return { kind: "not-a-writer" };
  const allowedRoots = roots.map((root) => join(projectRoot, root));
  return targetPath !== null && allowedRoots.some((root) => strictlyInside(root, targetPath))
    ? { kind: "inside-roots" }
    : { kind: "outside-roots", agentType, allowedRoots, targetPath };
}

/**
 * Confine an admitted scoped-grant holder to its grant's dirs: every target
 * must lie strictly below one of them. Unresolved targets or scope fail
 * closed.
 */
function confineToGrantScope(scope: WriteGrantScope, targets: EditTargets): HookResult {
  if (scope.kind === "unresolved") {
    return {
      kind: "block",
      message: `BLOCKED: cannot verify the scoped phase-agent write grant's scope: ${scope.reason}; refusing the edit.`,
    };
  }
  if (targets.kind === "unresolved") {
    return {
      kind: "block",
      message: `BLOCKED: cannot verify every write target for a scoped phase-agent write grant: ${targets.reason}; refusing the edit.`,
    };
  }
  const escaped = targets.paths.find((target) => !scope.dirs.some((dir) => strictlyInside(dir, target)));
  return escaped === undefined
    ? { kind: "allow" }
    : {
      kind: "block",
      message: `BLOCKED: write target ${escaped} is outside the granted artifact scope.\nAllowed write scope: ${scope.dirs.join(", ")}`,
    };
}

/** Where the attempt should have written instead of `target`: the same path in its worktree, when the main tree has one. */
const inOwnTree = ({ worktree, mainTree }: Extract<AttemptWriteTree, { kind: "resolved" }>, target: string): string =>
  strictlyInside(mainTree, target) && !guardedByRoot(worktree, target) ? `\nWrite ${join(worktree, relative(mainTree, target))} instead.` : "";

/**
 * Confine an attempt with a worktree of its own to it: only its declared files
 * reach the main tree, at settlement. The `.git` file is what makes the
 * directory a worktree, so it is not the attempt's to change.
 */
function confineToAttemptTree(tree: AttemptWriteTree, targets: EditTargets): HookResult {
  if (tree.kind === "unresolved") return { kind: "block", message: `BLOCKED: cannot tell which worktree this Task works in: ${tree.reason}; refusing the edit.` };
  if (targets.kind === "unresolved") return { kind: "block", message: `BLOCKED: cannot verify every write target of this Task: ${targets.reason}; refusing the edit.` };
  const escaped = targets.paths.find((target) => !strictlyInside(tree.worktree, target) || guardedByRoot(join(tree.worktree, ".git"), target));
  return escaped === undefined
    ? { kind: "allow" }
    : { kind: "block", message: `BLOCKED: this Task works in its own worktree ${tree.worktree}, and ${escaped} is not a file of it.${inOwnTree(tree, escaped)}` };
}

/**
 * The harness-specific inputs of one decision; each is optional because only
 * some harnesses can supply it.
 *
 * - `artifactWrite` — who is writing what, for the artifact-writer admission
 *   (Claude Code only; Pi cannot name the calling agent).
 * - `implementationBinding` — the lazy exact-authority binding (Claude Code
 *   only; Pi binds authority at spawn).
 * - `locateEdit` — the write's `EditSite`, placed here by `editPlacement`.
 *   Consulted lazily, at most once — only for an armed file tool with a
 *   parseable session id — because resolving the orchestrated repository
 *   costs the shell a Git probe. Omitted, every write is placed inside.
 * - `grantScope` — the caller's scoped write grant (Pi only), `undefined` for
 *   an unscoped grant or ungranted session. Consulted lazily, only once an
 *   admission allows a write placed inside, because canonicalising its dirs
 *   costs the shell filesystem probes; that write must then stay inside them.
 * - `callerWriteMode` — the calling implementation Agent's Task and its write
 *   mode (ADR-0085): Claude Code names the Task by the caller's bound attempt,
 *   Pi by the session's write grant. `undefined` when the caller is no bound
 *   implementation Agent. Consulted lazily, only once a write is admitted,
 *   because the shell reads the TaskGraph to answer.
 */
export type DirectEditPorts = Readonly<{
  artifactWrite?: ArtifactWriteRequest | undefined;
  implementationBinding?: ImplementationBindingProbe | undefined;
  locateEdit?: (() => EditSite) | undefined;
  grantScope?: (() => WriteGrantScope | undefined) | undefined;
  /** The calling attempt's worktree; `undefined` for one that works in the main tree, and for a caller with no attempt. */
  attemptTree?: (() => AttemptWriteTree | undefined) | undefined;
  callerWriteMode?: (() => CallerWriteMode | undefined) | undefined;
}>;

/** The calling implementation Agent's Task, and whether its attempt may write. */
export type CallerWriteMode = Readonly<{ taskId: string; mode: TaskWriteMode }>;

/**
 * The attempt a rostered implementation caller holds, for the attesting Bash
 * guard (ADR-0127): `bound` to a Task, with its write mode, or `unbound`
 * while its binding is pending or refused. An unbound caller's Task is
 * unknown, so it may be attesting: the guard fails closed on it, as the edit
 * guard does on its writes.
 */
export type CallerAttempt =
  | Readonly<{ kind: "bound"; caller: CallerWriteMode }>
  | Readonly<{ kind: "unbound"; binding: UnboundImplementationBinding }>;

/** The write an admitted implementation caller may make: an attesting or unobservable Task's is refused. */
export function callerWriteModeVerdict(caller: CallerWriteMode | undefined): HookResult {
  if (caller === undefined) return { kind: "allow" };
  return match(caller.mode)
    .with({ kind: "implementing" }, (): HookResult => ({ kind: "allow" }))
    .with({ kind: "attesting" }, (): HookResult => ({ kind: "block", message: attestationWriteRefusal(caller.taskId) }))
    .with({ kind: "unobservable" }, ({ reason }): HookResult =>
      ({ kind: "block", message: unobservableWriteModeRefusal(caller.taskId, reason) }))
    .exhaustive();
}

/**
 * REQUIRED arming port: the task-graph existence probe, named at every call
 * site — no import-frozen default stands in for it. The lazy-arming doctrine
 * (commit 6f4a1452): a default frozen at module load made the gate's arming
 * depend on the checkout and silently disarmed on a fresh one; production
 * callers inject `pathExistsFailClosed(taskGraphPath())`, tests inject their
 * own. Fail-closed semantics stay the caller's (`pathExistsFailClosed` — ENOENT
 * is the only absent answer).
 */
export function shouldBlockDirectEdit(
  toolName: string,
  sessionId: string,
  taskGraphExists: () => boolean,
  readActiveRoster: ActiveRosterProbe = noActiveRoster,
  { artifactWrite, implementationBinding, locateEdit, grantScope, callerWriteMode, attemptTree }: DirectEditPorts = {},
): HookResult {
  if (!taskGraphExists()) return { kind: "allow" };
  if (!FILE_TOOLS.has(toolName)) return { kind: "allow" };

  // Session ids come from hook input and name files under SUBAGENT_DIR —
  // parse before the port is handed one. An unparseable id means the
  // subagent-active check cannot be made safely: fail closed (block),
  // since allowing would open direct edits on malformed input.
  const parsed = parseSessionId(sessionId);
  if (parsed === null) {
    return {
      kind: "block",
      message: `BLOCKED: invalid session id ${JSON.stringify(sessionId)} — cannot verify an active subagent; direct edits stay blocked during loom orchestration.`,
    };
  }

  // A write that reaches neither the orchestrated repository nor a protected
  // Loom directory is not this guard's concern; every admission below, and a
  // scoped grant's confinement, govern writes INSIDE them.
  const site = locateEdit?.() ?? UNPLACED_SITE;
  if (editPlacement(site.repository, site.targets).kind === "outside") return { kind: "allow" };
  // A retrospective is prose about the run, written while the run is still
  // live (completion refuses until one is recorded, ADR-0083): a write whose
  // every resolved target is a Markdown file directly in the repository's
  // retro directory is admitted. Unresolved sites stay guarded.
  if (retroDocumentWrite(site)) return { kind: "allow" };

  const admission = admitInsideWrite(parsed, readActiveRoster, artifactWrite, implementationBinding);
  if (admission.kind !== "allow") return admission;
  // An attesting attempt verifies and changes nothing (ADR-0085).
  const attestation = callerWriteModeVerdict(callerWriteMode?.());
  if (attestation.kind !== "allow") return attestation;
  const tree = attemptTree?.();
  const inTree = tree === undefined ? admission : confineToAttemptTree(tree, site.targets);
  if (inTree.kind !== "allow") return inTree;
  const scope = grantScope?.();
  return scope === undefined ? inTree : confineToGrantScope(scope, site.targets);
}

/** The roster, binding and artifact-writer admissions for a write placed inside. */
function admitInsideWrite(
  parsed: SessionId,
  readActiveRoster: ActiveRosterProbe,
  artifactWrite: ArtifactWriteRequest | undefined,
  implementationBinding: ImplementationBindingProbe | undefined,
): HookResult {

  // Allow if an IMPLEMENTATION subagent is active. Review agents and verifiers
  // are read-only and must never receive write capability, even when active.
  //
  // Authorize by ROLE first. On Claude Code `agent_id` is an opaque handle
  // (`a339f6fd51d78b179`), so testing it against IMPL_AGENTS — which holds
  // agent-type NAMES — could never match, and every implementation subagent
  // was blocked by the guard that exists to let it through. The roster's type
  // column is the role it is serving.
  const roster = readActiveRoster(parsed);

  // A CALLING implementation Agent is admitted by its OWN exact binding and
  // nothing else: a sibling's bound row must not lend write authority to an
  // Agent whose attempt is still pending or was refused.
  const caller = artifactWrite?.callerAgentId ?? null;
  const callerEntry = roster?.find(({ agentId }) => agentId === caller);
  if (implementationBinding !== undefined && callerEntry !== undefined && isImplementationRole(callerEntry)) {
    return implementationWriteVerdict(implementationBinding(callerEntry.agentId));
  }

  if (roster !== null && roster.some((entry) =>
    // agentType covers Claude Code; the id fallback covers Pi's `pi-grant-`
    // capability tokens and any roster written before the type column existed.
    // Where the harness binds authority lazily, only a BOUND row admits.
    (isImplementationRole(entry) &&
      (implementationBinding === undefined || implementationBinding(entry.agentId).kind === "bound")) ||
    isWriteAuthorizedAgent(entry.agentId))) {
    return { kind: "allow" };
  }

  // Phase agents and panel writers may write their own artifacts — but only the
  // CALLER's role counts. The main agent (no caller id) and read-only roles stay
  // blocked even while a phase agent is active on the roster.
  if (roster !== null && artifactWrite !== undefined) {
    const verdict = artifactWriteVerdict(roster, artifactWrite);
    if (verdict.kind === "inside-roots") return { kind: "allow" };
    if (verdict.kind === "outside-roots") {
      return {
        kind: "block",
        message: [
          `BLOCKED: ${verdict.agentType} may write only its artifacts during loom orchestration.`,
          `Target ${verdict.targetPath === null ? "(unresolvable path)" : verdict.targetPath} is outside the allowed roots:`,
          ...verdict.allowedRoots.map((root) => `  - ${root}/`),
        ].join("\n"),
      };
    }
  }
  // No admission matched: no roster, only read-only roles active, or the caller
  // is not a writer of this target — block.

  return {
    kind: "block",
    message: [
      "BLOCKED: Direct edits not allowed during loom orchestration.",
      "",
      "Use the subagent tool with appropriate agent for implementation:",
      "  - code-implementer-agent for production code",
      "  - ts-test-agent for tests",
      "  - frontend-agent for UI components",
      "",
      "This ensures proper phase sequencing and review gates.",
    ].join("\n"),
  };
}
