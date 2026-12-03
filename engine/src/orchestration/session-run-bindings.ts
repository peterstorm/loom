import { renameSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { parseOrchestrationRunId, parseRequestId, type RequestId } from "../core/orchestration-contract";
import { compareStrings } from "../core/ordering";
import { HARNESS_LABEL, type Harness } from "../core/model-profiles";
import { isRecord } from "../core/plain-record";
import type { TaskIdentity } from "../core/spawn-task-text";
import { ORCHESTRATION_RUNS_SUFFIX, parseSessionId, type SessionId } from "../machine/evidence";
import {
  type AnchoredDirectory,
  anchoredChildPath,
  closeAnchoredDirectory,
  ensureResolvedBaseDirectory,
  openDirectoryNoFollow,
  readDirectoryFileNoFollow,
  withAnchoredDirectoryLock,
  writeDirectoryFileExclusiveNoFollow,
} from "../utils/no-follow-fs";
import { openRegisteredRunDirectory, parseRunDirectoryReference, type RunDirectoryReference } from "./run-directory-handle";

export { ORCHESTRATION_RUNS_SUFFIX } from "../machine/evidence";

export type SessionRunBinding = Readonly<RunDirectoryReference & {
  requestIds: readonly RequestId[];
  resultDigest: string | null;
}>;

/**
 * The harness whose session published a registry.
 *
 * There is one registry file per session id whichever harness owns the
 * session. The harness is recorded IN the registry and every reader names the
 * harness it expects, so a registry Pi published can never authorize a Claude
 * Code hook, nor the reverse, even if the two ever shared a session id.
 */
export type SessionBindingHarness = Harness;

const isSessionBindingHarness = (raw: unknown): raw is SessionBindingHarness =>
  typeof raw === "string" && Object.hasOwn(HARNESS_LABEL, raw);

export type SessionRunBindingRegistry = Readonly<{
  schemaVersion: 1;
  kind: "session-run-bindings";
  harness: SessionBindingHarness;
  sessionId: SessionId;
  bindings: readonly SessionRunBinding[];
}>;

export type BindingResult<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; message: string }>;

/** The BindingResult constructors every binding reader shares. */
export const ok = <T>(value: T): BindingResult<T> => ({ ok: true, value });
export const failed = <T = never>(message: string): BindingResult<T> => ({ ok: false, message });
const bindingIdentity = ({ runsRoot, runDirectory }: Pick<SessionRunBinding, "runsRoot" | "runDirectory">): string =>
  `${runsRoot}\0${runDirectory}`;

function exactRecord(raw: unknown, keys: readonly string[]): raw is Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const actual = Object.keys(raw).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function parseBinding(raw: unknown, index: number): BindingResult<SessionRunBinding> {
  if (!exactRecord(raw, ["runId", "runsRoot", "runDirectory", "requestIds", "resultDigest"])) {
    return failed(`session run binding ${index} must contain exactly runId, runsRoot, runDirectory, requestIds, and resultDigest`);
  }
  const runId = parseOrchestrationRunId(raw.runId);
  if (!runId.ok) return failed(`session run binding ${index}: ${runId.error.message}`);
  if (typeof raw.runsRoot !== "string" || raw.runsRoot.length === 0 ||
      typeof raw.runDirectory !== "string" || raw.runDirectory.length === 0) {
    return failed(`session run binding ${index} paths must be non-empty strings`);
  }
  if (!Array.isArray(raw.requestIds) || raw.requestIds.length === 0) {
    return failed(`session run binding ${index} requestIds must be a non-empty array`);
  }
  const requestIds: RequestId[] = [];
  for (const [requestIndex, requestId] of raw.requestIds.entries()) {
    const parsed = parseRequestId(requestId);
    if (!parsed.ok) return failed(`session run binding ${index} request ${requestIndex}: ${parsed.error.message}`);
    requestIds.push(parsed.value);
  }
  if (new Set(requestIds).size !== requestIds.length) {
    return failed(`session run binding ${index} requestIds must be unique`);
  }
  if (raw.resultDigest !== null &&
      (typeof raw.resultDigest !== "string" || !/^[0-9a-f]{64}$/.test(raw.resultDigest))) {
    return failed(`session run binding ${index} resultDigest must be null or a lowercase SHA-256 digest`);
  }
  const identity = parseRunDirectoryReference(resolve(raw.runsRoot), resolve(raw.runDirectory));
  if (!identity.ok) return failed(`session run binding ${index}: ${identity.error.message}`);
  if (identity.value.runId !== runId.value) {
    return failed(`session run binding ${index} runId does not match its parsed run directory identity`);
  }
  return ok(Object.freeze({
    ...identity.value,
    requestIds: Object.freeze([...requestIds].sort()),
    resultDigest: raw.resultDigest,
  }));
}

