/**
 * Changed-File Lint (ADR-0164): what full-tier lint says about the files one
 * Task changed. Its stop shows the findings to the agent that can still fix
 * them, and its settlement refuses the attempt while any is left, so the Wave
 * Gate's own lint finds only what several Tasks caused together.
 *
 * A pure leaf: `proof-obligations.ts` imports it.
 */

import { isNonEmpty, mapNonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import { hasExactKeys, isRecord } from "./plain-record";

/**
 * One finding, on one line of at most {@link MAX_LINE_CHARS} characters:
 * `<repository path>:<line> [<rule>] <quoted source> — <fix>`. Only
 * {@link lintFindingOf} and the parsers mint one.
 */
export type LintFinding = string & { readonly __brand: "LintFinding" };

/** What a failed lint says. `skew` is why its rules may differ from the checkout's own, when they do: a diagnosis, not a finding. */
export type LintFailure = Readonly<{ findings: NonEmpty<LintFinding>; skew: string | null }>;

/** The verdict on one Task's changed files. A file the linter could not judge has none: observing it failed. */
export type ChangedFileLint = Readonly<{ kind: "clean" }> | (Readonly<{ kind: "failing" }> & LintFailure);

export const CHANGED_FILE_LINT_CLEAN: ChangedFileLint = Object.freeze({ kind: "clean" });

/** One finding or skew note always fits a settlement receipt's reason. */
const MAX_LINE_CHARS = 600;
const MAX_QUOTED_SOURCE_CHARS = 160;

const clip = (text: string, max: number): string => text.length <= max ? text : `${text.slice(0, max - 1)}…`;
const oneLine = (text: string): string => text.replace(/\s+/gu, " ").trim();

/** A long source line is cut before the fix, which the agent needs more. */
export const lintFindingOf = (
  { path, line, rule, text, fixHint }: Readonly<{ path: string; line: number; rule: string; text: string; fixHint: string }>,
): LintFinding =>
  clip(oneLine(`${path}:${line} [${rule}] ${clip(oneLine(text), MAX_QUOTED_SOURCE_CHARS)} — ${fixHint}`), MAX_LINE_CHARS) as LintFinding;

export const changedFileLintOf = (findings: readonly LintFinding[], skew: string | null): ChangedFileLint =>
  isNonEmpty(findings)
    ? Object.freeze({
        kind: "failing",
        findings: mapNonEmpty(findings, (finding) => finding),
        skew: skew === null ? null : clip(oneLine(skew), MAX_LINE_CHARS),
      })
    : CHANGED_FILE_LINT_CLEAN;

type LintParse<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; errors: readonly string[] }>;

const isBoundedLine = (raw: unknown): raw is string =>
  typeof raw === "string" && raw.trim() !== "" && raw.length <= MAX_LINE_CHARS && !/[\r\n]/u.test(raw);
const isFinding = (raw: unknown): raw is LintFinding => isBoundedLine(raw);
const isSkew = (raw: unknown): raw is string | null => raw === null || isBoundedLine(raw);
const isFindings = (raw: unknown): raw is readonly LintFinding[] => Array.isArray(raw) && raw.every(isFinding);

/** Parse the two fields of a {@link LintFailure}, whatever record holds them. */
export function parseLintFailure(raw: Readonly<Record<string, unknown>>, path: string): LintParse<LintFailure> {
  const { findings, skew } = raw;
  if (!isFindings(findings) || !isNonEmpty(findings)) {
    return { ok: false, errors: [`${path}.findings must be a non-empty array of non-empty lines`] };
  }
  return isSkew(skew)
    ? { ok: true, value: Object.freeze({ findings: mapNonEmpty(findings, (finding) => finding), skew }) }
    : { ok: false, errors: [`${path}.skew must be null or one non-empty line`] };
}

export function parseChangedFileLint(raw: unknown, path = "changedFileLint"): LintParse<ChangedFileLint> {
  if (isRecord(raw) && raw.kind === "clean" && hasExactKeys(raw, ["kind"])) return { ok: true, value: CHANGED_FILE_LINT_CLEAN };
  if (!isRecord(raw) || raw.kind !== "failing" || !hasExactKeys(raw, ["kind", "findings", "skew"])) {
    return { ok: false, errors: [`${path} must be decided: clean, or failing with its findings and skew`] };
  }
  const failed = parseLintFailure(raw, path);
  return failed.ok ? { ok: true, value: Object.freeze({ kind: "failing", ...failed.value }) } : failed;
}

/** One failed lint in a clause: how many findings, and the first. */
export const describeLintFailure = ({ findings }: LintFailure): string => `${findings.length} finding(s), first ${findings[0]}`;

// --- The settlement receipt's entry ---

/** The label a failed lint's receipt failure kind starts with; the JSON of a {@link LintReceiptEntry} follows it. */
export const CHANGED_FILE_LINT_FAILURE_KIND_PREFIX = "proof:changed-files-fail-lint ";

/** The findings that fit the receipt's bound, how many it leaves out, and the skew. The stored Proof keeps them all. */
export type LintReceiptEntry = Readonly<{ shown: readonly LintFinding[]; omitted: number; skew: string | null }>;

const encodeEntry = ({ omitted, shown, skew }: LintReceiptEntry): string =>
  `${CHANGED_FILE_LINT_FAILURE_KIND_PREFIX}${JSON.stringify({ omitted, shown, skew })}`;

/** The receipt failure kind of one failed lint, at most `maxLength` characters: the longest prefix of findings that fits. */
export function changedFileLintFailureKind({ findings, skew }: LintFailure, maxLength: number): string {
  const encoded = (shown: number): string => encodeEntry({ shown: findings.slice(0, shown), omitted: findings.length - shown, skew });
  let shown = findings.length;
  while (shown > 0 && encoded(shown).length > maxLength) shown -= 1;
  return encoded(shown);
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
  if (!isRecord(raw) || !hasExactKeys(raw, ["omitted", "shown", "skew"])) return refused;
  const { omitted, shown, skew } = raw;
  if (!isFindings(shown) || !isSkew(skew) || typeof omitted !== "number" || !Number.isSafeInteger(omitted) || omitted < 0) return refused;
  return shown.length + omitted === 0
    ? refused
    : { ok: true, value: Object.freeze({ shown: Object.freeze([...shown]), omitted, skew }) };
}

// --- What the agent reads ---

/** The most findings one stop block lists; the rest are only counted; a later block lists them once earlier findings are fixed. */
const MAX_BLOCK_FINDINGS = 40;

/** The lint check's part of a stop block. */
export function renderChangedFileLintBlock({ findings, skew }: LintFailure, blocksRemaining: number): string {
  const hidden = findings.length - MAX_BLOCK_FINDINGS;
  return [
    "LOOM LINT STOP CHECK: files your attempt changed fail the project's full lint.",
    ...(skew === null ? [] : [`⚠ ${skew}`]),
    "Fix every finding, one already in the file included; your Task does not settle while one is left:",
    ...findings.slice(0, MAX_BLOCK_FINDINGS).map((finding) => `- ${finding}`),
    ...(hidden > 0 ? [`- and ${hidden} more`] : []),
    "",
    blocksRemaining > 0
      ? `This check can hold your stop ${blocksRemaining} more time(s).`
      : "This check will not hold your stop again; the settlement still refuses these findings.",
  ].join("\n");
}
