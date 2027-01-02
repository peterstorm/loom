import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { guardedDirs, subagentDir } from "../engine/src/config";
import type { WriteGrantScope } from "../engine/src/core/block-direct-edits";
import { nonEmpty } from "../engine/src/core/acceptance-contract/kernel";
import { failure, success, type DomainResult } from "../engine/src/core/orchestration-contract/identity";
import { holdsWriteGrant, writeGrantMarker, writeGrantTokens } from "../engine/src/core/pi-write-grant-marker";
import { canonicalWritePath } from "../engine/src/handlers/pre-tool-use/block-direct-edits";
import {
  parseAgentType,
  parseGrantedAgentId,
  parseSessionId,
  WRITE_GRANT_AGENT_NAMESPACE,
  type GrantedAgentId,
} from "../engine/src/machine/evidence";
import type { PiEvidenceLedgerAddress } from "../engine/src/machine/harness-tool-call-types";
import { extractTaskId } from "../engine/src/utils/extract-task-id";
import { describeCause } from "../engine/src/utils/describe-cause";
import {
  resolveDeclaredWorkingDirectory,
  resolveNamedBaseDirectory,
  type ResolvedBaseDirectory,
} from "../engine/src/utils/no-follow-fs";

const GRANT_VERSION = 1 as const;
/**
 * Maximum child-start window for a capability issued by a live parent
 * subagent call. Pi exposes no per-child timeout and a queued chain item may
 * start arbitrarily later than its siblings, so this is deliberately not an
 * estimate of execution stages. Normal lifetime is the parent call/session:
 * tool_result, rollback, and session_shutdown revoke every unconsumed token.
 * The fixed ceiling only bounds abandoned capabilities after a parent crash.
 */
export const PI_WRITE_GRANT_START_WINDOW_MS = 24 * 60 * 60_000;
const TOKEN = /^[0-9a-f]{64}$/;
const grantDirectory = (): string => join(subagentDir(), "pi-write-grants");

interface StoredWriteGrant {
  readonly version: typeof GRANT_VERSION;
  readonly tokenSha256: string;
  readonly bindingMac: string;
  readonly agent: string;
  readonly taskId: string;
  readonly cwd: string;
  readonly taskGraphPath: string;
  readonly expiresAt: number;
  /** Optional artifact write scope for phase/panel agents: absolute dirs
   *  (trailing-slash normalized) the child may target with Edit/Write.
   *  Absent on implementation-item grants, which stay whole-session like
   *  the original model. Backward compatible: old records lack the key. */
  readonly scopeDirs?: readonly string[];
  /** The PARENT session ledger the child records its evidence into, and the
   *  agent type its epoch is stamped with (AD-8, FR-032). Minted by the parent
   *  at spawn and bound by the MAC. Absent on a record issued without one:
   *  that grant authorizes writes but no evidence. */
  readonly evidenceLedger?: Readonly<{ sessionId: string; agentType: string }>;
}

export interface IssuedWriteGrant {
  readonly token: string;
  readonly marker: string;
}

/**
 * HMAC-SHA256 key derived from a write-grant token for signing and verifying a
 * child's stop-check receipt (loom#624). Minted only by `deriveStopReceiptKey`.
 */
export type StopReceiptKey = string & { readonly __brand: "StopReceiptKey" };

const STOP_RECEIPT_KEY_DOMAIN = "loom-pi-child-stop-receipt-v1" as const;

