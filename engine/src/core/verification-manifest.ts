/** Pure parsing and authority construction for the operator verification manifest. */

import { isMatching, match } from "ts-pattern";
import { compareStrings } from "./ordering";
import { COMPLETION_REPORT_ROOT } from "./engine-owned-paths";
import {
  FULL_TIER_LINT_CHECK_ID_TEXT,
  OWNER_VERIFICATION_CHECK_ID_TEXT,
  createAuthorizedWaveCompletionSuite,
  parseAuthorizedWaveCompletionCheck,
  type AcceptedWaveCompletionReceipt,
  type AuthorizedWaveCompletionCheck,
  type AuthorizedWaveCompletionSuite,
  type CompletionCheckId,
  type CompletionTimeoutMs,
  type ReportPolicy,
  type RepositoryRelativePath,
} from "./completion-suite";
import { withRaisedLimit, type CompletionTimeLimitRaise } from "./completion-time-limits";
import {
  parseArtifactDigest,
  type ArtifactDigest,
  type DomainResult,
  type NonEmpty,
} from "./orchestration-contract";
import { mapNonEmpty, nonEmpty, nonEmptyOf } from "./orchestration-contract/identity";
import { canonicalJson, parseReviewPath, type JsonValue, type ReviewPath } from "./review-packet";
import { sha256Bytes, sha256Hex } from "./digest";
import {
  ATTEMPT_WORKTREES_USES,
  mayCopyIntoAttempt,
  SHARED_MAIN_TREE,
  type AttemptWorktreesSetting,
} from "./attempt-worktrees-setting";
import { DISTILL_PASS_SETTINGS, type DistillPassSetting } from "./distill-pass-setting";
import {
  collectDenseArray,
  exactRecordErrors,
  isPlainRecord,
  parseExactRecord,
  toElementResult,
  type ElementResult,
  type UnknownRecord,
} from "./plain-record";
import {
  DEFAULT_TEST_FILE_SUFFIXES,
  ENGINE_DEFAULT_TEST_FILES,
  JAVA_TEST_SOURCE_ROOT,
  namesJavaTestFiles,
  supportRootPrefixOf,
  type EngineDefaultTestFiles,
  type FrozenTestFiles,
  type SupportRootPrefix,
  type TestFileRule,
  type TestSupportRoot,
  type ToolchainTestFiles,
} from "./test-file-classification";
import type { OwnerCheckAuthority } from "./owner-check-authority";

export const VERIFICATION_MANIFEST_SOURCE_PATH = ".loom/verification-manifest.json" as const;
export const VERIFICATION_MANIFEST_SCHEMA_VERSION = 1 as const;
/** Source schema 2 adds the optional `acceptanceRunner`, `affectedRunner`,
 *  `toolchains`, `testFileSuffixes`, `testSupportRoots`, `distillPass` and
 *  `taskMutationCheck`; schema 1 stays valid and means none of them. */
export const VERIFICATION_MANIFEST_RUNNER_SCHEMA_VERSION = 2 as const;
export const VERIFICATION_MANIFEST_KIND = "loom-verification-manifest" as const;

type ProjectWaveCompletionCheck = Extract<AuthorizedWaveCompletionCheck, { readonly kind: "project-command" }>;

type EngineDefaultSource = Readonly<{ kind: "engine-default" }>;
type OperatorFileSource = Readonly<{
  kind: "operator-file";
  path: typeof VERIFICATION_MANIFEST_SOURCE_PATH;
  digest: ArtifactDigest;
}>;

export type VerificationManifestSource = EngineDefaultSource | OperatorFileSource;

export type VerificationManifestCheck = Readonly<{
  id: CompletionCheckId;
  scope: "wave";
  executable: string;
  args: readonly string[];
  cwd: RepositoryRelativePath;
  timeoutMs: CompletionTimeoutMs;
  report: ReportPolicy;
  /** Schema 2: the paths that cannot affect the check (ADR-0194). */
  unaffectedBy?: ProjectWaveCompletionCheck["unaffectedBy"];
}>;

/** The one whole argument the acceptance runner's file list replaces. */
export const ACCEPTANCE_RUNNER_FILES_PLACEHOLDER = "{files}" as const;
/** The check id the runner's expanded command carries through the completion runner. */
export const ACCEPTANCE_RUNNER_CHECK_ID = "project:acceptance-runner" as const;
/** The Acceptance Stop Check runs inside a SubagentStop hook whose own timeout
 *  is 300 s (hooks.json); a run must finish well inside it. */
export const MAX_ACCEPTANCE_RUNNER_TIMEOUT_MS = 240_000;
/** The check id the affected runner's expanded command carries through the completion runner. */
export const AFFECTED_RUNNER_CHECK_ID = "project:affected-runner" as const;
/**
 * The longest `affectedRunner.timeoutMs` a manifest may declare. Declared here,
 * by the parser that enforces it: CT-2's types file
 * (`affected-stop-check-types.ts`) re-exports it, and the import runs only that
 * way round, because the types file imports `../types`, which imports this
 * module. A change set touching a hub module selects thousands of related tests
 * (the slice 2 pilot measured 138 s), so the cap matches the acceptance cap.
 * Each cap bounds one runner; the two run in sequence, and the stop shell
 * launches the affected runner only when the time left before its deadline
 * still holds the runner's whole timeout.
 */
export const MAX_AFFECTED_RUNNER_TIMEOUT_MS = 240_000;

/**
 * The operator-declared command that runs only some acceptance files: exactly
 * one whole `{files}` argument the engine replaces with the file paths, one
 * argument each, and a JUnit report beneath the protected report root. It is
 * the only way the Acceptance Stop Check runs anything; absent means the check
 * is off.
 */
export type AcceptanceRunner = Readonly<{
  executable: string;
  args: readonly string[];
  cwd: RepositoryRelativePath;
  timeoutMs: CompletionTimeoutMs;
  report: Extract<ReportPolicy, { kind: "required-file" }>;
}>;

/** The operator-declared affected-test runner (I7): the acceptance runner's
 *  shape and form checks, capped at `MAX_AFFECTED_RUNNER_TIMEOUT_MS`. CT-2's
 *  types file re-exports it. */
export type AffectedRunner = AcceptanceRunner;

/** A runner that runs one test file by itself. It has no `cwd`: it launches where the affected runner it stands beside does. */
export type FileRunner = Omit<AcceptanceRunner, "cwd">;

/** One toolchain beside the project's own: its directory, what names its tests there, and what runs them (ADR-0207). */
export type DeclaredToolchain = Readonly<{
  directory: SupportRootPrefix;
  testFileSuffixes: NonEmpty<string>;
  affectedRunner: AffectedRunner;
}>;

/** The frozen runner of one toolchain's directory. Its suffixes are the frozen classification's. */
export type ToolchainRunner = Readonly<{ directory: SupportRootPrefix; runner: AffectedRunner }>;

/** One toolchain whole, as a freeze seals it: `toolchainRunners` and `testFiles.toolchains` are both written from it. */
type FrozenToolchain = ToolchainRunner & ToolchainTestFiles;

/** The `affectedRunner` and the toolchains beside it, which cannot stand without it (ADR-0207). */
type RunnerPair<Toolchain> =
  | Readonly<{ affectedRunner: AffectedRunner | null; toolchains: null }>
  | Readonly<{ affectedRunner: AffectedRunner; toolchains: NonEmpty<Toolchain> }>;

/** `RunnerPair` as an operator declares it: a key only for what is declared. */
type DeclaredRunnerKeys =
  | Readonly<{ affectedRunner?: AffectedRunner; toolchains?: never }>
  | Readonly<{
      affectedRunner: AffectedRunner;
      /** The other toolchains of the repository, each owning one directory (ADR-0207). */
      toolchains: NonEmpty<DeclaredToolchain>;
    }>;

/** `RunnerPair` as a frozen manifest stores it. */
export type FrozenRunnerKeys =
  | Readonly<{ affectedRunner?: AffectedRunner; toolchainRunners?: never }>
  | Readonly<{
      affectedRunner: AffectedRunner;
      /** What runs each directory's files of `testFiles.toolchains`, in the same order (ADR-0207). `toolchains.ts` reads it. */
      toolchainRunners: NonEmpty<ToolchainRunner>;
    }>;

type VerificationManifestBase = Readonly<{
  kind: typeof VERIFICATION_MANIFEST_KIND;
  checks: readonly VerificationManifestCheck[];
}>;

/** The operator's `taskMutationCheck` manifest setting (ADR-0071); absent reads as `on`. */
export const TASK_MUTATION_CHECK_SETTINGS = ["on", "off"] as const;
export type TaskMutationCheckSetting = (typeof TASK_MUTATION_CHECK_SETTINGS)[number];

/** Schema 1 cannot declare a runner, test-file suffixes or either switch;
 *  schema 2 may, and carries each key only when the operator declares it. */
export type VerificationManifest =
  | VerificationManifestBase & Readonly<{
      schemaVersion: typeof VERIFICATION_MANIFEST_SCHEMA_VERSION;
      acceptanceRunner?: never;
      affectedRunner?: never;
      toolchains?: never;
      testFileSuffixes?: never;
      testSupportRoots?: never;
      distillPass?: never;
      taskMutationCheck?: never;
      attemptWorktrees?: never;
    }>
  | VerificationManifestBase & DeclaredRunnerKeys & Readonly<{
      schemaVersion: typeof VERIFICATION_MANIFEST_RUNNER_SCHEMA_VERSION;
      acceptanceRunner?: AcceptanceRunner;
      testFileSuffixes?: NonEmpty<string>;
      /** Repository-relative directories whose files are Test Support Files (ADR-0152). */
      testSupportRoots?: NonEmpty<SupportRootPrefix>;
      /** Whether population adds each Wave's Distill Task (ADR-0068); absent means `on`. */
      distillPass?: DistillPassSetting;
      /** Whether a Task's stop asks for its mutation check (ADR-0071); absent means `on`. */
      taskMutationCheck?: TaskMutationCheckSetting;
      /** Whether a Task attempt works in a worktree of its own (ADR-0167); absent means it does not. */
      attemptWorktrees?: AttemptWorktreesSetting;
    }>;

type FrozenVerificationManifestBase = Readonly<{
  schemaVersion: typeof VERIFICATION_MANIFEST_SCHEMA_VERSION;
  kind: "frozen-verification-manifest";
  manifestDigest: ArtifactDigest;
}>;

