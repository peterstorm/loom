/**
 * Changed-File Lint (ADR-0164): what full-tier lint says about the files one
 * Task changed. Its stop shows the findings to the agent that can still fix
 * them, and its settlement refuses the attempt while any is left, so the Wave
 * Gate's own lint finds only what several Tasks caused together.
 *
 * A pure leaf: `proof-obligations.ts` imports it.
 */

import { isNonEmpty, mapNonEmpty, type NonEmpty } from "./orchestration-contract/identity";

/** One finding: `<repository path>:<line> [<rule>] <remedy>`, on one line. */
export type LintFinding = string;

/** The verdict on one Task's changed files. A file the linter could not judge has none: observing it failed. */
export type ChangedFileLint =
  | Readonly<{ kind: "clean" }>
  | Readonly<{ kind: "failing"; findings: NonEmpty<LintFinding> }>;

export const CHANGED_FILE_LINT_CLEAN: ChangedFileLint = Object.freeze({ kind: "clean" });

export const changedFileLintOf = (findings: readonly LintFinding[]): ChangedFileLint =>
  isNonEmpty(findings)
    ? Object.freeze({ kind: "failing", findings: mapNonEmpty(findings, (finding) => finding) })
    : CHANGED_FILE_LINT_CLEAN;

type LintParse<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; errors: readonly string[] }>;

const isRecord = (raw: unknown): raw is Readonly<Record<string, unknown>> =>
  typeof raw === "object" && raw !== null && !Array.isArray(raw);

const isFinding = (raw: unknown): raw is LintFinding => typeof raw === "string" && raw.trim() !== "";

const holdsExactly = (raw: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean =>
  Object.keys(raw).sort().join() === [...keys].sort().join();

export function parseLintFindings(raw: unknown, path: string): LintParse<NonEmpty<LintFinding>> {
  const findings: readonly unknown[] = Array.isArray(raw) ? raw : [];
  const parsed = findings.filter(isFinding);
  return parsed.length === findings.length && isNonEmpty(parsed)
    ? { ok: true, value: mapNonEmpty(parsed, (finding) => finding) }
    : { ok: false, errors: [`${path} must be a non-empty array of non-empty strings`] };
}

export function parseChangedFileLint(raw: unknown, path = "changedFileLint"): LintParse<ChangedFileLint> {
  if (isRecord(raw) && raw.kind === "clean" && holdsExactly(raw, ["kind"])) return { ok: true, value: CHANGED_FILE_LINT_CLEAN };
  if (!isRecord(raw) || raw.kind !== "failing" || !holdsExactly(raw, ["kind", "findings"])) {
    return { ok: false, errors: [`${path} must be decided: clean, or failing with its findings`] };
  }
  const findings = parseLintFindings(raw.findings, `${path}.findings`);
  return findings.ok ? { ok: true, value: Object.freeze({ kind: "failing", findings: findings.value }) } : findings;
}

// --- The settlement receipt's entry ---

/** The label a failed lint's receipt failure kind starts with; the JSON of a {@link LintReceiptEntry} follows it. */
export const CHANGED_FILE_LINT_FAILURE_KIND_PREFIX = "proof:changed-files-fail-lint ";

/** The findings that fit the receipt's bound, and how many it leaves out. The stored Proof keeps them all. */
export type LintReceiptEntry = Readonly<{ shown: readonly LintFinding[]; omitted: number }>;

const encodeEntry = (shown: readonly LintFinding[], omitted: number): string =>
  `${CHANGED_FILE_LINT_FAILURE_KIND_PREFIX}${JSON.stringify({ omitted, shown })}`;

/** The receipt failure kind of one failed lint, at most `maxLength` characters: the longest prefix of findings that fits. */
export function changedFileLintFailureKind(findings: NonEmpty<LintFinding>, maxLength: number): string {
  let shown = findings.length;
  while (shown > 0 && encodeEntry(findings.slice(0, shown), findings.length - shown).length > maxLength) shown -= 1;
  return encodeEntry(findings.slice(0, shown), findings.length - shown);
}

/** Parse a receipt failure kind minted by {@link changedFileLintFailureKind}. */
export function parseChangedFileLintFailureKind(kind: string): LintParse<LintReceiptEntry> {
  const refused = { ok: false, errors: ["changed-file lint failure kind is not one this engine mints"] } as const;
  if (!kind.startsWith(CHANGED_FILE_LINT_FAILURE_KIND_PREFIX)) return refused;
  let raw: unknown;
  try {
    raw = JSON.parse(kind.slice(CHANGED_FILE_LINT_FAILURE_KIND_PREFIX.length));
  } catch {
    return refused;
  }
  if (!isRecord(raw) || !holdsExactly(raw, ["omitted", "shown"])) return refused;
  const { omitted } = raw;
  const entries: readonly unknown[] | null = Array.isArray(raw.shown) ? raw.shown : null;
  if (entries === null || typeof omitted !== "number" || !Number.isSafeInteger(omitted) || omitted < 0) return refused;
  const shown = entries.filter(isFinding);
  return shown.length !== entries.length || shown.length + omitted === 0
    ? refused
    : { ok: true, value: Object.freeze({ shown: Object.freeze(shown), omitted }) };
}

// --- What the agent reads ---

/** The most findings one stop block lists; the rest are counted, and the next stop shows them. */
const MAX_BLOCK_FINDINGS = 40;

/** The lint check's part of a stop block. */
export function renderChangedFileLintBlock(findings: NonEmpty<LintFinding>, blocksRemaining: number): string {
  const hidden = findings.length - MAX_BLOCK_FINDINGS;
  return [
    "LOOM LINT STOP CHECK: files your attempt changed fail the project's full lint.",
    "Fix every finding, one already in the file included; your Task does not settle while one is left:",
    ...findings.slice(0, MAX_BLOCK_FINDINGS).map((finding) => `- ${finding}`),
    ...(hidden > 0 ? [`- and ${hidden} more`] : []),
    "",
    blocksRemaining > 0
      ? `This check can hold your stop ${blocksRemaining} more time(s).`
      : "This check will not hold your stop again; the settlement still refuses these findings.",
  ].join("\n");
}
