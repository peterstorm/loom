/**
 * `orchestration relocate-phase-artifacts` (ADR-0106): re-anchor the Phase
 * Artifact paths a TaskGraph recorded as absolute paths under a former
 * checkout, so a run handed to another worktree or machine reads its spec and
 * plan again instead of failing every brief and gate on a path that does not
 * exist here.
 *
 * The TaskGraph stores Phase Artifacts project-relative (`parsePhaseArtifact`).
 * A graph written before that rule could hold an absolute `plan_file` (an
 * agent that named its write by absolute path), which binds the run to one
 * checkout's location on one machine. The operator names the former root;
 * the engine never guesses it from the path's shape.
 *
 * Every absolute Phase Artifact path (`spec_file`, `plan_file`, each
 * `phase_artifacts` entry) must resolve inside the former root or the current
 * Project Boundary, and is rewritten as its project-relative path; the
 * rewritten `spec_file`/`plan_file` must still parse as that artifact, and
 * every rewritten file must exist in this checkout. Anything else refuses the
 * whole relocation and changes nothing. A graph with no absolute artifact path
 * is `unchanged`, so a replay is a no-op. One audit entry records each
 * rewrite.
 *
 * Pure: the shell observes the Project Boundary and file presence, proves
 * quiescence and commits under the lock.
 */

import { isFlagToken } from "./cli-flag-token";
import { nonEmpty, type DomainResult, type NonEmpty } from "./orchestration-contract";
import {
  absolutePath,
  parsePhaseArtifact,
  parseSpecArtifactDirectory,
  projectRelativePath,
  type PhaseArtifactKind,
  type ProjectRelativePath,
} from "./phase-artifact-paths";
import { isExactRecord } from "./plain-record";
import { parsePlanEditReason } from "./wave-plan-edit";
import { PHASES, type Phase, type PhaseArtifactRelocation, type PhaseArtifactRewrite, type PhaseArtifactField, type TaskGraph } from "../types";

export const RELOCATE_PHASE_ARTIFACTS_USAGE =
  "Usage: helper orchestration relocate-phase-artifacts --from <former project root> --reason <text>";

declare const FORMER_PROJECT_ROOT: unique symbol;
/** An absolute, normalized directory the operator names as the checkout the graph was written in. */
export type FormerProjectRoot = string & { readonly [FORMER_PROJECT_ROOT]: true };

export type PhaseArtifactRelocationRequest = Readonly<{ from: FormerProjectRoot; reason: string }>;

/** What the shell observed: where this checkout is, and which files it holds. */
export type PhaseArtifactRelocationContext = Readonly<{
  projectRoot: string;
  /** Whether a project-relative path names a regular file in this checkout. */
  isFile: (path: ProjectRelativePath) => boolean;
}>;

export type PhaseArtifactRelocationRefusal = Readonly<{
  kind:
    /** A live Wave Gate run's review epoch binds the current paths. */
    | "live-wave-gate"
    /** An absolute path lies under neither the former root nor this checkout. */
    | "outside-former-root"
    /** The rewritten `spec_file`/`plan_file` is no longer that artifact. */
    | "not-a-phase-artifact"
    /** The rewritten path names no file in this checkout. */
    | "missing-in-checkout"
    | "invalid-spec-dir";
  message: string;
}>;

export type PhaseArtifactRelocationOutcome =
  | Readonly<{ kind: "relocated"; graph: TaskGraph; audit: PhaseArtifactRelocation }>
  | Readonly<{ kind: "unchanged" }>;

const freeze = Object.freeze;
const refuse = (
  kind: PhaseArtifactRelocationRefusal["kind"],
  message: string,
): DomainResult<never, PhaseArtifactRelocationRefusal> => freeze({ ok: false as const, error: freeze({ kind, message }) });