/**
 * The engine-default form authorizes nothing: no project check and no runner.
 * An operator-file form's runners are absent on graphs frozen before they
 * existed, and whenever the operator declared none: either way that stop
 * check is off.
 *
 * `testFiles` is the frozen test-file classification (FR-014). Every freeze
 * made since it existed carries it, the engine default included; only a
 * TaskGraph frozen before it lacks it, and that absence is exactly the
 * pre-I6 era. Its `supportRoots` (ADR-0152) appear only under an operator
 * file: the Java root beside a `.java` suffix, and the operator's declared
 * `testSupportRoots`. A manifest with no operator file carries the engine
 * default with no root (`EngineDefaultTestFiles`); an operator file that
 * declares roots but no suffixes carries the `engine-default` suffix label
 * with its roots.
 *
 * `distillPass` is the operator's distill-pass switch (ADR-0068), frozen only
 * when the operator file declares it; `distillPassSetting` reads it, absent
 * as `on`. The engine default declares nothing, so it never carries one.
 *
 * `taskMutationCheck` is the operator's Task-mutation-check switch (ADR-0071),
 * frozen and read the same way (`taskMutationCheckSetting`).
 *
 * `attemptWorktrees` is the operator's switch for attempts in worktrees of
 * their own (ADR-0167), frozen the same way; `attemptWorktreesSetting` reads
 * it, absent as off.
 */
export type FrozenVerificationManifest =
  | FrozenVerificationManifestBase & Readonly<{
      source: EngineDefaultSource;
      projectChecks: readonly [];
      acceptanceRunner?: never;
      affectedRunner?: never;
      toolchainRunners?: never;
      testFiles?: EngineDefaultTestFiles;
      distillPass?: never;
      taskMutationCheck?: never;
      attemptWorktrees?: never;
    }>
  | FrozenVerificationManifestBase & FrozenRunnerKeys & Readonly<{
      source: OperatorFileSource;
      projectChecks: readonly ProjectWaveCompletionCheck[];
      acceptanceRunner?: AcceptanceRunner;
      testFiles?: FrozenTestFiles;
      distillPass?: DistillPassSetting;
      taskMutationCheck?: TaskMutationCheckSetting;
      attemptWorktrees?: AttemptWorktreesSetting;
    }>;

/** Where one command a manifest launches starts, and what it reports. */
type LaunchedCommand = Readonly<{ cwd: RepositoryRelativePath; report: ReportPolicy }>;

/** Every command a frozen manifest launches: each project check, then the acceptance runner, the affected runner and each toolchain's. */
export const launchedCommands = (manifest: FrozenVerificationManifest): readonly LaunchedCommand[] => [
  ...manifest.projectChecks.map(({ cwd, reportPolicy }) => ({ cwd, report: reportPolicy })),
  ...[manifest.acceptanceRunner, manifest.affectedRunner, ...(manifest.toolchainRunners ?? []).map(({ runner }) => runner)]
    .flatMap((runner) => (runner === undefined ? [] : [{ cwd: runner.cwd, report: runner.report }])),
];

/**
 * Whether population adds the Distill Tasks under this frozen manifest: the
 * operator's declared setting, or `on` when none was declared (and for a
 * TaskGraph that carries no manifest at all).
 */
export const distillPassSetting = (manifest: FrozenVerificationManifest | undefined): DistillPassSetting =>
  manifest?.distillPass ?? "on";

/**
 * Whether a Task's stop asks for its mutation check under this frozen
 * manifest: the operator's declared setting, or `on` when none was declared
 * (and for a TaskGraph that carries no manifest at all).
 */
export const taskMutationCheckSetting = (manifest: FrozenVerificationManifest | undefined): TaskMutationCheckSetting =>
  manifest?.taskMutationCheck ?? "on";

/** Whether attempts work in worktrees of their own under this frozen manifest, and what is copied into them; off when it declares nothing. */
export const attemptWorktreesSetting = (manifest: FrozenVerificationManifest | undefined): AttemptWorktreesSetting =>
  manifest?.attemptWorktrees ?? SHARED_MAIN_TREE;

/** Whether each attempt of the project works in a worktree of its own. */
export const isolatesAttempts = (manifest: FrozenVerificationManifest | undefined): boolean => attemptWorktreesSetting(manifest).use === "on";

/**
 * A manifest frozen since the test-file classification existed: its
 * `testFiles` is required (ADR-0025). Every post-feature freezer
 * (`defaultVerificationManifest`, `freezeVerificationManifest`) returns one,
 * so a freeze path that dropped the classification, and with it quietly
 * turned I6 off for every graph it froze, no longer typechecks. The wider
 * `FrozenVerificationManifest` is what a TaskGraph frozen before the
 * classification existed reads back as, and what
 * `preI6DefaultVerificationManifest` deliberately returns.
 */
export type I6EraVerificationManifest = FrozenVerificationManifest & Readonly<{ testFiles: FrozenTestFiles }>;

export type ProjectVerificationCoverage =
  | Readonly<{
      kind: "not-configured";
      reason: "engine-default" | "empty-operator-manifest" | "historical-unknown";
    }>
  | Readonly<{ kind: "configured"; checkIds: NonEmpty<CompletionCheckId> }>;

/** Coverage is configuration, not acceptance. History retains the roster but not source provenance. */
export function deriveProjectVerificationCoverage(
  authority: FrozenVerificationManifest | AcceptedWaveCompletionReceipt,
): ProjectVerificationCoverage {
  const { checkIds, emptyReason } = match(authority)
    .with({ kind: "frozen-verification-manifest" }, (manifest) => ({
      checkIds: manifest.projectChecks.map((check) => check.checkId),
      emptyReason: match(manifest.source)
        .with({ kind: "engine-default" }, () => "engine-default" as const)
        .with({ kind: "operator-file" }, () => "empty-operator-manifest" as const)
        .exhaustive(),
    }))
    .with({ kind: "accepted-wave-completion-suite" }, (receipt) => ({
      checkIds: receipt.checks
        .filter((check) => check.checkId !== FULL_TIER_LINT_CHECK_ID_TEXT && check.checkId !== OWNER_VERIFICATION_CHECK_ID_TEXT)
        .map((check) => check.checkId),
      emptyReason: "historical-unknown" as const,
    }))
    .exhaustive();
  const [head, ...tail] = checkIds.toSorted(compareStrings);
  return head === undefined
    ? freeze({ kind: "not-configured", reason: emptyReason })
    : freeze({ kind: "configured", checkIds: Object.freeze([head, ...tail] as const) });
}

export function renderProjectVerificationCoverage(coverage: ProjectVerificationCoverage): string {
  return match(coverage)
    .with({ kind: "configured" }, ({ checkIds }) =>
      `Project verification checks configured: ${checkIds.join(", ")} (configuration is not a pass).`)
    .with({ kind: "not-configured" }, ({ reason }) => match(reason)
      .with("engine-default", () => "Project verification NOT CONFIGURED (engine-default: source absent at population; reserved checks only).")
      .with("empty-operator-manifest", () => "Project verification NOT CONFIGURED (empty-operator-manifest: operator configured zero project checks; reserved checks only).")
      .with("historical-unknown", () => "Project verification NOT CONFIGURED (historical-unknown: archived reserved checks only; source provenance unavailable).")
      .exhaustive())
    .exhaustive();
}

export type VerificationManifestError = Readonly<{
  kind: "invalid-verification-manifest";
  errors: NonEmpty<string>;
}>;

export type ActiveWaveCompletionAuthority = Readonly<{
  runId: unknown;
  wave: unknown;
  revision: unknown;
  authorityDigest: unknown;
}>;

export type VerificationManifestResult<T> = DomainResult<T, VerificationManifestError>;

type Parsed<T> = VerificationManifestResult<T>;

const freeze = <const T extends object>(value: T): Readonly<T> => Object.freeze(value);
const freezeArray = <T>(values: readonly T[]): readonly T[] => Object.freeze([...values]);
const success = <T>(value: T): Parsed<T> => freeze({ ok: true, value });
const failure = <T>(errors: readonly string[]): Parsed<T> => freeze({
  ok: false,
  error: freeze({
    kind: "invalid-verification-manifest",
    errors: nonEmpty(errors) ?? nonEmptyOf("verification manifest is invalid"),
  }),
});

function total<T>(parse: () => Parsed<T>): Parsed<T> {
  try {
    return parse();
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "unknown parser failure";
    return failure([`verification manifest input could not be inspected: ${message.slice(0, 256)}`]);
  }
}

function exactRecord(raw: unknown, fields: readonly string[], path: string): Parsed<UnknownRecord> {
  const record = parseExactRecord(raw, fields, path);
  return record.ok ? success(record.value) : failure(exactRecordErrors(record, path, "an object"));
}

function projectCheck(check: VerificationManifestCheck): ProjectWaveCompletionCheck {
  return freeze({
    kind: "project-command",
    checkId: check.id,
    scope: "wave",
    executable: check.executable,
    args: check.args,
    cwd: check.cwd,
    timeoutMs: check.timeoutMs,
    reportPolicy: check.report,
    ...(check.unaffectedBy === undefined ? {} : { unaffectedBy: check.unaffectedBy }),
  });
}

function sourceCheck(check: ProjectWaveCompletionCheck): VerificationManifestCheck {
  return freeze({
    id: check.checkId,
    scope: "wave",
    executable: check.executable,
    args: check.args,
    cwd: check.cwd,
    timeoutMs: check.timeoutMs,
    report: check.reportPolicy,
    ...(check.unaffectedBy === undefined ? {} : { unaffectedBy: check.unaffectedBy }),
  });
}

/** `optionalKeys`: the check keys beyond the fixed ones that the document's schema admits. */
function parseCheck(raw: unknown, path: string, optionalKeys: readonly "unaffectedBy"[]): Parsed<VerificationManifestCheck> {
  const declared = declaredKeys(raw, optionalKeys);
  const record = exactRecord(raw, ["id", "scope", "executable", "args", "cwd", "timeoutMs", "report", ...declared], path);
  if (!record.ok) return record;
  const authorized = parseAuthorizedWaveCompletionCheck({
    kind: "project-command",
    checkId: record.value.id,
    scope: record.value.scope,
    executable: record.value.executable,
    args: record.value.args,
    cwd: record.value.cwd,
    timeoutMs: record.value.timeoutMs,
    reportPolicy: record.value.report,
    ...(declared.length === 0 ? {} : { unaffectedBy: record.value.unaffectedBy }),
  }, path);
  if (!authorized.ok) return failure(authorized.error.errors);
  if (authorized.value.kind !== "project-command") {
    return failure([`${path} must be a project command`]);
  }
  if (authorized.value.reportPolicy.kind === "required-file" &&
      !authorized.value.reportPolicy.path.startsWith(`${COMPLETION_REPORT_ROOT}/`)) {
    return failure([
      `${path}.report.path must be a file beneath protected ${COMPLETION_REPORT_ROOT}/`,
    ]);
  }
  return success(sourceCheck(authorized.value));
}