/**
 * Parse one registry as `expectedHarness` expects it. The harness is required:
 * a registry published by the other harness is refused by name rather than read.
 */
export function parseSessionRunBindingRegistry(
  raw: unknown,
  expectedSessionId: string,
  expectedHarness: SessionBindingHarness,
): BindingResult<SessionRunBindingRegistry> {
  const sessionId = parseSessionId(expectedSessionId);
  if (sessionId === null) {
    return failed(`invalid ${HARNESS_LABEL[expectedHarness]} session id ${JSON.stringify(expectedSessionId)}`);
  }
  if (!exactRecord(raw, ["schemaVersion", "kind", "harness", "sessionId", "bindings"]) ||
      raw.schemaVersion !== 1 || raw.kind !== "session-run-bindings" || !isSessionBindingHarness(raw.harness) ||
      raw.sessionId !== sessionId || !Array.isArray(raw.bindings)) {
    return failed("session run binding registry is malformed or belongs to another session");
  }
  if (raw.harness !== expectedHarness) {
    return failed(
      `session run binding registry belongs to ${HARNESS_LABEL[raw.harness]}, not ${HARNESS_LABEL[expectedHarness]}`,
    );
  }
  const bindings: SessionRunBinding[] = [];
  for (const [index, binding] of raw.bindings.entries()) {
    const parsed = parseBinding(binding, index);
    if (!parsed.ok) return parsed;
    bindings.push(parsed.value);
  }
  const identities = bindings.map(bindingIdentity);
  if (new Set(identities).size !== identities.length) {
    return failed("session run binding registry contains duplicate run identities");
  }
  return ok(sessionRunBindingRegistry(expectedHarness, sessionId, bindings));
}

/**
 * Parse one registry as the harness it names published it. Only for a reader
 * that judges the session's runs rather than granting authority from them:
 * the SessionStart sweep, which runs for both harnesses over one directory.
 * Every authority reader names its own harness through
 * `parseSessionRunBindingRegistry`.
 */
export function parsePublishedSessionRunBindingRegistry(
  raw: unknown,
  expectedSessionId: string,
): BindingResult<SessionRunBindingRegistry> {
  const harness = isRecord(raw) ? raw["harness"] : undefined;
  return isSessionBindingHarness(harness)
    ? parseSessionRunBindingRegistry(raw, expectedSessionId, harness)
    : failed("session run binding registry names no harness this build knows");
}

/** The registry lock sits beside its registry, named from the same suffix so the two cannot drift. */
const REGISTRY_LOCK_SUFFIX = ORCHESTRATION_RUNS_SUFFIX.replace(/\.json$/, ".lock");

function registryFile(sessionId: SessionId): string {
  return `${sessionId}${ORCHESTRATION_RUNS_SUFFIX}`;
}

const sessionRunBindingRegistry = (
  harness: SessionBindingHarness,
  sessionId: SessionId,
  bindings: readonly SessionRunBinding[],
): SessionRunBindingRegistry => Object.freeze({
  schemaVersion: 1,
  kind: "session-run-bindings",
  harness,
  sessionId,
  bindings: Object.freeze([...bindings]),
});