export interface ConsumedWriteGrant {
  readonly agent: string;
  readonly taskId: string;
  readonly taskGraphPath: string;
  /**
   * The capability identity, typed so it cannot be confused with a
   * harness-reported one. Produced only by `parseGrantedAgentId`, and only
   * after every check in `consumePiWriteGrant` has passed.
   */
  readonly agentId: GrantedAgentId;
  /** Domain-separated HMAC key derived from the consumed token for signing stop-check receipts. */
  readonly stopReceiptKey: StopReceiptKey;
  /** The spawn cwd the grant was resolved against, re-minted from the stored
   *  record: scoped-target checks must resolve relative targets against THIS
   *  base (the authorizing one), not whatever cwd the enforcement site
   *  happens to report. */
  readonly cwd: ResolvedBaseDirectory;
  readonly scopeDirs?: readonly string[];
  /** Where this child records its ledger facts: the parent session and the
   *  agent type of its epoch. Null when the parent issued no address. */
  readonly evidenceLedger: PiEvidenceLedgerAddress | null;
}

const tokenDigest = (token: string): string => createHash("sha256").update(token).digest("hex");
const grantPath = (token: string): string => join(grantDirectory(), `${tokenDigest(token)}.json`);

function parseStoredGrant(raw: unknown): StoredWriteGrant | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const grant = raw as Record<string, unknown>;
  const scopeDirs = grant.scopeDirs;
  if (scopeDirs !== undefined &&
      (!Array.isArray(scopeDirs) ||
       scopeDirs.some((d) => typeof d !== "string" || d === ""))) {
    return null;
  }
  const ledger = grant.evidenceLedger;
  if (ledger !== undefined &&
      (typeof ledger !== "object" || ledger === null || Array.isArray(ledger) ||
       typeof (ledger as Record<string, unknown>).sessionId !== "string" ||
       typeof (ledger as Record<string, unknown>).agentType !== "string")) {
    return null;
  }
  return grant.version === GRANT_VERSION &&
    typeof grant.tokenSha256 === "string" && /^[0-9a-f]{64}$/.test(grant.tokenSha256) &&
    typeof grant.bindingMac === "string" && /^[0-9a-f]{64}$/.test(grant.bindingMac) &&
    typeof grant.agent === "string" && grant.agent.trim() !== "" &&
    typeof grant.taskId === "string" && grant.taskId.trim() !== "" &&
    typeof grant.cwd === "string" && grant.cwd !== "" &&
    typeof grant.taskGraphPath === "string" && grant.taskGraphPath !== "" &&
    typeof grant.expiresAt === "number" && Number.isFinite(grant.expiresAt)
    ? grant as unknown as StoredWriteGrant
    : null;
}

function bindingMac(token: string, grant: Omit<StoredWriteGrant, "bindingMac">): string {
  return createHmac("sha256", Buffer.from(token, "hex"))
    .update(JSON.stringify({
      version: grant.version,
      tokenSha256: grant.tokenSha256,
      agent: grant.agent,
      taskId: grant.taskId,
      cwd: grant.cwd,
      taskGraphPath: grant.taskGraphPath,
      expiresAt: grant.expiresAt,
      scopeDirs: grant.scopeDirs,
      evidenceLedger: grant.evidenceLedger,
    }))
    .digest("hex");
}

/** Phase-agent grants are bound to the agent identity + one-time token, not
 *  to a task-graph Task ID (phase prompts carry none). Task IDs are
 *  `T\d+`, so the `phase:` prefix cannot collide with a real binding. */
export const PHASE_GRANT_TASK_ID_PREFIX = "phase:" as const;

export const isPhaseGrantTaskId = (taskId: string): boolean =>
  taskId.startsWith(PHASE_GRANT_TASK_ID_PREFIX);

const withTrailingSlash = (path: string): string => (path.endsWith("/") ? path : `${path}/`);

/** Normalize a scope dir to an absolute trailing-slash path so a prefix test
 *  cannot match a sibling (`…/specs-other/` vs `…/specs/`). It resolves
 *  against the grant's resolved cwd, so a scope and the cwd it is checked
 *  against are spelled the same way even when the spawn named its cwd through
 *  a symlink (ADR-0116). */
function normalizeScopeDir(dir: string, cwd: ResolvedBaseDirectory): string {
  return withTrailingSlash(resolve(cwd, dir));
}