/** A stand-in file used only to validate the runner's command shape. */
const RUNNER_SHAPE_FILE = "acceptance-runner-shape.test.ts";

/**
 * The two operator-declared runners share one shape and every form check
 * (FR-015); they differ only in their manifest key, the check id their
 * command carries, and the timeout cap their stop-hook slot allows.
 */
type RunnerRole = Readonly<{
  key: "acceptanceRunner" | "affectedRunner";
  checkId: typeof ACCEPTANCE_RUNNER_CHECK_ID | typeof AFFECTED_RUNNER_CHECK_ID;
  maxTimeoutMs: number;
}>;

const ACCEPTANCE_RUNNER_ROLE: RunnerRole = freeze({
  key: "acceptanceRunner",
  checkId: ACCEPTANCE_RUNNER_CHECK_ID,
  maxTimeoutMs: MAX_ACCEPTANCE_RUNNER_TIMEOUT_MS,
});

const AFFECTED_RUNNER_ROLE: RunnerRole = freeze({
  key: "affectedRunner",
  checkId: AFFECTED_RUNNER_CHECK_ID,
  maxTimeoutMs: MAX_AFFECTED_RUNNER_TIMEOUT_MS,
});

/** The runner's command with `files` in place of the placeholder, as authorized project-command authority. */
function runnerCheck(
  runner: Readonly<{ executable: unknown; args: readonly string[]; cwd: unknown; timeoutMs: unknown; report: unknown }>,
  files: readonly string[],
  path: string,
  role: RunnerRole,
): Parsed<ProjectWaveCompletionCheck> {
  const authorized = parseAuthorizedWaveCompletionCheck({
    kind: "project-command",
    checkId: role.checkId,
    scope: "wave",
    executable: runner.executable,
    args: runner.args.flatMap((arg) => arg === ACCEPTANCE_RUNNER_FILES_PLACEHOLDER ? files : [arg]),
    cwd: runner.cwd,
    timeoutMs: runner.timeoutMs,
    reportPolicy: runner.report,
  }, path);
  if (!authorized.ok) return failure(authorized.error.errors);
  return authorized.value.kind === "project-command" ? success(authorized.value) : failure([`${path} must be a project command`]);
}

/** Parse one runner under its role's form checks; `path` names its key in the document. */
function parseRunner(raw: unknown, path: string, role: RunnerRole): Parsed<AcceptanceRunner> {
  const record = exactRecord(raw, ["executable", "args", "cwd", "timeoutMs", "report"], path);
  if (!record.ok) return record;
  const rawArgs = record.value.args;
  if (!Array.isArray(rawArgs) || !rawArgs.every((arg): arg is string => typeof arg === "string")) {
    return failure([`${path}.args must be an array of strings`]);
  }
  const errors: string[] = [];
  const placeholders = rawArgs.filter((arg) => arg === ACCEPTANCE_RUNNER_FILES_PLACEHOLDER).length;
  if (placeholders !== 1) {
    errors.push(`${path}.args must contain exactly one whole "${ACCEPTANCE_RUNNER_FILES_PLACEHOLDER}" argument, found ${placeholders}`);
  }
  if (rawArgs.some((arg) => arg !== ACCEPTANCE_RUNNER_FILES_PLACEHOLDER && arg.includes(ACCEPTANCE_RUNNER_FILES_PLACEHOLDER))) {
    errors.push(`${path}.args may use "${ACCEPTANCE_RUNNER_FILES_PLACEHOLDER}" only as a whole argument`);
  }
  const { executable, cwd, timeoutMs, report } = record.value;
  const shape = runnerCheck({ executable, args: rawArgs, cwd, timeoutMs, report }, [RUNNER_SHAPE_FILE], path, role);
  if (!shape.ok) errors.push(...shape.error.errors);
  if (shape.ok) {
    const { reportPolicy } = shape.value;
    if (reportPolicy.kind !== "required-file" || !reportPolicy.path.startsWith(`${COMPLETION_REPORT_ROOT}/`)) {
      errors.push(`${path}.report must be a required-file beneath protected ${COMPLETION_REPORT_ROOT}/`);
    }
    if (shape.value.timeoutMs > role.maxTimeoutMs) {
      errors.push(`${path}.timeoutMs must be at most ${role.maxTimeoutMs}, inside the stop hook's own timeout`);
    }
  }
  if (errors.length > 0 || !shape.ok || shape.value.reportPolicy.kind !== "required-file") return failure(errors);
  return success(freeze({
    executable: shape.value.executable,
    args: freezeArray(rawArgs),
    cwd: shape.value.cwd,
    timeoutMs: shape.value.timeoutMs,
    report: shape.value.reportPolicy,
  }));
}

/**
 * The runner's exact command over these acceptance files, as authority the
 * completion check runner executes. Each file becomes one argument, written
 * relative to the runner's `cwd` because that is where it launches; nothing
 * else is interpolated.
 */
export function acceptanceRunnerCheck(
  runner: AcceptanceRunner,
  files: NonEmpty<string>,
): Parsed<ProjectWaveCompletionCheck> {
  return roleRunnerCheck(runner, files, ACCEPTANCE_RUNNER_ROLE);
}

/**
 * The affected runner's exact command over a Task's changed files, formed
 * exactly as `acceptanceRunnerCheck` forms the acceptance runner's, under the
 * affected runner's own check id.
 */
export function affectedRunnerCheck(
  runner: AffectedRunner,
  files: NonEmpty<string>,
): Parsed<ProjectWaveCompletionCheck> {
  return roleRunnerCheck(runner, files, AFFECTED_RUNNER_ROLE);
}

function roleRunnerCheck(runner: AcceptanceRunner, files: readonly string[], role: RunnerRole): Parsed<ProjectWaveCompletionCheck> {
  return total(() => {
    const relative = filesFromRunnerCwd(runner.cwd, files, role);
    return relative.ok ? runnerCheck(runner, relative.value, role.key, role) : relative;
  });
}

/**
 * Repository-relative files as the runner sees them from its `cwd`. A file
 * outside that directory cannot be named to a runner that only collects
 * beneath it, so it is refused rather than passed through unmatched.
 */
function filesFromRunnerCwd(cwd: RepositoryRelativePath, files: readonly string[], role: RunnerRole): Parsed<readonly string[]> {
  if (cwd === ".") return success(files);
  const prefix = `${cwd}/`;
  const outside = files.filter((file) => !file.startsWith(prefix));
  return outside.length > 0
    ? failure([`${role.key}.cwd ${cwd} does not contain ${outside.join(", ")}`])
    : success(freezeArray(files.map((file) => file.slice(prefix.length))));
}

/**
 * A runner must not share a report path with a Wave check, nor the affected
 * runner with the acceptance runner, or one run would overwrite the other's
 * evidence. Both the source and the frozen parse apply it, so a frozen
 * manifest carries the invariant in its own parse.
 */
function runnerReportConflicts(runner: AcceptanceRunner, checkReports: readonly ReportPolicy[], path: string): readonly string[] {
  return checkReports.some((report) => report.kind === "required-file" && report.path === runner.report.path)
    ? [`${path}.report.path ${runner.report.path} is also a Wave check's report path`]
    : [];
}

function affectedAcceptanceConflict(affected: AffectedRunner, acceptance: AcceptanceRunner | null, path: string): readonly string[] {
  return acceptance !== null && acceptance.report.path === affected.report.path
    ? [`${path}.report.path ${affected.report.path} is also the acceptanceRunner's report path`]
    : [];
}

/** Each toolchain's report path that a Wave check or another runner also writes. */
function toolchainReportConflicts(
  toolchains: readonly ToolchainRunner[],
  others: readonly (AcceptanceRunner | null)[],
  checkReports: readonly ReportPolicy[],
  path: string,
): readonly string[] {
  return toolchains.flatMap(({ directory, runner }, index) => {
    const at = `${path} ${directory}`;
    const rivals = [...others, ...toolchains.slice(0, index).map((earlier) => earlier.runner)];
    return [
      ...runnerReportConflicts(runner, checkReports, at),
      ...(rivals.some((rival) => rival?.report.path === runner.report.path)
        ? [`${at}.report.path ${runner.report.path} is also another runner's report path`]
        : []),
    ];
  });
}

/** Every report-path conflict that involves a runner; two checks' own is `sharedCheckReports`. */
function reportConflicts(
  { acceptance, affected, toolchains }: Readonly<{
    acceptance: AcceptanceRunner | null;
    affected: AffectedRunner | null;
    toolchains: readonly ToolchainRunner[];
  }>,
  checkReports: readonly ReportPolicy[],
  path: string,
): readonly string[] {
  return [
    ...toolchainReportConflicts(toolchains, [acceptance, affected], checkReports, `${path}.toolchains`),
    ...(acceptance === null ? [] : runnerReportConflicts(acceptance, checkReports, `${path}.acceptanceRunner`)),
    ...(affected === null ? [] : [
      ...runnerReportConflicts(affected, checkReports, `${path}.affectedRunner`),
      ...affectedAcceptanceConflict(affected, acceptance, `${path}.affectedRunner`),
    ]),
  ];
}

/**
 * Two Wave checks that write one report (loom#432): the later run would replace
 * what the earlier one reported. Only the source parse refuses it. A manifest
 * frozen before the rule may hold such a pair, and its graph must stay readable.
 */
function sharedCheckReports(checks: readonly VerificationManifestCheck[], path: string): readonly string[] {
  const reporting = checks.flatMap(({ id, report }) => report.kind === "required-file" ? [{ id, report: report.path }] : []);
  return repeatedValues(reporting.map(({ report }) => report)).map((shared) =>
    `${path}.checks ${reporting.filter(({ report }) => report === shared).map(({ id }) => id).join(", ")} share the report path ${shared}; each check must write its own`);
}

/** The values a list holds more than once, each named once, sorted. */
const repeatedValues = (values: readonly string[]): readonly string[] =>
  [...new Set(values.filter((value, index) => values.indexOf(value) !== index))].sort(compareStrings);

