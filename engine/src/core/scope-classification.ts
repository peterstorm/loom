/**
 * Pure standalone-review scope policy: which changed paths are reviewable, how
 * a frozen scope classifies into the metadata `selectStandaloneReviewers`
 * consumes, and how Git numstat output counts additions. The program volume
 * runs the Git probes; every rule here is table-testable with plain data.
 */
import { posix } from "node:path";
import { isExcludedRemediationPath, parseCanonicalRepositoryRelativePath } from "./remediation-machine";
import type { StandaloneReviewKind, StandaloneReviewMetadata } from "./standalone-review-scope";
import { isOrchestrationRecordPath } from "./orchestration-records";
import { compareStrings } from "./ordering";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";

export const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".java", ".rs", ".py", ".go", ".c", ".cpp"]);
export const TYPE_EXTENSIONS = new Set([".ts", ".tsx", ".d.ts", ".java", ".rs"]);

/**
 * Changed-path discovery omits paths this repository cannot canonicalize and
 * Loom's engine evidence (run directories, harness state, Git metadata). Callers
 * that require explicit complete coverage must supply and parse that scope
 * instead of treating this filter as rejection authority.
 */
export function reviewablePath(path: string): boolean {
  const parsed = parseCanonicalRepositoryRelativePath(path, "standalone review scope path");
  return parsed.ok && !isExcludedRemediationPath(parsed.value);
}

/** The three change sets a derived review scope is the union of. */
export type ChangedPathLists = Readonly<{
  unstaged: readonly string[];
  staged: readonly string[];
  committed: readonly string[];
}>;

/** Changed-path lists with the Orchestration Records taken out, and the records taken out. */
export type RecordPartition = Readonly<{
  /** Each list with no Orchestration Record left in it. */
  lists: ChangedPathLists;
  /** Every Orchestration Record any list held, once each, in byte order. */
  records: readonly string[];
}>;

/** The sorted, de-duplicated union of the change sets: the paths a derived scope reviews. */
export function changedPathUnion(lists: ChangedPathLists): readonly string[] {
  return Object.freeze([...new Set([...lists.unstaged, ...lists.staged, ...lists.committed])].sort(compareStrings));
}

/**
 * Leave the Orchestration Records out of observed change sets (ADR-0135). The
 * shell applies this when it observes paths, never when a recorded Run
 * re-derives its scope, so a Run registered before ADR-0135 keeps its scope.
 */
export function leaveOutOrchestrationRecords(observed: ChangedPathLists): RecordPartition {
  const kept = (paths: readonly string[]): readonly string[] =>
    Object.freeze(paths.filter((path) => !isOrchestrationRecordPath(path)));
  return Object.freeze({
    lists: Object.freeze({ unstaged: kept(observed.unstaged), staged: kept(observed.staged), committed: kept(observed.committed) }),
    records: Object.freeze(changedPathUnion(observed).filter(isOrchestrationRecordPath)),
  });
}

/**
 * What a review started without `--files` reviews:
 * - `reviewable`: the union of the record-free lists, with the records left out
 *   of it (possibly none), so `start` can say what it did not review;
 * - `records-only`: every changed path was an Orchestration Record, so there is
 *   nothing to review and `start` refuses by naming them;
 * - `no-change`: nothing changed at all; the scope parser's own refusal applies.
 */
export type DerivedReviewScope =
  | Readonly<{ kind: "reviewable"; paths: NonEmpty<string>; leftOutRecords: readonly string[] }>
  | Readonly<{ kind: "records-only"; records: NonEmpty<string> }>
  | Readonly<{ kind: "no-change" }>;

/** Decide a derived review scope from a record partition. Pure and total. */
export function deriveReviewScope(partition: RecordPartition): DerivedReviewScope {
  const paths = nonEmpty(changedPathUnion(partition.lists));
  if (paths !== null) return Object.freeze({ kind: "reviewable", paths, leftOutRecords: partition.records });
  const records = nonEmpty(partition.records);
  return records === null ? Object.freeze({ kind: "no-change" }) : Object.freeze({ kind: "records-only", records });
}

/** How many left-out records a refusal names before it summarizes the rest. */
const NAMED_RECORDS = 5;

/** The refusal for a records-only derived scope: names up to five records and the flag that reviews them. */
export function recordsOnlyRefusal(records: NonEmpty<string>): string {
  const named = records.slice(0, NAMED_RECORDS).join(", ");
  const rest = records.length > NAMED_RECORDS ? ` and ${records.length - NAMED_RECORDS} more` : "";
  return `every changed path is an Orchestration Record, which a derived review scope leaves out (ADR-0135): ${named}${rest}. ` +
    "Name the records with --files to review them";
}

/** Sum the additions column of `git diff --numstat` output; binary rows ("-") count zero. */
export function parseNumstatAdditions(output: string): number {
  return output.split("\n").reduce((sum, line) => {
    const additions = Number.parseInt(line.split("\t", 1)[0] ?? "", 10);
    return sum + (Number.isFinite(additions) ? additions : 0);
  }, 0);
}

/**
 * Pure scope classification — the policy `selectStandaloneReviewers` consumes,
 * separated from the git subprocess that measures `additions` so the rules are
 * table-testable with plain data. Both regexes anchor their directory-name
 * alternatives to a full path segment: `docs?`/`README` must be followed by a
 * separator, an extension dot, or end-of-path, so `docker-compose.yml` and
 * `src/docker/build.ts` are NOT documentation.
 */
export function classifyScope(
  kind: StandaloneReviewKind,
  scope: readonly string[],
  created: ReadonlySet<string>,
  additions: number,
): StandaloneReviewMetadata {
  const extensions = scope.map((path) => posix.extname(path).toLowerCase());
  const languages = [...new Set(extensions.filter(Boolean).map((extension) => extension.slice(1)))].sort();
  const sourceOrTestChanged = scope.some((path, index) =>
    SOURCE_EXTENSIONS.has(extensions[index]) || /(^|\/)(test|tests|__tests__)(\/|$)/.test(path));
  // Canonically, docsOnly implies commentsChanged and excludes sourceOrTestChanged.
  const docsOnly = !sourceOrTestChanged
    && scope.every((path) => /(^|\/)(docs?|README)(\/|\.|$)|\.(md|mdx|txt)$/.test(path));
  return Object.freeze({
    requestedKinds: Object.freeze([kind]) as readonly [StandaloneReviewKind],
    ...(docsOnly
      ? { docsOnly: true as const, sourceOrTestChanged: false as const, commentsChanged: true as const }
      : { docsOnly: false as const, sourceOrTestChanged, commentsChanged: scope.some((path) => /\.(md|mdx)$/.test(path)) }),
    typesChanged: scope.some((_, index) => TYPE_EXTENSIONS.has(extensions[index])),
    additions,
    fileCount: scope.length,
    // "New structure" means a genuinely NEW deep path (a fresh service,
    // package, or migration directory) — not an ordinary edit to an existing
    // deeply nested file.
    newStructure: scope.some((path) => created.has(path) && path.split("/").length >= 4),
    languages: Object.freeze(languages),
  });
}