/**
 * The real location of a directory the grant compares (ADR-0116), by the one
 * resolver the grant's cwd is minted with (`resolveNamedBaseDirectory`, the
 * `ResolvedBaseDirectory` seam), so the guarded-overlap check and the cwd
 * check cannot disagree about where a directory is. An existing directory is
 * its resolved base. An absent one is its nearest existing ancestor's real
 * location with the absent remainder kept as written: no symlink can sit in a
 * component that does not exist. A dangling symlink (a later mkdir would
 * follow it) or a component that exists but cannot be resolved (permission
 * denied, a loop, a file) is the failure, naming it.
 */
function directoryRealLocation(path: string, role: string): DomainResult<string, string> {
  const resolved = resolveNamedBaseDirectory(path, role);
  if (resolved.ok) return resolved;
  if (resolved.error.kind === "unresolvable") return failure(resolved.error.reason);
  const leaf = leafPresence(path);
  if (leaf !== "absent") return failure(leaf === "present" ? `${role} ${path} is a dangling symlink` : `${role} ${path}: ${leaf.cause}`);
  const parent = dirname(path);
  if (parent === path) return failure(resolved.error.reason);
  const located = directoryRealLocation(parent, role);
  return located.ok ? success(join(located.value, basename(path))) : located;
}

/** Whether a path's own entry exists, without following it: only ENOENT
 *  proves it absent, and any other error is kept as the cause. */
function leafPresence(path: string): "absent" | "present" | Readonly<{ cause: string }> {
  try {
    lstatSync(path);
    return "present";
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : { cause: describeCause(cause) };
  }
}

/** The spellings one directory is compared under: as written, and at its real
 *  location (`directoryRealLocation`). Comparing both never refuses less than
 *  comparing the written spelling alone. A directory whose real location
 *  cannot be established is the failure, so the check fails closed with its
 *  reason instead of quietly comparing the written spelling only. */
function directorySpellings(path: string, role: string): DomainResult<readonly string[], string> {
  const absolute = resolve(path);
  const real = directoryRealLocation(absolute, role);
  return real.ok ? success([...new Set([absolute, real.value].map(withTrailingSlash))]) : real;
}

/** Whether a scope reaches INTO or ENCOMPASSES loom-guarded state: a
 *  phase-agent grant must never authorize a write to the task graph, ledger,
 *  machines, or subagent evidence — and a scope that CONTAINS a guarded dir
 *  (e.g. the repo root or `.claude/`) would authorize writes into it.
 *  Prompt-derived scopes only ever name `.claude/specs/…` / `.claude/plans/…`
 *  dirs, so this is defense-in-depth at the capability boundary.
 *
 *  The scope is spelled from the physical cwd, while a guarded dir is spelled
 *  as configured (`LOOM_STATE_PATH`, `LOOM_SUBAGENT_DIR`, a relative state
 *  dir), possibly through a symlink. Both are compared at their real location
 *  as well as as written (ADR-0116, "Comparing supplied paths"), so neither a
 *  symlinked spelling of the guarded dir nor a scope dir that is itself a
 *  symlink into guarded state slips past the check. A guarded dir whose real
 *  location cannot be established refuses the check with its reason. */
function scopeTouchesGuarded(scopes: readonly string[]): DomainResult<boolean, string> {
  for (const dir of guardedDirs()) {
    const guarded = directorySpellings(dir, "loom-guarded dir");
    if (!guarded.ok) return guarded;
    if (guarded.value.some((spelling) => scopes.some((scope) => scope.startsWith(spelling) || spelling.startsWith(scope)))) {
      return success(true);
    }
  }
  return success(false);
}

/** The spellings of a scope dir that touches no loom-guarded state, or why
 *  the grant is refused: it overlaps guarded state, or the overlap cannot be
 *  decided because a real location cannot be established (fail closed). */