/**
 * Operator test-file suffixes: a non-empty list of distinct, non-empty
 * suffixes, none naming a directory. Declared order is kept, since it is
 * what the operator froze and what the digest covers.
 */
function parseTestFileSuffixes(raw: unknown, path: string): Parsed<NonEmpty<string>> {
  const suffixes = Array.isArray(raw) && raw.every((suffix): suffix is string => typeof suffix === "string")
    ? nonEmpty(raw)
    : null;
  if (suffixes === null) return failure([`${path} must be a non-empty array of strings`]);
  const errors = suffixes.flatMap((suffix, index) => suffix === "" || /[\\/]/.test(suffix)
    ? [`${path}[${index}] must be a non-empty suffix without a path separator`]
    : []);
  const repeated = repeatedValues(suffixes);
  if (repeated.length > 0) errors.push(`${path} repeats suffixes: ${repeated.join(", ")}`);
  return errors.length === 0 ? success(suffixes) : failure(errors);
}

const SUPPORT_PREFIX_ERROR = "must be a repository-relative directory: forward slashes, no leading or trailing slash, no empty, . or .. segment";

/**
 * Operator test support roots (ADR-0152): a non-empty list of distinct
 * repository-relative directories in canonical form. Declared order is kept,
 * since it is what the operator froze and what the digest covers.
 */
function parseTestSupportRoots(raw: unknown, path: string): Parsed<NonEmpty<SupportRootPrefix>> {
  const declared = Array.isArray(raw) && raw.every((prefix): prefix is string => typeof prefix === "string")
    ? nonEmpty(raw)
    : null;
  if (declared === null) return failure([`${path} must be a non-empty array of strings`]);
  const parsed = declared.map(supportRootPrefixOf);
  const errors = parsed.flatMap((prefix, index) => prefix === null ? [`${path}[${index}] ${SUPPORT_PREFIX_ERROR}`] : []);
  const repeated = repeatedValues(declared);
  if (repeated.length > 0) errors.push(`${path} repeats roots: ${repeated.join(", ")}`);
  const prefixes = nonEmpty(parsed.filter((prefix): prefix is SupportRootPrefix => prefix !== null));
  return errors.length === 0 && prefixes !== null ? success(prefixes) : failure(errors);
}

/** The directory a toolchain owns, in the one canonical form. */
function parseToolchainDirectory(raw: unknown, path: string): Parsed<SupportRootPrefix> {
  const directory = typeof raw === "string" ? supportRootPrefixOf(raw) : null;
  return directory === null ? failure([`${path} ${SUPPORT_PREFIX_ERROR}`]) : success(directory);
}

/** A toolchain's runner, which must launch where it can be handed every file of `directory`. */
function parseToolchainRunner(raw: unknown, directory: Parsed<SupportRootPrefix>, path: string): Parsed<AffectedRunner> {
  const runner = parseRunner(raw, path, AFFECTED_RUNNER_ROLE);
  if (!runner.ok || !directory.ok || runner.value.cwd === "." || `${directory.value}/`.startsWith(`${runner.value.cwd}/`)) return runner;
  return failure([`${path}.cwd ${runner.value.cwd} does not hold ${directory.value}`]);
}

/** Two toolchains of which one's directory is or holds the other's: a file there would have two owners (ADR-0207). */
const overlappingDirectories = (directories: readonly SupportRootPrefix[], path: string): readonly string[] =>
  directories.flatMap((left, index) => directories.slice(index + 1)
    .filter((right) => `${left}/`.startsWith(`${right}/`) || `${right}/`.startsWith(`${left}/`))
    .map((right) => `${path} ${left} and ${right} overlap; each file must have one owner`));

/** A non-empty list of toolchain entries whose directories do not overlap, in declared order. */
function parseToolchainList<T extends Readonly<{ directory: SupportRootPrefix }>>(
  raw: unknown,
  path: string,
  parseEntry: (entry: unknown, path: string) => Parsed<T>,
): Parsed<NonEmpty<T>> {
  const collected = collectDenseArray(raw, path, (entry, entryPath) => toElementResult(parseEntry(entry, entryPath)));
  if (collected.kind === "not-array") return failure([`${path} must be a non-empty array`]);
  if (collected.errors.length > 0) return failure([...collected.errors]);
  const toolchains = nonEmpty(collected.values);
  if (toolchains === null) return failure([`${path} must be a non-empty array`]);
  const overlaps = overlappingDirectories(toolchains.map(({ directory }) => directory), path);
  return overlaps.length === 0 ? success(toolchains) : failure(overlaps);
}

const parseToolchains = (raw: unknown, path: string): Parsed<NonEmpty<DeclaredToolchain>> =>
  parseToolchainList(raw, path, (entry, at) => {
    const record = exactRecord(entry, ["directory", "testFileSuffixes", "affectedRunner"], at);
    if (!record.ok) return record;
    const directory = parseToolchainDirectory(record.value.directory, `${at}.directory`);
    const suffixes = parseTestFileSuffixes(record.value.testFileSuffixes, `${at}.testFileSuffixes`);
    const runner = parseToolchainRunner(record.value.affectedRunner, directory, `${at}.affectedRunner`);
    return directory.ok && suffixes.ok && runner.ok
      ? success(freeze({ directory: directory.value, testFileSuffixes: suffixes.value, affectedRunner: runner.value }))
      : failure(errorsOf(directory, suffixes, runner));
  });

const parseToolchainRunners = (raw: unknown, path: string): Parsed<NonEmpty<ToolchainRunner>> =>
  parseToolchainList(raw, path, (entry, at) => {
    const record = exactRecord(entry, ["directory", "runner"], at);
    if (!record.ok) return record;
    const directory = parseToolchainDirectory(record.value.directory, `${at}.directory`);
    const runner = parseToolchainRunner(record.value.runner, directory, `${at}.runner`);
    return directory.ok && runner.ok
      ? success(freeze({ directory: directory.value, runner: runner.value }))
      : failure(errorsOf(directory, runner));
  });

const parseToolchainTestFiles = (raw: unknown, path: string): Parsed<NonEmpty<ToolchainTestFiles>> =>
  parseToolchainList(raw, path, (entry, at) => {
    const record = exactRecord(entry, ["directory", "suffixes"], at);
    if (!record.ok) return record;
    const directory = parseToolchainDirectory(record.value.directory, `${at}.directory`);
    const suffixes = parseTestFileSuffixes(record.value.suffixes, `${at}.suffixes`);
    return directory.ok && suffixes.ok
      ? success(freeze({ directory: directory.value, suffixes: suffixes.value }))
      : failure(errorsOf(directory, suffixes));
  });

/** A manifest that names other toolchains must say what runs every other file (ADR-0207). */
function parseRunnerPair<Toolchain>(
  affectedRunner: AffectedRunner | null,
  toolchains: NonEmpty<Toolchain> | null,
  path: string,
): Parsed<RunnerPair<Toolchain>> {
  if (toolchains === null) return success(freeze({ affectedRunner, toolchains }));
  return affectedRunner === null
    ? failure([`${path} needs an affectedRunner for the files outside its directories`])
    : success(freeze({ affectedRunner, toolchains }));
}

/** The `affectedRunner` key, left out when none was declared. */
const affectedRunnerKey = (affectedRunner: AffectedRunner | null): Readonly<{ affectedRunner?: AffectedRunner }> =>
  affectedRunner === null ? {} : { affectedRunner };

const declaredRunnerKeys = (pair: RunnerPair<DeclaredToolchain>): DeclaredRunnerKeys =>
  pair.toolchains === null ? affectedRunnerKey(pair.affectedRunner) : pair;

const frozenRunnerKeys = (pair: RunnerPair<FrozenToolchain>): FrozenRunnerKeys =>
  pair.toolchains === null
    ? affectedRunnerKey(pair.affectedRunner)
    : {
        affectedRunner: pair.affectedRunner,
        toolchainRunners: mapNonEmpty(pair.toolchains, ({ directory, runner }) => freeze({ directory, runner })),
      };

/** One frozen support root: exactly one `TestSupportRoot` arm. */
function parseFrozenSupportRoot(raw: unknown, path: string): ElementResult<TestSupportRoot> {
  const kind = isPlainRecord(raw) ? raw.kind : undefined;
  if (kind === "java-test-source") {
    const record = parseExactRecord(raw, ["kind"], path);
    return record.ok
      ? freeze({ ok: true, value: JAVA_TEST_SOURCE_ROOT })
      : freeze({ ok: false, errors: exactRecordErrors(record, path, "an object") });
  }
  if (kind !== "path-prefix") return freeze({ ok: false, errors: [`${path}.kind must be java-test-source or path-prefix`] });
  const record = parseExactRecord(raw, ["kind", "prefix"], path);
  if (!record.ok) return freeze({ ok: false, errors: exactRecordErrors(record, path, "an object") });
  const prefix = typeof record.value.prefix === "string" ? supportRootPrefixOf(record.value.prefix) : null;
  return prefix !== null
    ? freeze({ ok: true, value: freeze({ kind: "path-prefix" as const, prefix }) })
    : freeze({ ok: false, errors: [`${path}.prefix ${SUPPORT_PREFIX_ERROR}`] });
}

/** A stable key per root, so a repeated root is named. */
const supportRootKey = (root: TestSupportRoot): string =>
  match(root)
    .with({ kind: "java-test-source" }, () => "java-test-source")
    .with({ kind: "path-prefix" }, ({ prefix }) => `path-prefix:${prefix}`)
    .exhaustive();

/**
 * Frozen support roots: a non-empty list of distinct roots, the Java root only
 * beside a suffix that names Java test files (ADR-0152).
 */
function parseFrozenSupportRoots(raw: unknown, testFiles: TestFileRule, path: string): Parsed<NonEmpty<TestSupportRoot>> {
  const collected = collectDenseArray(raw, path, parseFrozenSupportRoot);
  if (collected.kind === "not-array") return failure([`${path} must be an array`]);
  const roots = nonEmpty(collected.values);
  const errors = [...collected.errors];
  if (roots === null) return failure(errors.length > 0 ? errors : [`${path} must be a non-empty array`]);
  const repeated = repeatedValues(roots.map(supportRootKey));
  if (repeated.length > 0) errors.push(`${path} repeats roots: ${repeated.join(", ")}`);
  if (roots.some(({ kind }) => kind === "java-test-source") && !namesJavaTestFiles(testFiles)) {
    errors.push(`${path} may hold java-test-source only beside a .java suffix`);
  }
  return errors.length === 0 ? success(roots) : failure(errors);
}