/** Exactly one absolute `--from` and one non-blank `--reason`. */
export function parsePhaseArtifactRelocationArgs(
  args: readonly string[],
): DomainResult<PhaseArtifactRelocationRequest, string> {
  const fail = (problem: string) => freeze({ ok: false as const, error: `${problem}. ${RELOCATE_PHASE_ARTIFACTS_USAGE}` });
  const values = new Map<"--from" | "--reason", string>();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag !== "--from" && flag !== "--reason") return fail(`unknown argument '${flag}'`);
    const value = args[index + 1];
    if (value === undefined || isFlagToken(value)) return fail(`${flag} needs a value`);
    if (values.has(flag)) return fail(`${flag} is given twice`);
    values.set(flag, flag === "--reason" ? value.trim() : value);
    index += 1;
  }
  const from = values.get("--from");
  if (from === undefined) return fail("--from must name the checkout root the TaskGraph was written in");
  const root = absolutePath(from);
  if (root === null) return fail(`--from '${from}' must be an absolute path`);
  const reason = values.get("--reason");
  if (reason === undefined) return fail("--reason must say why the artifacts move");
  const parsedReason = parsePlanEditReason(reason);
  if (!parsedReason.ok) return fail(`--reason ${parsedReason.error}`);
  return freeze({
    ok: true as const,
    value: freeze({ from: root as FormerProjectRoot, reason: parsedReason.value }),
  });
}

type RecordedArtifactPath = Readonly<{ field: PhaseArtifactField; path: string }>;

/** The path `field` records, as a one-element list, or none when it records no path. */
const recordedAt = (field: PhaseArtifactField, path: string | null | undefined): readonly RecordedArtifactPath[] =>
  typeof path === "string" && path.length > 0 ? [freeze({ field, path })] : [];

/** Every Phase Artifact path the graph records, by the field that holds it. */
function recordedArtifactPaths(graph: TaskGraph): readonly RecordedArtifactPath[] {
  return freeze([
    ...recordedAt("spec_file", graph.spec_file),
    ...recordedAt("plan_file", graph.plan_file),
    ...PHASES.flatMap((phase: Phase) => recordedAt(`phase_artifacts.${phase}`, graph.phase_artifacts[phase])),
  ]);
}

/** The checkout root a path recorded under `<root>/.claude/…` suggests, or null. A hint for the operator, never applied. */
function formerRootHint(path: string): string | null {
  const at = path.lastIndexOf("/.claude/");
  return at > 0 ? path.slice(0, at) : null;
}

/**
 * Why the spec or plan `graph` names cannot be read in the checkout at
 * `projectRoot` (an absolute path outside it, recorded under another
 * checkout), naming the relocation that repairs it; null when both resolve
 * here.
 */
export function foreignDocumentsRefusal(
  graph: Pick<TaskGraph, "spec_file" | "plan_file">,
  projectRoot: string,
): string | null {
  const foreign = [...recordedAt("spec_file", graph.spec_file), ...recordedAt("plan_file", graph.plan_file)].filter(({ path }) => absolutePath(path) !== null && projectRelativePath(path, projectRoot) === null);
  const [first] = foreign;
  if (first === undefined) return null;
  const named = foreign.map(({ field, path }) => `${field} ${path}`).join(" and ");
  return `${named} was recorded under another checkout, outside this one (${projectRoot}); re-anchor it with ` +
    `helper orchestration relocate-phase-artifacts --from ${formerRootHint(first.path) ?? "<former project root>"} ` +
    `--reason "<why the run moved>"`;
}

/** The artifact kind a field must still parse as after relocation, when it has one. */
const requiredKind = (field: PhaseArtifactField): PhaseArtifactKind | null =>
  field === "spec_file" ? "spec" : field === "plan_file" ? "plan" : null;

/**
 * The path `path` names, relative to this checkout: under the former root
 * first (the cross-checkout case), then under this checkout itself (an
 * absolute path recorded in place).
 */
const relocated = (path: string, from: FormerProjectRoot, projectRoot: string): ProjectRelativePath | null =>
  projectRelativePath(path, from) ?? projectRelativePath(path, projectRoot);