function scopeClearOfGuarded(normalized: string): DomainResult<readonly string[], string> {
  const undecidable = (reason: string) => failure(`cannot be checked against loom-guarded state (${reason})`);
  const scopes = directorySpellings(normalized, "write grant scope dir");
  if (!scopes.ok) return undecidable(scopes.error);
  const touches = scopeTouchesGuarded(scopes.value);
  if (!touches.ok) return undecidable(touches.error);
  return touches.value ? failure("overlaps loom-guarded state") : scopes;
}

/** A scope dir that is the grant cwd itself or one of its parents, under any
 *  of its spellings, is equivalent to no scope at all — reject it. */
function scopeIsCwdOrAncestor(scopes: readonly string[], cwd: ResolvedBaseDirectory): boolean {
  return scopes.some((scope) => withTrailingSlash(cwd).startsWith(scope));
}

/**
 * A working directory a grant names, minted through the one resolver every
 * grant step shares (`resolveDeclaredWorkingDirectory`, ADR-0116): the spawn
 * cwd at issue, the stored cwd and the child's cwd at consume, and the tool
 * cwd at the scope check. One minting seam with one error channel, so the
 * steps cannot drift into comparing two spellings. A cwd that cannot be
 * resolved throws its reason, refusing the grant step.
 */
function grantWorkingDirectory(cwd: string, role: string): ResolvedBaseDirectory {
  const resolved = resolveDeclaredWorkingDirectory(cwd);
  if (!resolved.ok) throw new Error(`write grant ${role}: ${resolved.error.reason}`);
  return resolved.value;
}

/**
 * The stored grant's cwd, re-minted at the parse boundary. The record is JSON,
 * so its cwd is a bare string until it is resolved again; the issuer stored
 * the resolved spelling, so a stored cwd that no longer resolves to itself
 * (the directory was removed, or a component of it replaced by a symlink)
 * fails closed.
 */
function storedGrantCwd(stored: string): ResolvedBaseDirectory {
  const cwd = grantWorkingDirectory(stored, "stored cwd");
  if (cwd !== stored) throw new Error(`write grant stored cwd ${stored} now resolves to ${cwd}`);
  return cwd;
}

/**
 * The canonical write scope of a scoped grant: each dir normalized against
 * the resolved spawn `cwd`, refused when it traverses upward, overlaps
 * loom-guarded state or covers the spawn cwd, and deduplicated after
 * normalization. Undefined (a whole-session capability) when no dirs are given.
 */
function acceptedScopeDirs(dirs: readonly string[] | undefined, cwd: ResolvedBaseDirectory): readonly string[] | undefined {
  if (dirs === undefined || dirs.length === 0) return undefined;
  const seen = new Set<string>();
  const accepted: string[] = [];
  for (const dir of dirs) {
    if (typeof dir !== "string" || dir === "") throw new Error("Pi write grant scope dirs must be non-empty strings");
    // A `..` segment lets a prompt-derived scope resolve OUTSIDE its intended
    // `.claude/specs|plans` confinement into a non-guarded sibling that the
    // guarded/cwd overlap checks below would not catch. Legitimate artifact
    // scopes never traverse upward, so reject any `..` before resolution.
    if (dir.split(/[/\\]/).includes("..")) {
      throw new Error(`Pi write grant scope dir ${dir} contains a '..' traversal segment; refusing scoped grant`);
    }
    const normalized = normalizeScopeDir(dir, cwd);
    const scopes = scopeClearOfGuarded(normalized);
    if (!scopes.ok) throw new Error(`Pi write grant scope dir ${normalized} ${scopes.error}; refusing scoped grant`);
    if (scopeIsCwdOrAncestor(scopes.value, cwd)) {
      throw new Error(`Pi write grant scope dir ${normalized} is the spawn cwd or an ancestor; refusing scoped grant`);
    }
    // Deduplicate after normalization so syntactically different inputs that
    // resolve to the same capability scope produce one canonical entry.
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    accepted.push(normalized);
  }
  return Object.freeze(accepted);
}