/** An operator switch: exactly one of its `settings`. */
function parseSetting<Setting extends string>(raw: unknown, path: string, settings: readonly Setting[]): Parsed<Setting> {
  const setting = settings.find((candidate) => candidate === raw);
  return setting === undefined
    ? failure([`${path} must be one of ${settings.map((candidate) => `"${candidate}"`).join(", ")}`])
    : success(setting);
}

/** The distill-pass switch: exactly one of `DISTILL_PASS_SETTINGS`. */
const parseDistillPass = (raw: unknown, path: string): Parsed<DistillPassSetting> => parseSetting(raw, path, DISTILL_PASS_SETTINGS);

/** The Task-mutation-check switch: exactly one of `TASK_MUTATION_CHECK_SETTINGS`. */
const parseTaskMutationCheck = (raw: unknown, path: string): Parsed<TaskMutationCheckSetting> =>
  parseSetting(raw, path, TASK_MUTATION_CHECK_SETTINGS);

const NOT_COPIED_ERROR = "names Loom's own records, Git metadata, installed packages or a harness directory, which an attempt's worktree never copies";

/** The ignored files an attempt's worktree gets: distinct canonical paths of the project's own, possibly none. Declared order is kept. */
function parseIgnoredFiles(raw: unknown, path: string): Parsed<readonly ReviewPath[]> {
  if (!Array.isArray(raw)) return failure([`${path} must be an array of repository-relative paths`]);
  const files: ReviewPath[] = [];
  const errors: string[] = [];
  raw.forEach((entry: unknown, index) => {
    const file = parseReviewPath(entry, `${path}[${index}]`);
    if (!file.ok) errors.push(...file.errors);
    else if (!mayCopyIntoAttempt(file.value)) errors.push(`${path}[${index}] ${NOT_COPIED_ERROR}`);
    else files.push(file.value);
  });
  const repeated = repeatedValues(files);
  if (repeated.length > 0) errors.push(`${path} repeats paths: ${repeated.join(", ")}`);
  return errors.length === 0 ? success(freezeArray(files)) : failure(errors);
}

/** The attempt-worktrees switch and its ignored files: both are always declared. */
function parseAttemptWorktrees(raw: unknown, path: string): Parsed<AttemptWorktreesSetting> {
  const record = exactRecord(raw, ["use", "ignoredFiles"], path);
  if (!record.ok) return record;
  const use = parseSetting(record.value.use, `${path}.use`, ATTEMPT_WORKTREES_USES);
  const ignoredFiles = parseIgnoredFiles(record.value.ignoredFiles, `${path}.ignoredFiles`);
  return use.ok && ignoredFiles.ok
    ? success(freeze({ use: use.value, ignoredFiles: ignoredFiles.value }))
    : failure(errorsOf(use, ignoredFiles));
}

const TEST_FILES_SOURCES: ReadonlySet<unknown> = new Set<FrozenTestFiles["source"]>(["operator-manifest", "engine-default"]);

function parseFrozenTestFiles(raw: unknown, path: string): Parsed<FrozenTestFiles> {
  const declared = declaredKeys(raw, ["supportRoots", "toolchains"] as const);
  const record = exactRecord(raw, ["source", "suffixes", ...declared], path);
  if (!record.ok) return record;
  const { source } = record.value;
  const suffixes = parseTestFileSuffixes(record.value.suffixes, `${path}.suffixes`);
  const toolchains = optionalKey(declared, "toolchains", () => parseToolchainTestFiles(record.value.toolchains, `${path}.toolchains`));
  const roots = suffixes.ok
    ? optionalKey(declared, "supportRoots", () => parseFrozenSupportRoots(
        record.value.supportRoots, { suffixes: suffixes.value, toolchains: valueOrNull(toolchains) ?? [] }, `${path}.supportRoots`))
    : null;
  const errors = [
    ...(TEST_FILES_SOURCES.has(source) ? [] : [`${path}.source must be operator-manifest or engine-default`]),
    ...errorsOf(suffixes, roots, toolchains),
  ];
  return errors.length === 0 && suffixes.ok
    ? success(storedTestFiles(ownTestFilesOf(source as FrozenTestFiles["source"], suffixes.value, valueOrNull(roots)), valueOrNull(toolchains)))
    : failure(errors);
}

/** A classification without its toolchains, which a freeze seals from their own one list. */
type OwnTestFiles = FrozenTestFiles & Readonly<{ toolchains?: never }>;

/** A classification with its support roots only when there are any, so one
 *  without them keeps the exact form it had before they existed. */
const ownTestFilesOf = (
  source: FrozenTestFiles["source"],
  suffixes: NonEmpty<string>,
  supportRoots: NonEmpty<TestSupportRoot> | null,
): OwnTestFiles => freeze({ source, suffixes, ...(supportRoots === null ? {} : { supportRoots }) });

/** The stored classification: `own`, and each toolchain's suffixes when there are toolchains. */
const storedTestFiles = (own: OwnTestFiles, toolchains: NonEmpty<ToolchainTestFiles> | null): FrozenTestFiles =>
  toolchains === null
    ? own
    : freeze({ ...own, toolchains: mapNonEmpty(toolchains, ({ directory, suffixes }) => freeze({ directory, suffixes })) });

const isEngineDefaultSuffixes = (suffixes: readonly string[]): boolean =>
  suffixes.length === DEFAULT_TEST_FILE_SUFFIXES.length &&
  suffixes.every((suffix, index) => suffix === DEFAULT_TEST_FILE_SUFFIXES[index]);

const NOT_ENGINE_DEFAULT_TEST_FILES =
  `frozenVerificationManifest.testFiles.suffixes must equal the engine default (${DEFAULT_TEST_FILE_SUFFIXES.join(", ")}) when source is engine-default`;

/** The refusal of an `engine-default` classification whose suffixes are not exactly the engine default, in order. */
const engineDefaultTestFilesErrors = (testFiles: FrozenTestFiles | null): readonly string[] =>
  testFiles?.source === "engine-default" && !isEngineDefaultSuffixes(testFiles.suffixes) ? [NOT_ENGINE_DEFAULT_TEST_FILES] : [];

/** The canonical classification without its toolchains: an `engine-default`
 *  label always means the shared engine default's suffixes, never the suffixes
 *  a stored form carried; the support roots an operator file froze beside them stay. */
function canonicalTestFiles({ source, suffixes, supportRoots }: FrozenTestFiles): OwnTestFiles {
  return ownTestFilesOf(source, source === "engine-default" ? ENGINE_DEFAULT_TEST_FILES.suffixes : suffixes, supportRoots ?? null);
}

function parseChecks(raw: unknown, path: string, optionalKeys: readonly "unaffectedBy"[]): Parsed<readonly VerificationManifestCheck[]> {
  const collected = collectDenseArray(raw, path, (value, elementPath) => toElementResult(parseCheck(value, elementPath, optionalKeys)));
  if (collected.kind === "not-array") return failure([`${path} must be an array`]);
  const checks = collected.values;
  const errors = [...collected.errors];
  const counts = new Map<string, number>();
  for (const check of checks) counts.set(check.id, (counts.get(check.id) ?? 0) + 1);
  const duplicates = [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([id]) => id)
    .sort(compareStrings);
  if (duplicates.length > 0) errors.push(`${path} repeats check ids: ${duplicates.join(", ")}`);
  return errors.length === 0 ? success(freezeArray(checks)) : failure(errors);
}

/** Which of these optional keys a raw document names, so the exact record admits them. */
const declaredKeys = <const K extends string>(raw: unknown, keys: readonly K[]): readonly K[] =>
  isPlainRecord(raw) ? keys.filter((key) => Object.hasOwn(raw, key)) : [];

/** Parse an optional key: null when the document does not declare it. */
const optionalKey = <T>(declared: readonly string[], key: string, parse: () => Parsed<T>): Parsed<T> | null =>
  declared.includes(key) ? parse() : null;

const errorsOf = (...results: readonly (Parsed<unknown> | null)[]): readonly string[] =>
  results.flatMap((result) => result === null || result.ok ? [] : result.error.errors);

/** The value of an optional key that parsed, or null when it was not declared. */
const valueOrNull = <T>(result: Parsed<T> | null): T | null => result?.ok === true ? result.value : null;

const SOURCE_OPTIONAL_KEYS = [
  "acceptanceRunner", "affectedRunner", "toolchains", "testFileSuffixes", "testSupportRoots", "distillPass", "taskMutationCheck",
  "attemptWorktrees",
] as const;
const FROZEN_OPTIONAL_KEYS = [
  "acceptanceRunner", "affectedRunner", "toolchainRunners", "testFiles", "distillPass", "taskMutationCheck", "attemptWorktrees",
] as const;

/** Each optional key of the source, parsed when it was declared. */
function parseSourceOptionalFields(record: UnknownRecord, declared: readonly string[]) {
  return freeze({
    acceptance: optionalKey(declared, "acceptanceRunner", () =>
      parseRunner(record.acceptanceRunner, "verificationManifest.acceptanceRunner", ACCEPTANCE_RUNNER_ROLE)),
    affected: optionalKey(declared, "affectedRunner", () =>
      parseRunner(record.affectedRunner, "verificationManifest.affectedRunner", AFFECTED_RUNNER_ROLE)),
    toolchains: optionalKey(declared, "toolchains", () => parseToolchains(record.toolchains, "verificationManifest.toolchains")),
    suffixes: optionalKey(declared, "testFileSuffixes", () =>
      parseTestFileSuffixes(record.testFileSuffixes, "verificationManifest.testFileSuffixes")),
    supportRoots: optionalKey(declared, "testSupportRoots", () =>
      parseTestSupportRoots(record.testSupportRoots, "verificationManifest.testSupportRoots")),
    distillPass: optionalKey(declared, "distillPass", () =>
      parseDistillPass(record.distillPass, "verificationManifest.distillPass")),
    taskMutationCheck: optionalKey(declared, "taskMutationCheck", () =>
      parseTaskMutationCheck(record.taskMutationCheck, "verificationManifest.taskMutationCheck")),
    attemptWorktrees: optionalKey(declared, "attemptWorktrees", () =>
      parseAttemptWorktrees(record.attemptWorktrees, "verificationManifest.attemptWorktrees")),
  });
}