function rewriteOf(
  recorded: RecordedArtifactPath,
  request: PhaseArtifactRelocationRequest,
  context: PhaseArtifactRelocationContext,
  specDir: string,
): DomainResult<PhaseArtifactRewrite, PhaseArtifactRelocationRefusal> {
  const { field, path } = recorded;
  const after = relocated(path, request.from, context.projectRoot);
  if (after === null) {
    return refuse("outside-former-root",
      `${field} ${path} is under neither --from ${request.from} nor this checkout ${context.projectRoot}`);
  }
  const kind = requiredKind(field);
  if (kind !== null && parsePhaseArtifact(after, specDir, context.projectRoot)?.kind !== kind) {
    return refuse("not-a-phase-artifact", `${field} ${path} relocates to ${after}, which is not the run's ${kind} artifact`);
  }
  if (!context.isFile(after)) {
    return refuse("missing-in-checkout", `${field} ${path} relocates to ${after}, which is not a file in ${context.projectRoot}`);
  }
  return freeze({ ok: true as const, value: freeze({ field, before: path, after }) });
}

/** The one constructor of a relocation audit entry; `parsePhaseArtifactRelocation` uses it too. */
export function phaseArtifactsRelocatedEntry(
  from: string,
  reason: string,
  rewrites: NonEmpty<PhaseArtifactRewrite>,
): PhaseArtifactRelocation {
  return freeze({ schemaVersion: 1 as const, kind: "phase-artifacts-relocated" as const, from, reason, rewrites });
}

const RELOCATION_FIELDS = ["schemaVersion", "kind", "from", "reason", "rewrites"] as const;
const REWRITE_FIELDS = ["field", "before", "after"] as const;

/** `raw` as a field that names a Phase Artifact, or null. */
function parsePhaseArtifactField(raw: unknown): PhaseArtifactField | null {
  if (raw === "spec_file" || raw === "plan_file") return raw;
  if (typeof raw !== "string" || !raw.startsWith("phase_artifacts.")) return null;
  const phase = raw.slice("phase_artifacts.".length);
  return (PHASES as readonly string[]).includes(phase) ? (raw as PhaseArtifactField) : null;
}

function parseRewrite(raw: unknown, label: string): DomainResult<PhaseArtifactRewrite, string> {
  const fail = (problem: string) => freeze({ ok: false as const, error: `${label} ${problem}` });
  if (!isExactRecord(raw, REWRITE_FIELDS)) return fail("must be exactly {field, before, after}");
  const field = parsePhaseArtifactField(raw.field);
  if (field === null) return fail("field must be spec_file, plan_file or phase_artifacts.<phase>");
  // The path exactly as the TaskGraph recorded it: absolute, in whatever spelling.
  if (typeof raw.before !== "string" || absolutePath(raw.before) === null) return fail("before must be an absolute path");
  // Canonical project-relative: unchanged when parsed again under any root.
  const after = typeof raw.after === "string" ? projectRelativePath(raw.after, "/") : null;
  if (after === null || after !== raw.after) return fail("after must be a canonical project-relative path");
  return freeze({ ok: true as const, value: freeze({ field, before: raw.before, after }) });
}