export function issuePiWriteGrant(input: {
  readonly agent: string;
  readonly taskId: string;
  readonly cwd: string;
  readonly taskGraphPath: string;
  readonly now?: number;
  /** Test seam and explicit bounded lifetime override. */
  readonly ttlMs?: number;
  /** Optional artifact write scope (relative paths resolve against `cwd`).
   *  Absent → whole-session capability (implementation items). */
  readonly scopeDirs?: readonly string[];
  /** The parent session ledger the child records into (AD-8). Its agent type
   *  must be the grant agent: one child process is one agent. */
  readonly evidenceLedger?: PiEvidenceLedgerAddress;
}): IssuedWriteGrant {
  if (input.evidenceLedger !== undefined && input.evidenceLedger.agentType !== input.agent) {
    throw new Error(
      `Pi write grant evidence ledger agent type ${input.evidenceLedger.agentType} does not match grant agent ${input.agent}`,
    );
  }
  const token = randomBytes(32).toString("hex");
  const ttlMs = input.ttlMs ?? PI_WRITE_GRANT_START_WINDOW_MS;
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error("Pi write grant TTL must be a positive integer");
  // The spawn cwd is resolved once: the grant stores it, and every scope dir
  // is normalized against it (ADR-0116). A cwd that is not a directory throws.
  const cwd = grantWorkingDirectory(input.cwd, "spawn cwd");
  const scopeDirs = acceptedScopeDirs(input.scopeDirs, cwd);
  const unsigned: Omit<StoredWriteGrant, "bindingMac"> = {
    version: GRANT_VERSION,
    tokenSha256: tokenDigest(token),
    agent: input.agent,
    taskId: input.taskId,
    cwd,
    taskGraphPath: resolve(input.taskGraphPath),
    expiresAt: (input.now ?? Date.now()) + ttlMs,
    scopeDirs,
    ...(input.evidenceLedger === undefined
      ? {}
      : { evidenceLedger: { sessionId: input.evidenceLedger.sessionId, agentType: input.evidenceLedger.agentType } }),
  };
  const grant: StoredWriteGrant = Object.freeze({
    ...unsigned,
    bindingMac: bindingMac(token, unsigned),
  });
  mkdirSync(grantDirectory(), { recursive: true, mode: 0o700 });
  writeFileSync(grantPath(token), JSON.stringify(grant), { encoding: "utf-8", mode: 0o600, flag: "wx" });
  return Object.freeze({ token, marker: writeGrantMarker(token) });
}

export function injectPiWriteGrant(task: string, grant: IssuedWriteGrant): string {
  if (holdsWriteGrant(task)) throw new Error("task already contains a Loom Pi write-grant marker");
  return `${task.trimEnd()}\n\n${grant.marker}`;
}

export function revokePiWriteGrant(token: string): void {
  if (!TOKEN.test(token)) return;
  rmSync(grantPath(token), { force: true });
}

/** Claim the token's stored record, once, and return its parsed JSON. Every
 *  claim burns the grant, including a malformed or mismatched record. */