/** A declared toolchain as a freeze seals it. */
const frozenToolchain = ({ directory, testFileSuffixes, affectedRunner }: DeclaredToolchain): FrozenToolchain =>
  freeze({ directory, suffixes: testFileSuffixes, runner: affectedRunner });

/** The runners an operator file freezes. */
const sealedRunners = (manifest: VerificationManifest): RunnerPair<FrozenToolchain> =>
  manifest.toolchains === undefined
    ? { affectedRunner: manifest.affectedRunner ?? null, toolchains: null }
    : { affectedRunner: manifest.affectedRunner, toolchains: mapNonEmpty(manifest.toolchains, frozenToolchain) };

function parseDocument(raw: unknown): Parsed<VerificationManifest> {
  // A non-record falls through to exactRecord, which names the shape error.
  const schemaVersion = isPlainRecord(raw) ? raw.schemaVersion : VERIFICATION_MANIFEST_SCHEMA_VERSION;
  const runnerSchema = schemaVersion === VERIFICATION_MANIFEST_RUNNER_SCHEMA_VERSION;
  if (schemaVersion !== VERIFICATION_MANIFEST_SCHEMA_VERSION && !runnerSchema) {
    return failure([
      `verificationManifest.schemaVersion must equal ${VERIFICATION_MANIFEST_SCHEMA_VERSION} or ${VERIFICATION_MANIFEST_RUNNER_SCHEMA_VERSION}`,
    ]);
  }
  // Schema 1 never admits the optional keys, so each is refused there as an unknown field.
  const declared = runnerSchema ? declaredKeys(raw, SOURCE_OPTIONAL_KEYS) : [];
  const record = exactRecord(raw, ["schemaVersion", "kind", "checks", ...declared], "verificationManifest");
  if (!record.ok) return record;
  const errors: string[] = [];
  if (record.value.kind !== VERIFICATION_MANIFEST_KIND) {
    errors.push(`verificationManifest.kind must equal ${VERIFICATION_MANIFEST_KIND}`);
  }
  const checks = parseChecks(record.value.checks, "verificationManifest.checks", runnerSchema ? ["unaffectedBy"] : []);
  const optional = parseSourceOptionalFields(record.value, declared);
  const { acceptance, affected, toolchains, suffixes, supportRoots, distillPass, taskMutationCheck, attemptWorktrees } = optional;
  errors.push(...errorsOf(checks, acceptance, affected, toolchains, suffixes, supportRoots, distillPass, taskMutationCheck, attemptWorktrees));
  if (!checks.ok || errors.length > 0) return failure(errors);
  const runners = parseRunnerPair(valueOrNull(affected), valueOrNull(toolchains), "verificationManifest.toolchains");
  const reporting = { acceptance: valueOrNull(acceptance), affected: valueOrNull(affected), toolchains: (valueOrNull(toolchains) ?? []).map(frozenToolchain) };
  const conflicts = [
    ...errorsOf(runners),
    ...sharedCheckReports(checks.value, "verificationManifest"),
    ...reportConflicts(reporting, checks.value.map(({ report }) => report), "verificationManifest"),
  ];
  if (!runners.ok || conflicts.length > 0) return failure(conflicts);
  const manifest: VerificationManifest = runnerSchema
    ? freeze({
        schemaVersion: VERIFICATION_MANIFEST_RUNNER_SCHEMA_VERSION,
        kind: VERIFICATION_MANIFEST_KIND,
        checks: checks.value,
        ...(acceptance?.ok === true ? { acceptanceRunner: acceptance.value } : {}),
        ...declaredRunnerKeys(runners.value),
        ...(suffixes?.ok === true ? { testFileSuffixes: suffixes.value } : {}),
        ...(supportRoots?.ok === true ? { testSupportRoots: supportRoots.value } : {}),
        ...(distillPass?.ok === true ? { distillPass: distillPass.value } : {}),
        ...(taskMutationCheck?.ok === true ? { taskMutationCheck: taskMutationCheck.value } : {}),
        ...(attemptWorktrees?.ok === true ? { attemptWorktrees: attemptWorktrees.value } : {}),
      })
    : freeze({ schemaVersion: VERIFICATION_MANIFEST_SCHEMA_VERSION, kind: VERIFICATION_MANIFEST_KIND, checks: checks.value });
  return success(manifest);
}

/** Parse the exact source JSON value without retaining caller-owned references. */
export function parseVerificationManifest(raw: unknown): Parsed<VerificationManifest> {
  return total(() => parseDocument(raw));
}

function digestJson(value: JsonValue): ArtifactDigest {
  const parsed = parseArtifactDigest(sha256Hex(canonicalJson(value)));
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.value;
}

/** A frozen runner's canonical digest form. Absent runners add no key, so
 *  manifests frozen before the runner existed keep their digests. */
function runnerAuthorityJson(runner: AcceptanceRunner): JsonValue {
  return {
    executable: runner.executable,
    args: runner.args,
    cwd: runner.cwd,
    timeoutMs: runner.timeoutMs,
    report: { kind: runner.report.kind, path: runner.report.path },
  };
}

/** A frozen classification's canonical digest form. Absent support roots and
 *  toolchains add no key, so a classification frozen before them keeps its digest. */
function testFilesAuthorityJson({ source, suffixes, supportRoots, toolchains }: FrozenTestFiles): JsonValue {
  return {
    source,
    suffixes,
    ...(supportRoots === undefined ? {} : {
      supportRoots: supportRoots.map((root): JsonValue => match(root)
        .with({ kind: "java-test-source" }, ({ kind }) => ({ kind }))
        .with({ kind: "path-prefix" }, ({ kind, prefix }) => ({ kind, prefix }))
        .exhaustive()),
    }),
    ...(toolchains === undefined ? {} : { toolchains: toolchains.map((toolchain) => ({ directory: toolchain.directory, suffixes: toolchain.suffixes })) }),
  };
}

/** The optional frozen fields; null is absent, so a pre-feature form keeps its digest. */
type FrozenOptionalFields = RunnerPair<FrozenToolchain> & Readonly<{
  acceptanceRunner: AcceptanceRunner | null;
  testFiles: OwnTestFiles | null;
  distillPass: DistillPassSetting | null;
  taskMutationCheck: TaskMutationCheckSetting | null;
  attemptWorktrees: AttemptWorktreesSetting | null;
}>;

/** What the engine default seals beside its classification: no runner and no declared switch. */
const NOTHING_DECLARED = {
  acceptanceRunner: null, affectedRunner: null, toolchains: null, distillPass: null, taskMutationCheck: null, attemptWorktrees: null,
} as const;

function manifestAuthorityJson(
  source: VerificationManifestSource,
  checks: readonly ProjectWaveCompletionCheck[],
  { acceptanceRunner, affectedRunner, toolchains, testFiles, distillPass, taskMutationCheck, attemptWorktrees }: FrozenOptionalFields,
): JsonValue {
  const projectChecks: readonly JsonValue[] = checks.map((check): JsonValue => ({
    kind: check.kind,
    checkId: check.checkId,
    scope: check.scope,
    executable: check.executable,
    args: check.args,
    cwd: check.cwd,
    timeoutMs: check.timeoutMs,
    reportPolicy: check.reportPolicy.kind === "not-required"
      ? { kind: check.reportPolicy.kind }
      : { kind: check.reportPolicy.kind, path: check.reportPolicy.path },
    ...(check.unaffectedBy === undefined ? {} : { unaffectedBy: check.unaffectedBy }),
  }));
  return {
    source: source.kind === "engine-default"
      ? { kind: source.kind }
      : { kind: source.kind, path: source.path, digest: source.digest },
    projectChecks,
    ...(acceptanceRunner === null ? {} : { acceptanceRunner: runnerAuthorityJson(acceptanceRunner) }),
    ...(affectedRunner === null ? {} : { affectedRunner: runnerAuthorityJson(affectedRunner) }),
    ...(toolchains === null ? {} : {
      toolchainRunners: toolchains.map(({ directory, runner }) => ({ directory, runner: runnerAuthorityJson(runner) })),
    }),
    ...(testFiles === null ? {} : { testFiles: testFilesAuthorityJson(storedTestFiles(testFiles, toolchains)) }),
    ...(distillPass === null ? {} : { distillPass }),
    ...(taskMutationCheck === null ? {} : { taskMutationCheck }),
    ...(attemptWorktrees === null ? {} : { attemptWorktrees: { use: attemptWorktrees.use, ignoredFiles: attemptWorktrees.ignoredFiles } }),
  };
}

const ENGINE_DEFAULT_SOURCE: EngineDefaultSource = freeze({ kind: "engine-default" as const });

/** What a frozen manifest is sealed from: the engine default authorizes nothing,
 *  and carries at most the engine-default classification. */
type FrozenAuthority =
  | Readonly<{ kind: "engine-default"; testFiles: EngineDefaultTestFiles | null }>
  | FrozenOptionalFields & Readonly<{
      kind: "operator-file";
      source: OperatorFileSource;
      checks: readonly ProjectWaveCompletionCheck[];
    }>;

type EngineDefaultFrozenManifest = Extract<FrozenVerificationManifest, Readonly<{ source: EngineDefaultSource }>>;
type OperatorFileFrozenManifest = Extract<FrozenVerificationManifest, Readonly<{ source: OperatorFileSource }>>;
type OperatorFileAuthority = Extract<FrozenAuthority, { kind: "operator-file" }>;

function engineDefaultManifest(testFiles: EngineDefaultTestFiles | null): EngineDefaultFrozenManifest {
  return freeze({
    schemaVersion: VERIFICATION_MANIFEST_SCHEMA_VERSION,
    kind: "frozen-verification-manifest",
    source: ENGINE_DEFAULT_SOURCE,
    manifestDigest: digestJson(manifestAuthorityJson(ENGINE_DEFAULT_SOURCE, [], { ...NOTHING_DECLARED, testFiles })),
    projectChecks: Object.freeze([] as const),
    ...(testFiles === null ? {} : { testFiles }),
  });
}

function operatorFileManifest(authority: OperatorFileAuthority): OperatorFileFrozenManifest {
  const { source, acceptanceRunner, toolchains, testFiles, distillPass, taskMutationCheck, attemptWorktrees } = authority;
  const projectChecks = freezeArray([...authority.checks].sort((left, right) => compareStrings(left.checkId, right.checkId)));
  return freeze({
    schemaVersion: VERIFICATION_MANIFEST_SCHEMA_VERSION,
    kind: "frozen-verification-manifest",
    source,
    manifestDigest: digestJson(manifestAuthorityJson(source, projectChecks, authority)),
    projectChecks,
    ...(acceptanceRunner === null ? {} : { acceptanceRunner }),
    ...frozenRunnerKeys(authority),
    ...(testFiles === null ? {} : { testFiles: storedTestFiles(testFiles, toolchains) }),
    ...(distillPass === null ? {} : { distillPass }),
    ...(taskMutationCheck === null ? {} : { taskMutationCheck }),
    ...(attemptWorktrees === null ? {} : { attemptWorktrees }),
  });
}