/** One stored relocation audit (ADR-0106), rebuilt through its one constructor. */
export function parsePhaseArtifactRelocation(raw: unknown, label: string): DomainResult<PhaseArtifactRelocation, string> {
  const fail = (problem: string) => freeze({ ok: false as const, error: `${label} ${problem}` });
  if (!isExactRecord(raw, RELOCATION_FIELDS)) {
    return fail(`must be exactly {${RELOCATION_FIELDS.join(", ")}}`);
  }
  if (raw.schemaVersion !== 1 || raw.kind !== "phase-artifacts-relocated") return fail("has invalid schema or kind");
  if (typeof raw.from !== "string" || absolutePath(raw.from) !== raw.from) return fail("from must be a normalized absolute path");
  const reason = parsePlanEditReason(raw.reason);
  if (!reason.ok) return fail(`reason ${reason.error}`);
  if (!Array.isArray(raw.rewrites)) return fail("rewrites must be an array");
  const entries: readonly unknown[] = raw.rewrites;
  const rewrites: PhaseArtifactRewrite[] = [];
  for (const [index, entry] of entries.entries()) {
    const rewrite = parseRewrite(entry, `rewrites[${index}]`);
    if (!rewrite.ok) return fail(rewrite.error);
    if (rewrites.some(({ field }) => field === rewrite.value.field)) return fail(`rewrites ${rewrite.value.field} twice`);
    rewrites.push(rewrite.value);
  }
  const audited = nonEmpty(rewrites);
  if (audited === null) return fail("rewrites must name at least one path");
  return freeze({ ok: true as const, value: phaseArtifactsRelocatedEntry(raw.from, reason.value, audited) });
}

function withRewrite(graph: TaskGraph, rewrite: PhaseArtifactRewrite): TaskGraph {
  if (rewrite.field === "spec_file") return { ...graph, spec_file: rewrite.after };
  if (rewrite.field === "plan_file") return { ...graph, plan_file: rewrite.after };
  const phase = rewrite.field.slice("phase_artifacts.".length) as Phase;
  return { ...graph, phase_artifacts: freeze({ ...graph.phase_artifacts, [phase]: rewrite.after }) };
}

/**
 * The Wave Gate run whose review epoch still binds `spec_file`/`plan_file`,
 * or null. A `terminal-abandoned` tombstone is no longer authority (the rule
 * `reopenableWave` and the spec-trace amendment apply too): the successor
 * install retires its epoch, so relocating under it is what lets that
 * successor start. Without a registration, a leftover epoch still refuses.
 */
function liveReviewRunId(graph: TaskGraph): string | null {
  const active = graph.active_wave_gate;
  if (active !== undefined) return active.terminalOutcome?.kind === "terminal-abandoned" ? null : active.runId;
  return graph.wave_review_epoch?.runId ?? null;
}

/**
 * Re-anchor every absolute Phase Artifact path of `graph` under this
 * checkout, or refuse naming the first path that cannot be, changing nothing.
 */
export function relocatePhaseArtifacts(
  graph: TaskGraph,
  request: PhaseArtifactRelocationRequest,
  context: PhaseArtifactRelocationContext,
): DomainResult<PhaseArtifactRelocationOutcome, PhaseArtifactRelocationRefusal> {
  const absolute = recordedArtifactPaths(graph).filter(({ path }) => absolutePath(path) !== null);
  if (absolute.length === 0) return freeze({ ok: true as const, value: freeze({ kind: "unchanged" as const }) });
  const live = liveReviewRunId(graph);
  if (live !== null) {
    return refuse("live-wave-gate",
      `Wave Gate run ${live} is live and its review epoch binds the recorded paths; complete or abandon it, then relocate`);
  }
  const specDir = parseSpecArtifactDirectory(graph.spec_dir);
  if (!specDir.ok) return refuse("invalid-spec-dir", specDir.message);
  const rewrites: PhaseArtifactRewrite[] = [];
  for (const recorded of absolute) {
    const rewrite = rewriteOf(recorded, request, context, specDir.value);
    if (!rewrite.ok) return rewrite;
    rewrites.push(rewrite.value);
  }
  const audited = nonEmpty(rewrites);
  if (audited === null) return freeze({ ok: true as const, value: freeze({ kind: "unchanged" as const }) });
  const audit = phaseArtifactsRelocatedEntry(request.from, request.reason, audited);
  const moved = audited.reduce(withRewrite, graph);
  return freeze({
    ok: true as const,
    value: freeze({
      kind: "relocated" as const,
      graph: freeze({ ...moved, phase_artifact_relocations: freeze([...(graph.phase_artifact_relocations ?? []), audit]) }),
      audit,
    }),
  });
}