function readRegistryFromDirectory(
  directory: AnchoredDirectory,
  harness: SessionBindingHarness,
  sessionId: SessionId,
): BindingResult<SessionRunBindingRegistry> {
  const label = HARNESS_LABEL[harness];
  let bytes: Buffer;
  try {
    bytes = readDirectoryFileNoFollow(directory, registryFile(sessionId));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return ok(sessionRunBindingRegistry(harness, sessionId, []));
    }
    return failed(`cannot read ${label} session run bindings: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return parseSessionRunBindingRegistry(JSON.parse(bytes.toString("utf-8")) as unknown, sessionId, harness);
  } catch (error) {
    return failed(`${label} session run bindings are invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Read one session's bindings as `harness` expects them; a registry another harness published is refused. */
export function readSessionRunBindings(
  directory: string,
  rawSessionId: string,
  harness: SessionBindingHarness,
): BindingResult<readonly SessionRunBinding[]> {
  const label = HARNESS_LABEL[harness];
  const sessionId = parseSessionId(rawSessionId);
  if (sessionId === null) return failed(`invalid ${label} session id ${JSON.stringify(rawSessionId)}`);
  try {
    const anchored = openBindingDirectory(directory);
    try {
      const registry = readRegistryFromDirectory(anchored, harness, sessionId);
      return registry.ok ? ok(registry.value.bindings) : registry;
    } finally {
      closeAnchoredDirectory(anchored);
    }
  } catch (error) {
    return failed(`cannot open ${label} session run binding directory: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * The binding directory is the run BASE, so it is resolved once here rather
 * than walked strictly from the filesystem root: on macOS its configured path
 * runs through the system's `/tmp` → `/private/tmp` symlink, which is layout
 * rather than attack. Every path opened BELOW the resolved base is still held
 * to the strict no-symlink rule by the anchored primitives.
 */
const openBindingDirectory = (directory: string): AnchoredDirectory =>
  openDirectoryNoFollow(ensureResolvedBaseDirectory(directory));

export async function registerSessionRunBinding(
  directory: string,
  rawSessionId: string,
  binding: unknown,
  harness: SessionBindingHarness,
): Promise<BindingResult<SessionRunBindingRegistry>> {
  const label = HARNESS_LABEL[harness];
  const sessionId = parseSessionId(rawSessionId);
  if (sessionId === null) return failed(`invalid ${label} session id ${JSON.stringify(rawSessionId)}`);
  const parsedBinding = parseBinding(binding, 0);
  if (!parsedBinding.ok) return parsedBinding;

  try {
    const base = ensureResolvedBaseDirectory(directory);
    return await withAnchoredDirectoryLock(base, `${sessionId}${REGISTRY_LOCK_SUFFIX}`, (anchored) => {
      const current = readRegistryFromDirectory(anchored, harness, sessionId);
      if (!current.ok) return current;
      const identity = bindingIdentity(parsedBinding.value);
      const previous = current.value.bindings.find((binding) => bindingIdentity(binding) === identity);
      if (previous !== undefined && previous.resultDigest !== null && parsedBinding.value.resultDigest !== null &&
          previous.resultDigest !== parsedBinding.value.resultDigest) {
        return failed(`${label} session run binding result digest conflicts with its previous completion receipt`);
      }
      const mergedBinding = previous === undefined
        ? parsedBinding.value
        : Object.freeze({
            ...parsedBinding.value,
            requestIds: Object.freeze([...new Set([...previous.requestIds, ...parsedBinding.value.requestIds])].sort()),
            resultDigest: previous.resultDigest ?? parsedBinding.value.resultDigest,
          });
      const bindings = [
        ...current.value.bindings.filter((binding) => bindingIdentity(binding) !== identity),
        mergedBinding,
      ].sort((left, right) => compareStrings(bindingIdentity(left), bindingIdentity(right)));
      const next = sessionRunBindingRegistry(harness, sessionId, bindings);
      const finalName = registryFile(sessionId);
      const stagedName = `${finalName}.staged-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
      try {
        writeDirectoryFileExclusiveNoFollow(anchored, stagedName, `${JSON.stringify(next, null, 2)}\n`);
        renameSync(anchoredChildPath(anchored, stagedName), anchoredChildPath(anchored, finalName));
      } catch (error) {
        const stagedPath = anchoredChildPath(anchored, stagedName);
        let cleanupFailure: string | null = null;
        try {
          unlinkSync(stagedPath);
        } catch (cleanupError) {
          if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") {
            cleanupFailure = `${stagedPath}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`;
          }
        }
        if (cleanupFailure === null) throw error;
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}; staged cleanup failed: ${cleanupFailure}`,
        );
      }
      return ok(next);
    });
  } catch (error) {
    return failed(`cannot publish ${label} session run binding: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Where one orchestration run lives: the pair every run-directory primitive takes. */
export type RunLocation = Readonly<{ runsRoot: string; runDirectory: string }>;

/** The explicit `LOOM_ORCHESTRATION_RUNS_ROOT` / `LOOM_ORCHESTRATION_RUN_DIR` pair, as read. */
export type ExplicitRunEnvironment = Readonly<{ runsRoot: string | undefined; runDirectory: string | undefined }>;

/**
 * The run the explicit environment names: both variables or neither. `null`
 * when neither is set; half an authority is a fault, never "unrelated".
 */
export function explicitRun(
  environment: ExplicitRunEnvironment,
  harness: SessionBindingHarness,
): BindingResult<RunLocation | null> {
  const { runsRoot, runDirectory } = environment;
  if (runsRoot === undefined && runDirectory === undefined) return ok(null);
  if (runsRoot === undefined || runDirectory === undefined) {
    return failed(`${HARNESS_LABEL[harness]} orchestration requires both run-root and run-directory authority`);
  }
  return ok(Object.freeze({ runsRoot, runDirectory }));
}

/**
 * The reads run resolution needs, each asked lazily and only when the decision
 * gets that far: the session's bindings (never when an explicit run is set),
 * and the issued identities of a run whose binding lists every requested id.
 */
export type IssuingRunReads = Readonly<{
  bindings: () => BindingResult<readonly SessionRunBinding[]>;
  issuedIdentities: (run: RunLocation) => BindingResult<readonly TaskIdentity[]>;
}>;

const describeIdentities = (identities: readonly TaskIdentity[]): string =>
  identities.map(({ requestId, contextDigest }) => `${requestId}@${contextDigest}`).join(", ");

const locationOf = ({ runsRoot, runDirectory }: RunLocation): RunLocation => Object.freeze({ runsRoot, runDirectory });

/**
 * Resolve the run that issued every one of `identities`, for both harnesses.
 *
 * An explicit run wins unchanged; the reads that later open it verify the
 * request. Otherwise the run is the one session binding
 * `resolveIssuingSessionBinding` proves issued them. The decision is pure
 * over its reads.
 */
export function resolveIssuingRun(
  explicit: RunLocation | null,
  reads: IssuingRunReads,
  identities: readonly TaskIdentity[],
  harness: SessionBindingHarness,
): BindingResult<RunLocation> {
  if (explicit !== null) return ok(locationOf(explicit));
  const binding = resolveIssuingSessionBinding(reads, identities, harness);
  return binding.ok ? ok(locationOf(binding.value)) : binding;
}

/**
 * Every session binding whose run issued every one of `identities`: each must
 * list every request id AND have issued each one under the exact context
 * digest the task names. The digest is part of the match, not a later check:
 * request ids are not unique across runs (a legacy panel request id is
 * caller-chosen), so the digest is what tells two bound runs issuing the same
 * id apart. A read that fails is a failure, never a binding left out.
 */
function issuingSessionBindings(
  reads: IssuingRunReads,
  identities: readonly TaskIdentity[],
  harness: SessionBindingHarness,
): BindingResult<readonly SessionRunBinding[]> {
  if (identities.length === 0) return failed(`${HARNESS_LABEL[harness]} session run resolution names no issued request`);
  const bindings = reads.bindings();
  if (!bindings.ok) return bindings;
  const issuing: SessionRunBinding[] = [];
  for (const binding of bindings.value) {
    if (!identities.every(({ requestId }) => binding.requestIds.includes(requestId))) continue;
    const issued = reads.issuedIdentities(binding);
    if (!issued.ok) return issued;
    const issuedAll = identities.every((identity) => issued.value.some((candidate) =>
      candidate.requestId === identity.requestId && candidate.contextDigest === identity.contextDigest));
    if (issuedAll) issuing.push(binding);
  }
  return ok(Object.freeze(issuing));
}

const noIssuingBinding = (label: string, identities: readonly TaskIdentity[]): string =>
  `no ${label} session run binding contains issued request/context authority ${describeIdentities(identities)}`;

const severalIssuingBindings = (label: string, identities: readonly TaskIdentity[]): string =>
  `multiple ${label} session run bindings contain issued request/context authority ${describeIdentities(identities)}`;

/**
 * The one session binding whose run issued every one of `identities`, for a
 * shell that keeps the binding itself (Pi keys its review witnesses by it).
 * None or several matching bindings fail closed. The decision is pure over
 * its reads.
 */
export function resolveIssuingSessionBinding(
  reads: IssuingRunReads,
  identities: readonly TaskIdentity[],
  harness: SessionBindingHarness,
): BindingResult<SessionRunBinding> {
  const issuing = issuingSessionBindings(reads, identities, harness);
  if (!issuing.ok) return issuing;
  const label = HARNESS_LABEL[harness];
  if (issuing.value.length === 1) return ok(issuing.value[0]);
  return failed(issuing.value.length === 0 ? noIssuingBinding(label, identities) : severalIssuingBindings(label, identities));
}

/**
 * Which run issued a request, as a closed answer for a caller that must tell
 * "no run issued it" apart from every other failure:
 *  - `resolved`: the explicit run, or the one session binding that issued it;
 *  - `unknown`: no binding of this session issued it;
 *  - `ambiguous`: several did (request ids are not unique across runs), named;
 *  - `unreadable`: the explicit pair is half set, or the registry or a bound
 *    run cannot be read, so no run can be chosen.
 */
export type IssuingRunResolution =
  | Readonly<{ kind: "resolved"; run: RunLocation }>
  | Readonly<{ kind: "unknown"; message: string }>
  | Readonly<{ kind: "ambiguous"; runs: readonly RunLocation[]; message: string }>
  | Readonly<{ kind: "unreadable"; message: string }>;

const unreadableRun = (message: string): IssuingRunResolution => Object.freeze({ kind: "unreadable" as const, message });

/** The resolution `issuing` (the bound runs that issued the request) gives. */
function resolutionOf(
  issuing: readonly RunLocation[],
  unknown: string,
  ambiguous: string,
): IssuingRunResolution {
  if (issuing.length === 1) return Object.freeze({ kind: "resolved" as const, run: issuing[0] });
  if (issuing.length === 0) return Object.freeze({ kind: "unknown" as const, message: unknown });
  return Object.freeze({ kind: "ambiguous" as const, runs: Object.freeze([...issuing]), message: ambiguous });
}

/**
 * `resolveIssuingRun` as an `IssuingRunResolution`: the same explicit-run
 * precedence and the same digest-exact binding match, for a gate that lets
 * only `unknown` — a spawn no run issued — pass and refuses every other
 * failure (Claude's duplicate-spawn pre-check). Pure over its reads.
 */
export function classifyIssuingRun(
  explicit: BindingResult<RunLocation | null>,
  reads: IssuingRunReads,
  identities: readonly TaskIdentity[],
  harness: SessionBindingHarness,
): IssuingRunResolution {
  if (!explicit.ok) return unreadableRun(explicit.message);
  if (explicit.value !== null) return Object.freeze({ kind: "resolved" as const, run: locationOf(explicit.value) });
  const issuing = issuingSessionBindings(reads, identities, harness);
  if (!issuing.ok) return unreadableRun(issuing.message);
  const label = HARNESS_LABEL[harness];
  return resolutionOf(issuing.value.map(locationOf), noIssuingBinding(label, identities), severalIssuingBindings(label, identities));
}

/**
 * Which run issued the request a `LOOM_REVIEW_REQUEST` marker names: the
 * id-only arm of run resolution (loom#258). A marker carries no context
 * digest — the text it stands for is recomposed from the run — so only the
 * request id can choose the run. Same precedence as `resolveIssuingRun`: an
 * explicit run wins unchanged — the expansion that opens it proves the
 * request is issued there — and only otherwise are the session's bindings
 * read. Pure over its reads.
 */
export function resolveRequestIssuingRun(
  explicit: BindingResult<RunLocation | null>,
  bindings: () => BindingResult<readonly SessionRunBinding[]>,
  requestId: RequestId,
  harness: SessionBindingHarness,
): IssuingRunResolution {
  if (!explicit.ok) return unreadableRun(explicit.message);
  if (explicit.value !== null) return Object.freeze({ kind: "resolved" as const, run: locationOf(explicit.value) });
  const read = bindings();
  if (!read.ok) return unreadableRun(read.message);
  const issuing = read.value.filter((binding) => binding.requestIds.includes(requestId)).map(locationOf);
  const label = HARNESS_LABEL[harness];
  return resolutionOf(
    issuing,
    `no ${label} session run binding issued request ${requestId}`,
    `${issuing.length} ${label} session run bindings issued request ${requestId}: ${issuing.map(({ runDirectory }) => runDirectory).join(", ")}`,
  );
}

/** The production `issuedIdentities` read: the run's reserved requests. */
export function readIssuedIdentities(run: RunLocation): BindingResult<readonly TaskIdentity[]> {
  const opened = openRegisteredRunDirectory(run.runsRoot, run.runDirectory);
  if (!opened.ok) return failed(opened.error.message);
  const issued = opened.value.readIssuedRequests();
  return issued.ok ? ok(issued.value) : failed(issued.error.message);
}