function frozenManifest(authority: FrozenAuthority): FrozenVerificationManifest {
  return authority.kind === "engine-default" ? engineDefaultManifest(authority.testFiles) : operatorFileManifest(authority);
}

/** The authority a freezer seals: the classification is always present. */
type I6EraAuthority =
  | Readonly<{ kind: "engine-default"; testFiles: EngineDefaultTestFiles }>
  | OperatorFileAuthority & Readonly<{ testFiles: OwnTestFiles }>;

/** Seal an authority that carries its classification, keeping it on the result's type. */
function i6EraManifest(authority: I6EraAuthority): I6EraVerificationManifest {
  return authority.kind === "engine-default"
    ? freeze({ ...engineDefaultManifest(authority.testFiles), testFiles: authority.testFiles })
    : freeze({ ...operatorFileManifest(authority), testFiles: storedTestFiles(authority.testFiles, authority.toolchains) });
}

const ENGINE_DEFAULT_MANIFEST = i6EraManifest({ kind: "engine-default", testFiles: ENGINE_DEFAULT_TEST_FILES });
const PRE_I6_ENGINE_DEFAULT_MANIFEST = frozenManifest({ kind: "engine-default", testFiles: null });

/**
 * The authority population freezes when `.loom/verification-manifest.json` is
 * absent. It can never accept project commands, and it carries the engine
 * default test-file classification (FR-014).
 */
export function defaultVerificationManifest(): I6EraVerificationManifest {
  return ENGINE_DEFAULT_MANIFEST;
}

/**
 * The pre-I6 engine default: the default manifest exactly as frozen before
 * the test-file classification existed, same bytes and same digest
 * (ADR-0025). A pre-I6 TaskGraph carries this manifest frozen in its own
 * State File; since ADR-0098 no read path substitutes it for a missing one,
 * so its callers are the fixtures that mint pre-I6 graphs.
 */
export function preI6DefaultVerificationManifest(): FrozenVerificationManifest {
  return PRE_I6_ENGINE_DEFAULT_MANIFEST;
}

function rawByteDigest(bytes: Uint8Array): ArtifactDigest {
  const parsed = parseArtifactDigest(sha256Bytes(bytes));
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.value;
}

/**
 * The classification an operator file freezes, without its toolchains: its
 * suffixes or the engine default's, the Java test source root beside a `.java`
 * suffix of them or of a toolchain, then its declared `testSupportRoots` in
 * declared order (ADR-0152, ADR-0207).
 */
function frozenOperatorTestFiles(manifest: VerificationManifest): OwnTestFiles {
  const suffixes = manifest.testFileSuffixes ?? ENGINE_DEFAULT_TEST_FILES.suffixes;
  const toolchains = (manifest.toolchains ?? []).map(frozenToolchain);
  const declaredRoots = (manifest.testSupportRoots ?? []).map((prefix): TestSupportRoot => freeze({ kind: "path-prefix" as const, prefix }));
  const derived = namesJavaTestFiles({ suffixes, toolchains }) ? [JAVA_TEST_SOURCE_ROOT] : [];
  const source = manifest.testFileSuffixes === undefined ? "engine-default" : "operator-manifest";
  return ownTestFilesOf(source, suffixes, nonEmpty([...derived, ...declaredRoots]));
}

/** Decode, parse, and freeze exact operator-file bytes into protected authority. */
export function freezeVerificationManifest(rawBytes: unknown): Parsed<I6EraVerificationManifest> {
  return total(() => {
    if (!(rawBytes instanceof Uint8Array)) {
      return failure(["verification manifest source must be a Uint8Array"]);
    }
    const bytes = Uint8Array.from(rawBytes);
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "invalid UTF-8 or JSON";
      return failure([`verification manifest source must be UTF-8 JSON: ${message.slice(0, 256)}`]);
    }
    const parsed = parseDocument(raw);
    if (!parsed.ok) return parsed;
    const source = freeze({
      kind: "operator-file" as const,
      path: VERIFICATION_MANIFEST_SOURCE_PATH,
      digest: rawByteDigest(bytes),
    });
    return success(i6EraManifest({
      kind: "operator-file",
      source,
      checks: parsed.value.checks.map(projectCheck),
      acceptanceRunner: parsed.value.acceptanceRunner ?? null,
      ...sealedRunners(parsed.value),
      testFiles: frozenOperatorTestFiles(parsed.value),
      distillPass: parsed.value.distillPass ?? null,
      taskMutationCheck: parsed.value.taskMutationCheck ?? null,
      attemptWorktrees: parsed.value.attemptWorktrees ?? null,
    }));
  });
}

function parseSource(raw: unknown): Parsed<VerificationManifestSource> {
  if (!isPlainRecord(raw)) return failure(["frozenVerificationManifest.source must be an object"]);
  if (raw.kind === "engine-default") {
    const record = exactRecord(raw, ["kind"], "frozenVerificationManifest.source");
    return record.ok ? success(ENGINE_DEFAULT_SOURCE) : record;
  }
  if (raw.kind !== "operator-file") {
    return failure(["frozenVerificationManifest.source.kind must be engine-default or operator-file"]);
  }
  const record = exactRecord(raw, ["kind", "path", "digest"], "frozenVerificationManifest.source");
  if (!record.ok) return record;
  const errors: string[] = [];
  if (record.value.path !== VERIFICATION_MANIFEST_SOURCE_PATH) {
    errors.push(`frozenVerificationManifest.source.path must equal ${VERIFICATION_MANIFEST_SOURCE_PATH}`);
  }
  const digest = parseArtifactDigest(record.value.digest);
  if (!digest.ok) errors.push(`frozenVerificationManifest.source.digest: ${digest.error.message}`);
  return errors.length === 0 && digest.ok
    ? success(freeze({ kind: "operator-file", path: VERIFICATION_MANIFEST_SOURCE_PATH, digest: digest.value }))
    : failure(errors);
}

function parseProjectCheck(raw: unknown, path: string): ElementResult<ProjectWaveCompletionCheck> {
  const parsed = parseAuthorizedWaveCompletionCheck(raw, path);
  if (!parsed.ok) return freeze({ ok: false, errors: parsed.error.errors });
  if (parsed.value.kind !== "project-command") return freeze({ ok: false, errors: [`${path} must be a project command`] });
  if (parsed.value.reportPolicy.kind === "required-file" &&
      !parsed.value.reportPolicy.path.startsWith(`${COMPLETION_REPORT_ROOT}/`)) {
    return freeze({
      ok: false,
      errors: [`${path}.reportPolicy.path must be a file beneath protected ${COMPLETION_REPORT_ROOT}/`],
    });
  }
  return freeze({ ok: true, value: parsed.value });
}

function parseProjectChecks(raw: unknown): Parsed<readonly ProjectWaveCompletionCheck[]> {
  const collected = collectDenseArray(raw, "frozenVerificationManifest.projectChecks", parseProjectCheck);
  if (collected.kind === "not-array") return failure(["frozenVerificationManifest.projectChecks must be an array"]);
  const checks = collected.values;
  const errors = [...collected.errors];
  const counts = new Map<string, number>();
  for (const check of checks) counts.set(check.checkId, (counts.get(check.checkId) ?? 0) + 1);
  const duplicates = [...counts.entries()].filter(([, count]) => count > 1).map(([id]) => id).sort(compareStrings);
  if (duplicates.length > 0) {
    errors.push(`frozenVerificationManifest.projectChecks repeats check ids: ${duplicates.join(", ")}`);
  }
  return errors.length === 0
    ? success(freezeArray([...checks].sort((left, right) => compareStrings(left.checkId, right.checkId))))
    : failure(errors);
}

/** Each frozen field parsed independently; an optional key is null when it was not declared. */
type FrozenFields = Readonly<{
  source: Parsed<VerificationManifestSource>;
  checks: Parsed<readonly ProjectWaveCompletionCheck[]>;
  declaredDigest: ReturnType<typeof parseArtifactDigest>;
  acceptance: Parsed<AcceptanceRunner> | null;
  affected: Parsed<AcceptanceRunner> | null;
  toolchainRunners: Parsed<NonEmpty<ToolchainRunner>> | null;
  testFiles: Parsed<FrozenTestFiles> | null;
  distillPass: Parsed<DistillPassSetting> | null;
  taskMutationCheck: Parsed<TaskMutationCheckSetting> | null;
  attemptWorktrees: Parsed<AttemptWorktreesSetting> | null;
}>;

function frozenTagErrors(record: UnknownRecord): string[] {
  const errors: string[] = [];
  if (record.schemaVersion !== VERIFICATION_MANIFEST_SCHEMA_VERSION) {
    errors.push(`frozenVerificationManifest.schemaVersion must equal ${VERIFICATION_MANIFEST_SCHEMA_VERSION}`);
  }
  if (record.kind !== "frozen-verification-manifest") {
    errors.push("frozenVerificationManifest.kind must equal frozen-verification-manifest");
  }
  return errors;
}

function parseFrozenFields(record: UnknownRecord, declared: readonly string[]): FrozenFields {
  return freeze({
    source: parseSource(record.source),
    checks: parseProjectChecks(record.projectChecks),
    declaredDigest: parseArtifactDigest(record.manifestDigest),
    acceptance: optionalKey(declared, "acceptanceRunner", () =>
      parseRunner(record.acceptanceRunner, "frozenVerificationManifest.acceptanceRunner", ACCEPTANCE_RUNNER_ROLE)),
    affected: optionalKey(declared, "affectedRunner", () =>
      parseRunner(record.affectedRunner, "frozenVerificationManifest.affectedRunner", AFFECTED_RUNNER_ROLE)),
    toolchainRunners: optionalKey(declared, "toolchainRunners", () =>
      parseToolchainRunners(record.toolchainRunners, "frozenVerificationManifest.toolchainRunners")),
    testFiles: optionalKey(declared, "testFiles", () =>
      parseFrozenTestFiles(record.testFiles, "frozenVerificationManifest.testFiles")),
    distillPass: optionalKey(declared, "distillPass", () =>
      parseDistillPass(record.distillPass, "frozenVerificationManifest.distillPass")),
    taskMutationCheck: optionalKey(declared, "taskMutationCheck", () =>
      parseTaskMutationCheck(record.taskMutationCheck, "frozenVerificationManifest.taskMutationCheck")),
    attemptWorktrees: optionalKey(declared, "attemptWorktrees", () =>
      parseAttemptWorktrees(record.attemptWorktrees, "frozenVerificationManifest.attemptWorktrees")),
  });
}