function claimStoredGrant(token: string): unknown {
  const path = grantPath(token);
  const claimedPath = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.claim`;
  // rename(2) is the one-time-capability linearization point: only one child
  // can move the token's record away from its well-known digest path.
  renameSync(path, claimedPath);
  try {
    return JSON.parse(readFileSync(claimedPath, "utf-8"));
  } finally {
    rmSync(claimedPath, { force: true });
  }
}

export function consumePiWriteGrant(
  prompt: string,
  cwd: string,
  expectedAgent: string,
  now: number = Date.now(),
): ConsumedWriteGrant | null {
  const [token, ...more] = writeGrantTokens(prompt);
  if (token === undefined) return null;
  if (more.length > 0) throw new Error("prompt contains multiple Loom Pi write-grant markers");
  const grant = parseStoredGrant(claimStoredGrant(token));
  if (!grant) throw new Error("write grant is malformed");
  if (grant.tokenSha256 !== tokenDigest(token)) throw new Error("write grant token digest mismatch");
  const expectedMac = bindingMac(token, grant);
  if (!timingSafeEqual(Buffer.from(expectedMac, "hex"), Buffer.from(grant.bindingMac, "hex"))) {
    throw new Error("write grant binding integrity mismatch");
  }
  if (grant.expiresAt < now) throw new Error("write grant expired");
  if (grant.agent !== expectedAgent) throw new Error("write grant agent does not match child agent identity");
  // Phase grants bind to the agent identity + cwd + one-time token, not to a
  // task-graph Task ID (phase prompts carry none). Everything else must match
  // the exact Task ID extracted from the child prompt.
  if (!isPhaseGrantTaskId(grant.taskId) && extractTaskId(prompt) !== grant.taskId) {
    throw new Error("write grant Task ID does not match child prompt");
  }
  // The MAC binds the stored spelling, so the cwd is re-minted only after the
  // MAC verified; the child's cwd is then minted by the same resolver.
  const grantCwd = storedGrantCwd(grant.cwd);
  if (grantWorkingDirectory(cwd, "child cwd") !== grantCwd) throw new Error("write grant cwd does not match child process cwd");
  if (!existsSync(grant.taskGraphPath)) throw new Error("write grant task graph no longer exists");
  // Mint through the capability constructor rather than string concatenation:
  // this is the ONE producer the write gate accepts, so the id it hands back
  // must be proven to be in the reserved namespace and binding-safe, not merely
  // spelled that way.
  const agentId = piGrantedAgentId(token);
  if (agentId === null) throw new Error("write grant minted an invalid capability identity");
  const stopReceiptKey = deriveStopReceiptKey(token);
  if (stopReceiptKey === null) throw new Error("write grant minted an invalid stop receipt key");
  return Object.freeze({
    agent: grant.agent,
    taskId: grant.taskId,
    taskGraphPath: grant.taskGraphPath,
    agentId,
    stopReceiptKey,
    cwd: grantCwd,
    scopeDirs: grant.scopeDirs,
    evidenceLedger: consumedEvidenceLedger(grant),
  });
}

/**
 * The capability identity a grant token mints: `pi-grant-` plus the token's
 * first 16 hex digits. The ONE derivation, shared by consumption (the id the
 * child binds) and the parent's read-back of that child's epoch
 * (`piChildEvidence`). Null for anything but a 64-hex token.
 */
export function piGrantedAgentId(token: string): GrantedAgentId | null {
  return TOKEN.test(token) ? parseGrantedAgentId(`${WRITE_GRANT_AGENT_NAMESPACE}${token.slice(0, 16)}`) : null;
}

/**
 * The domain-separated HMAC key a grant token derives for signing and
 * verifying a child's stop-check receipt (loom#624). Distinct from the raw
 * token and from the grant's binding MAC; null for anything but a 64-hex token.
 */
export function deriveStopReceiptKey(token: string): StopReceiptKey | null {
  return TOKEN.test(token)
    ? (createHmac("sha256", Buffer.from(token, "hex")).update(STOP_RECEIPT_KEY_DOMAIN).digest("hex") as StopReceiptKey)
    : null;
}

/** Parse the stored ledger address into branded ids, re-checking that it
 *  names the grant agent. A MAC-verified record fails this only if its issuer
 *  wrote an inconsistent address, so the grant is refused. */
function consumedEvidenceLedger(grant: StoredWriteGrant): PiEvidenceLedgerAddress | null {
  if (grant.evidenceLedger === undefined) return null;
  const sessionId = parseSessionId(grant.evidenceLedger.sessionId);
  const agentType = parseAgentType(grant.evidenceLedger.agentType);
  if (sessionId === null || agentType === null || agentType !== grant.agent) {
    throw new Error("write grant evidence ledger address is invalid");
  }
  return Object.freeze({ sessionId, agentType });
}

/**
 * The core `WriteGrantScope` of a scoped (phase-agent) grant, for the
 * direct-edit guard's confinement: each scope dir canonicalised through its
 * nearest existing ancestor — the same canonicalisation the guard applies to
 * write targets, so a symlinked scope dir is compared by its real location.
 * Here the scope's partner is a write target, so the scope dirs take the
 * targets' canonicalisation (`canonicalWritePath`); a directory compared with
 * the grant's cwd or guarded state takes the cwd's (`directoryRealLocation`).
 *
 * Targets are resolved once, against the tool's cwd, for placement and
 * confinement alike. The grant was authorized against `grantCwd`, so the two
 * must be the same directory (consumption already proved it). `grantCwd` is
 * the `ResolvedBaseDirectory` consumption re-minted, and the tool cwd is
 * minted by the same resolver (`resolveDeclaredWorkingDirectory`, ADR-0116),
 * so the two are compared in one spelling. A grant that recorded no
 * authorizing cwd, a tool cwd that cannot be resolved, a mismatch, or any
 * uncanonicalisable dir answers `unresolved` and the guard refuses every
 * write inside its area. `undefined` for a whole-session (unscoped) grant.
 */
export function grantWriteScope(
  scopeDirs: readonly string[] | undefined,
  grantCwd: ResolvedBaseDirectory | undefined,
  toolCwd: string,
): WriteGrantScope | undefined {
  const declared = scopeDirs === undefined ? null : nonEmpty(scopeDirs);
  if (declared === null) return undefined;
  if (grantCwd === undefined) return Object.freeze({ kind: "unresolved", reason: "the grant recorded no authorizing cwd" });
  const resolvedToolCwd = resolveDeclaredWorkingDirectory(toolCwd);
  if (!resolvedToolCwd.ok) return Object.freeze({ kind: "unresolved", reason: resolvedToolCwd.error.reason });
  if (resolvedToolCwd.value !== grantCwd) {
    return Object.freeze({
      kind: "unresolved",
      reason: `the tool cwd ${toolCwd} is not the grant's authorizing cwd ${grantCwd}`,
    });
  }
  const [first, ...rest] = declared;
  const canonicalFirst = canonicalWritePath(resolve(toolCwd, first));
  if (canonicalFirst === null) return unresolvableScopeDir(first);
  const dirs: [string, ...string[]] = [canonicalFirst];
  for (const dir of rest) {
    const canonical = canonicalWritePath(resolve(toolCwd, dir));
    if (canonical === null) return unresolvableScopeDir(dir);
    dirs.push(canonical);
  }
  return Object.freeze({ kind: "resolved", dirs });
}

function unresolvableScopeDir(dir: string): WriteGrantScope {
  return Object.freeze({ kind: "unresolved", reason: `cannot canonicalize scope dir ${dir}` });
}

export function sweepExpiredPiWriteGrants(now: number = Date.now()): void {
  const directory = grantDirectory();
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || (!entry.name.endsWith(".json") && !entry.name.endsWith(".claim"))) continue;
    const path = join(directory, entry.name);
    try {
      const grant = parseStoredGrant(JSON.parse(readFileSync(path, "utf-8")));
      if (!grant) {
        process.stderr.write(`loom(pi): removing malformed write grant ${path}: stored grant schema is invalid\n`);
        unlinkSync(path);
      } else if (grant.expiresAt < now) {
        unlinkSync(path);
      }
    } catch (error) {
      const classification = error instanceof SyntaxError ? "malformed" : "unreadable";
      process.stderr.write(
        `loom(pi): removing ${classification} write grant ${path}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      rmSync(path, { force: true });
    }
  }
}