/** The two stored lists as the one they were written from, or null when they do not name the same directories in one order. */
function joinedToolchains(runners: readonly ToolchainRunner[], testFiles: readonly ToolchainTestFiles[]): readonly FrozenToolchain[] | null {
  const joined = runners.flatMap(({ directory, runner }, index) => {
    const named = testFiles[index];
    return named?.directory === directory ? [freeze({ directory, suffixes: named.suffixes, runner })] : [];
  });
  return joined.length === runners.length && joined.length === testFiles.length ? joined : null;
}

/**
 * A frozen form's runners (ADR-0207): its `toolchainRunners` and its
 * classification name the same directories, an `affectedRunner` stands beside
 * them, and an engine default has none. A list that did not parse is refused
 * for that alone (`frozenFieldErrors`), so the lists are not compared then.
 */
function parseFrozenRunners({ source, affected, toolchainRunners, testFiles }: FrozenFields): Parsed<RunnerPair<FrozenToolchain>> {
  const path = "frozenVerificationManifest.toolchainRunners";
  const runners = valueOrNull(toolchainRunners);
  const joined = errorsOf(toolchainRunners, testFiles).length === 0
    ? joinedToolchains(runners ?? [], valueOrNull(testFiles)?.toolchains ?? [])
    : [];
  const pair = parseRunnerPair(valueOrNull(affected), nonEmpty(joined ?? []), path);
  const errors = [
    ...(joined === null ? [`${path} and testFiles.toolchains must name the same directories`] : []),
    ...errorsOf(pair),
    ...(runners !== null && source.ok && source.value.kind === "engine-default"
      ? ["frozenVerificationManifest engine-default source cannot carry toolchains"]
      : []),
  ];
  return errors.length === 0 ? pair : failure(errors);
}

/** Cross-field refusals, in their reporting order: report conflicts, toolchains, engine-default authority, digest shape. */
function frozenFieldErrors(fields: FrozenFields, runnerPair: Parsed<RunnerPair<FrozenToolchain>>): string[] {
  const { source, checks, declaredDigest, acceptance, affected, toolchainRunners, testFiles, distillPass, taskMutationCheck, attemptWorktrees } = fields;
  const errors = [...errorsOf(source, checks, acceptance, affected, toolchainRunners, testFiles, distillPass, taskMutationCheck, attemptWorktrees)];
  if (checks.ok) {
    const runners = { acceptance: valueOrNull(acceptance), affected: valueOrNull(affected), toolchains: valueOrNull(toolchainRunners) ?? [] };
    errors.push(...reportConflicts(runners, checks.value.map(({ reportPolicy }) => reportPolicy), "frozenVerificationManifest"));
  }
  errors.push(...errorsOf(runnerPair));
  const engineDefault = source.ok && source.value.kind === "engine-default";
  if (engineDefault && acceptance !== null) {
    errors.push("frozenVerificationManifest engine-default source cannot authorize an acceptance runner");
  }
  if (engineDefault && affected !== null) {
    errors.push("frozenVerificationManifest engine-default source cannot authorize an affected runner");
  }
  if (engineDefault && valueOrNull(testFiles)?.source === "operator-manifest") {
    errors.push("frozenVerificationManifest engine-default source cannot carry an operator-manifest testFiles");
  }
  if (engineDefault && valueOrNull(testFiles)?.supportRoots !== undefined) {
    errors.push("frozenVerificationManifest engine-default source cannot carry test support roots");
  }
  if (engineDefault && distillPass !== null) {
    errors.push("frozenVerificationManifest engine-default source cannot carry a distillPass setting");
  }
  if (engineDefault && taskMutationCheck !== null) {
    errors.push("frozenVerificationManifest engine-default source cannot carry a taskMutationCheck setting");
  }
  if (engineDefault && attemptWorktrees !== null) {
    errors.push("frozenVerificationManifest engine-default source cannot carry an attemptWorktrees setting");
  }
  if (!declaredDigest.ok) errors.push(`frozenVerificationManifest.manifestDigest: ${declaredDigest.error.message}`);
  if (engineDefault && checks.ok && checks.value.length > 0) {
    errors.push("frozenVerificationManifest engine-default source cannot authorize project checks");
  }
  return errors;
}

/** Rebuild the canonical authority from admitted fields, so its digest can be re-derived. */
function canonicalFrozenManifest(
  source: VerificationManifestSource,
  checks: readonly ProjectWaveCompletionCheck[],
  runners: RunnerPair<FrozenToolchain>,
  fields: FrozenFields,
): FrozenVerificationManifest {
  const testFiles = valueOrNull(fields.testFiles);
  return source.kind === "engine-default"
    ? frozenManifest({
        kind: "engine-default",
        // frozenFieldErrors refused an operator-manifest classification under this source.
        testFiles: testFiles === null ? null : ENGINE_DEFAULT_TEST_FILES,
      })
    : frozenManifest({
        kind: "operator-file",
        source,
        checks,
        acceptanceRunner: valueOrNull(fields.acceptance),
        ...runners,
        testFiles: testFiles === null ? null : canonicalTestFiles(testFiles),
        distillPass: valueOrNull(fields.distillPass),
        taskMutationCheck: valueOrNull(fields.taskMutationCheck),
        attemptWorktrees: valueOrNull(fields.attemptWorktrees),
      });
}

const EVERY_PART_PARSED = { source: { ok: true }, checks: { ok: true }, declaredDigest: { ok: true }, runners: { ok: true } } as const;

/**
 * Rehydrate only exact frozen authority whose canonical digest still matches
 * and whose `engine-default` classification is exactly the engine default.
 * Both refusals are reported together, the named classification one first.
 */
export function parseFrozenVerificationManifest(raw: unknown): Parsed<FrozenVerificationManifest> {
  return total(() => {
    const declared = declaredKeys(raw, FROZEN_OPTIONAL_KEYS);
    const record = exactRecord(
      raw,
      ["schemaVersion", "kind", "source", "manifestDigest", "projectChecks", ...declared],
      "frozenVerificationManifest",
    );
    if (!record.ok) return record;
    const fields = parseFrozenFields(record.value, declared);
    const parts = { source: fields.source, checks: fields.checks, declaredDigest: fields.declaredDigest, runners: parseFrozenRunners(fields) };
    const errors = [...frozenTagErrors(record.value), ...frozenFieldErrors(fields, parts.runners)];
    // A part that did not parse is among the errors, so there is always one to report.
    if (errors.length > 0 || !isMatching(EVERY_PART_PARSED, parts)) return failure(errors);
    const { source, checks, declaredDigest, runners } = parts;
    return sealedAsDeclared(canonicalFrozenManifest(source.value, checks.value, runners.value, fields), declaredDigest.value, valueOrNull(fields.testFiles));
  });
}

/** `canonical`, unless its digest is not the declared one or its engine-default classification was changed. */
function sealedAsDeclared(canonical: FrozenVerificationManifest, declaredDigest: string, testFiles: FrozenTestFiles | null): Parsed<FrozenVerificationManifest> {
  const refusals = [
    ...engineDefaultTestFilesErrors(testFiles),
    ...(canonical.manifestDigest === declaredDigest
      ? []
      : ["frozenVerificationManifest.manifestDigest does not match its canonical authority"]),
  ];
  return refusals.length === 0 ? success(canonical) : failure(refusals);
}

const ENGINE_LINT_CHECK = freeze({
  kind: "engine-full-tier-lint" as const,
  checkId: FULL_TIER_LINT_CHECK_ID_TEXT,
  scope: "wave" as const,
  reportPolicy: freeze({ kind: "not-required" as const }),
});

/** The engine-reserved owner-verification check, carrying `owner` verbatim. */
const engineOwnerCheck = (owner: OwnerCheckAuthority) => freeze({
  kind: "engine-owner-verification" as const,
  checkId: OWNER_VERIFICATION_CHECK_ID_TEXT,
  scope: "wave" as const,
  reportPolicy: freeze({ kind: "not-required" as const }),
  obligationsDigest: owner.obligationsDigest,
  owed: Object.freeze([...owner.owed]),
});

/**
 * Inject the engine-reserved checks and mint exact Wave suite authority.
 *
 * `owner` makes no ownership decision here (INV-3): callers obtain it from
 * `ownerCheckAuthorityOf(waveOwnerDuty(graph, wave))` in `owner-verification/obligations.ts`, and the
 * owner-verification check is injected exactly when it is non-null, with its
 * obligations digest and owed ids copied verbatim. `null` (a graph without the
 * `owner_obligations` stamp) leaves the roster, and so the suite digest,
 * byte-identical to the pre-owner-verification roster (FR-004). The parameter
 * is required, so no caller can drop a stamped graph's owner check by
 * omission.
 *
 * `raises` is the graph's `completion_time_limits`, required for the same
 * reason: each project check is authorized under its raised limit, so the
 * suite digest covers the limit in force (ADR-0200).
 */
export function authorizeWaveCompletionSuite(
  frozenManifestAuthority: FrozenVerificationManifest,
  active: ActiveWaveCompletionAuthority,
  workspaceDigest: unknown,
  owner: OwnerCheckAuthority | null,
  raises: readonly CompletionTimeLimitRaise[],
): Parsed<AuthorizedWaveCompletionSuite> {
  return total(() => {
    const manifest = parseFrozenVerificationManifest(frozenManifestAuthority);
    if (!manifest.ok) return manifest;
    const suite = createAuthorizedWaveCompletionSuite({
      runId: active.runId,
      wave: active.wave,
      revision: active.revision,
      authorityDigest: active.authorityDigest,
      manifestDigest: manifest.value.manifestDigest,
      workspaceDigest,
      checks: [
        ENGINE_LINT_CHECK,
        ...(owner === null ? [] : [engineOwnerCheck(owner)]),
        ...manifest.value.projectChecks.map((check) => withRaisedLimit(check, raises)),
      ],
    });
    return suite.ok ? success(suite.value) : failure(suite.error.errors);
  });
}
