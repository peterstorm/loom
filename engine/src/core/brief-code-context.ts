/**
 * Pure derivation and rendering of local code context for implementation
 * briefs (loom#625, G3/I4):
 * - Callee & sibling exported signatures (so agents reuse existing helpers and
 *   call APIs with their real types instead of guessing);
 * - Out-of-scope callers of the Task's implementation files (so agents see
 *   external call sites they must keep compatible);
 * - Codebase exemplars (1–2 nearby modules in the same directory or sibling
 *   layer subdirectory that anchor local house style and idioms).
 *
 * Pure and deterministic: operates only over already-read file texts and the
 * existing parse-only import/surface seams (`import-graph.ts`, `ts-surface.ts`,
 * `specifier-resolution.ts`). No I/O, no clock, no randomness.
 */

import { match } from "ts-pattern";
import { nonEmpty, type NonEmpty } from "./orchestration-contract";
import { compareStrings } from "./ordering";
import { moduleImportedNames } from "./owner-verification/import-graph";
import { directoryOf } from "./owner-verification/repo-path";
import { resolveSpecifier } from "./owner-verification/specifier-resolution";
import { readTsExportSignatures } from "./skeleton/ts-surface";

/** Bounded context limits so briefs stay concise and focused. */
export const MAX_CALLEE_MODULES = 8;
export const MAX_SIGNATURES_PER_MODULE = 12;
export const MAX_EXTERNAL_CALLERS = 15;
export const MAX_EXEMPLARS = 2;
export const MAX_EXEMPLAR_LINES = 50;
export const MAX_EXEMPLAR_CHARS = 2_000;

const MIN_EXEMPLAR_NON_EMPTY_LINES = 8;
const IDEAL_EXEMPLAR_LINES = 80;
const TS_JS_SOURCE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const DECLARATION_FILE = /\.d\.(?:ts|mts|cts)$/i;
const BARREL_FILE = /(?:^|\/)index\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;

/** One nearby or imported module's exported signatures (guaranteed non-empty). */
export type ModuleSignatureSummary = Readonly<{
  path: string;
  relation: "imported" | "sibling";
  signatures: NonEmpty<string>;
  omittedSignatures: number;
}>;

/** What an out-of-scope caller imports from a Task module. */
export type ExternalCallerImports =
  | Readonly<{ kind: "side-effect" }>
  | Readonly<{ kind: "named"; names: NonEmpty<string> }>;

/** One out-of-scope file that imports a file the Task modifies. */
export type ExternalCaller = Readonly<{
  callerPath: string;
  targetPath: string;
  imports: ExternalCallerImports;
}>;

/** Bounded external callers: null when none exist, else at least one shown plus an omission count. */
export type BoundedCallers = Readonly<{
  shown: NonEmpty<ExternalCaller>;
  omitted: number;
}>;

/** Where a codebase exemplar sits relative to the Task's implementation directories. */
export type CodeExemplarProximity =
  | Readonly<{ kind: "same-directory"; dir: string }>
  | Readonly<{ kind: "nearby-layer"; dir: string }>;

/** One nearby module excerpt anchored as a local house-style exemplar (G3/I4). */
export type CodeExemplar = Readonly<{
  path: string;
  proximity: CodeExemplarProximity;
  excerpt: string;
  truncated: boolean;
}>;

/** Deterministic local code context derived for one Task's implementation brief. */
export type BriefCodeContext = Readonly<{
  callees: readonly ModuleSignatureSummary[];
  callers: BoundedCallers | null;
  exemplars: readonly CodeExemplar[];
}>;

export const EMPTY_BRIEF_CODE_CONTEXT: BriefCodeContext = Object.freeze({
  callees: Object.freeze([]),
  callers: null,
  exemplars: Object.freeze([]),
});

/**
 * Inputs for `deriveBriefCodeContext`.
 * Precondition: every entry in `taskFiles` and every key in `files` must be a
 * normalized repository-relative POSIX path (as produced by `normalizePlanPath`,
 * with no leading `./` or `\` separators).
 */
export type BriefCodeContextInput = Readonly<{
  taskFiles: readonly string[];
  files: ReadonlyMap<string, string>;
  isTestFile: (path: string) => boolean;
}>;

/** Whether `path` is a TypeScript or JavaScript source file (excluding `.d.ts` declarations). */
export const isBriefContextSource = (path: string): boolean =>
  TS_JS_SOURCE.test(path) && !DECLARATION_FILE.test(path);

const parentDirectoryOf = (dir: string): string | null =>
  dir === "" || dir === "." ? null : directoryOf(dir);

const summarizeModule = (path: string, relation: "imported" | "sibling", text: string): ModuleSignatureSummary | null => {
  const all = readTsExportSignatures(path, text);
  const sliced = nonEmpty(all.slice(0, MAX_SIGNATURES_PER_MODULE));
  if (sliced === null) return null;
  return Object.freeze({ path, relation, signatures: Object.freeze(sliced), omittedSignatures: all.length - sliced.length });
};

const buildExcerpt = (text: string): Readonly<{ excerpt: string; truncated: boolean }> => {
  const lines = text.split("\n");
  const slicedLines = lines.slice(0, MAX_EXEMPLAR_LINES);
  let excerpt = slicedLines.join("\n").trimEnd();
  let truncated = lines.length > MAX_EXEMPLAR_LINES;
  if (excerpt.length > MAX_EXEMPLAR_CHARS) {
    excerpt = excerpt.slice(0, MAX_EXEMPLAR_CHARS).trimEnd();
    truncated = true;
  }
  return { excerpt, truncated };
};

/**
 * Select up to `MAX_EXEMPLARS` non-trivial (`>= MIN_EXEMPLAR_NON_EMPTY_LINES`)
 * modules in the same directory or sibling subdirectories sharing the same
 * parent (excluding files directly in the parent directory), preferring
 * same-directory, non-barrel modules closest to `IDEAL_EXEMPLAR_LINES`.
 */
function selectExemplars(
  taskImplFiles: readonly string[],
  taskSet: ReadonlySet<string>,
  files: ReadonlyMap<string, string>,
  isTestFile: (path: string) => boolean,
): readonly CodeExemplar[] {
  const exactDirs = new Set(taskImplFiles.map(directoryOf));
  const parentDirs = new Set([...exactDirs].flatMap((dir) => {
    const parent = parentDirectoryOf(dir);
    return parent === null ? [] : [parent];
  }));

  type Candidate = Readonly<{
    path: string;
    dirTier: 0 | 1;
    isBarrel: boolean;
    distanceFromIdeal: number;
    proximity: CodeExemplarProximity;
    text: string;
  }>;

  const candidates: Candidate[] = [];
  for (const [path, text] of files) {
    if (taskSet.has(path) || !isBriefContextSource(path) || isTestFile(path)) continue;
    const dir = directoryOf(path);
    const parent = parentDirectoryOf(dir);
    const inExact = exactDirs.has(dir);
    const inParent = !inExact && parent !== null && parentDirs.has(parent);
    if (!inExact && !inParent) continue;
    const lines = text.split("\n");
    const nonEmptyCount = lines.filter((line) => line.trim() !== "").length;
    if (nonEmptyCount < MIN_EXEMPLAR_NON_EMPTY_LINES) continue;
    candidates.push({
      path,
      dirTier: inExact ? 0 : 1,
      isBarrel: BARREL_FILE.test(path),
      distanceFromIdeal: Math.abs(lines.length - IDEAL_EXEMPLAR_LINES),
      proximity: inExact
        ? Object.freeze({ kind: "same-directory", dir: dir || "." })
        : Object.freeze({ kind: "nearby-layer", dir }),
      text,
    });
  }

  candidates.sort((left, right) =>
    left.dirTier - right.dirTier ||
    Number(left.isBarrel) - Number(right.isBarrel) ||
    left.distanceFromIdeal - right.distanceFromIdeal ||
    compareStrings(left.path, right.path),
  );

  return Object.freeze(candidates.slice(0, MAX_EXEMPLARS).map(({ path, proximity, text }) => {
    const { excerpt, truncated } = buildExcerpt(text);
    return Object.freeze({ path, proximity, excerpt, truncated });
  }));
}

/** Collect imported callees first, then same-directory siblings, capped at `MAX_CALLEE_MODULES`. */
function selectCallees(
  taskImplFiles: readonly string[],
  taskSet: ReadonlySet<string>,
  files: ReadonlyMap<string, string>,
  isTestFile: (path: string) => boolean,
  knownFiles: ReadonlySet<string>,
): readonly ModuleSignatureSummary[] {
  const importedPaths = new Set<string>();
  for (const implPath of [...taskImplFiles].sort(compareStrings)) {
    const text = files.get(implPath);
    if (text === undefined) continue;
    for (const specifier of moduleImportedNames(implPath, text).keys()) {
      const target = resolveSpecifier(implPath, specifier, [], knownFiles);
      if (target !== null && !taskSet.has(target) && isBriefContextSource(target) && !isTestFile(target)) {
        importedPaths.add(target);
      }
    }
  }

  const taskDirs = new Set(taskImplFiles.map(directoryOf));
  const siblingPaths = [...files.keys()]
    .filter((path) =>
      !taskSet.has(path) &&
      !importedPaths.has(path) &&
      isBriefContextSource(path) &&
      !isTestFile(path) &&
      taskDirs.has(directoryOf(path)),
    )
    .sort(compareStrings);

  const callees: ModuleSignatureSummary[] = [];
  for (const [path, relation] of [
    ...[...importedPaths].sort(compareStrings).map((path): readonly [string, "imported"] => [path, "imported"]),
    ...siblingPaths.map((path): readonly [string, "sibling"] => [path, "sibling"]),
  ]) {
    if (callees.length >= MAX_CALLEE_MODULES) break;
    const text = files.get(path);
    if (text === undefined) continue;
    const summary = summarizeModule(path, relation, text);
    if (summary !== null) callees.push(summary);
  }
  return Object.freeze(callees);
}

/** Collect out-of-scope files that import any of the Task's implementation files, merging duplicate specifiers and capping at `MAX_EXTERNAL_CALLERS`. */
function selectExternalCallers(
  taskImplSet: ReadonlySet<string>,
  taskSet: ReadonlySet<string>,
  files: ReadonlyMap<string, string>,
  knownFiles: ReadonlySet<string>,
): BoundedCallers | null {
  const merged = new Map<string, { callerPath: string; targetPath: string; names: Set<string> }>();
  for (const [callerPath, text] of files) {
    if (taskSet.has(callerPath) || !isBriefContextSource(callerPath)) continue;
    for (const [specifier, names] of moduleImportedNames(callerPath, text)) {
      const target = resolveSpecifier(callerPath, specifier, [], knownFiles);
      if (target === null || !taskImplSet.has(target)) continue;
      const pairKey = `${callerPath}\0${target}`;
      const existing = merged.get(pairKey) ?? { callerPath, targetPath: target, names: new Set<string>() };
      for (const name of names) existing.names.add(name);
      merged.set(pairKey, existing);
    }
  }

  const allCallers: ExternalCaller[] = [...merged.values()]
    .map(({ callerPath, targetPath, names }) => {
      const sorted = nonEmpty([...names].sort(compareStrings));
      const imports: ExternalCallerImports = sorted === null
        ? Object.freeze({ kind: "side-effect" })
        : Object.freeze({ kind: "named", names: Object.freeze(sorted) });
      return Object.freeze({ callerPath, targetPath, imports });
    })
    .sort((left, right) =>
      compareStrings(left.targetPath, right.targetPath) || compareStrings(left.callerPath, right.callerPath),
    );

  const shown = nonEmpty(allCallers.slice(0, MAX_EXTERNAL_CALLERS));
  return shown === null
    ? null
    : Object.freeze({ shown: Object.freeze(shown), omitted: allCallers.length - shown.length });
}

/**
 * Derive deterministic local code context (callee/sibling signatures,
 * out-of-scope callers, and nearby exemplars) from already-read files.
 */
export function deriveBriefCodeContext({
  taskFiles,
  files,
  isTestFile,
}: BriefCodeContextInput): BriefCodeContext {
  const taskSet = new Set(taskFiles);
  const taskImplFiles = taskFiles.filter((path) => isBriefContextSource(path) && !isTestFile(path));
  if (taskImplFiles.length === 0) return EMPTY_BRIEF_CODE_CONTEXT;

  const taskImplSet = new Set(taskImplFiles);
  const knownFiles = new Set<string>([...files.keys(), ...taskFiles]);
  const callees = selectCallees(taskImplFiles, taskSet, files, isTestFile, knownFiles);
  const callers = selectExternalCallers(taskImplSet, taskSet, files, knownFiles);
  const exemplars = selectExemplars(taskImplFiles, taskSet, files, isTestFile);

  return Object.freeze({ callees, callers, exemplars });
}

function codeFenceLanguage(path: string): string {
  if (path.endsWith(".tsx")) return "tsx";
  if (path.endsWith(".jsx")) return "jsx";
  if (/\.(?:js|mjs|cjs)$/i.test(path)) return "javascript";
  return "typescript";
}

const fenceFor = (excerpt: string): string => {
  const runs = excerpt.match(/`+/g) ?? [];
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 2);
  return "`".repeat(longest + 1);
};

const renderCalleesSubsection = (callees: readonly ModuleSignatureSummary[]): string | null => {
  if (callees.length === 0) return null;
  const blocks = callees.map(({ path, relation, signatures, omittedSignatures }) => {
    const lines = signatures.map((sig) => `  - \`${sig}\``);
    if (omittedSignatures > 0) lines.push(`  - … (+${omittedSignatures} more exports)`);
    return `- \`${path}\` (${relation}):\n${lines.join("\n")}`;
  });
  return [
    "### Callee & Sibling Signatures",
    "Reuse these existing exports and types instead of re-implementing them:",
    ...blocks,
  ].join("\n");
};

const renderCallerImports = (imports: ExternalCallerImports): string =>
  match(imports)
    .with({ kind: "side-effect" }, () => "side-effect import")
    .with({ kind: "named" }, ({ names }) => names.map((name) => `\`${name}\``).join(", "))
    .exhaustive();

const renderCallersSubsection = (callers: BoundedCallers | null): string | null => {
  if (callers === null) return null;
  const lines = callers.shown.map(({ callerPath, targetPath, imports }) =>
    `- \`${callerPath}\` imports ${renderCallerImports(imports)} from \`${targetPath}\``);
  if (callers.omitted > 0) lines.push(`- … (+${callers.omitted} more out-of-scope callers)`);
  return [
    "### Out-of-Scope Callers",
    "These files outside your file list import modules you modify; preserve their call contracts unless the plan coordinates a removal:",
    ...lines,
  ].join("\n");
};

const renderExemplarProximity = (proximity: CodeExemplarProximity): string =>
  match(proximity)
    .with({ kind: "same-directory" }, ({ dir }) => `sibling module in ${dir}`)
    .with({ kind: "nearby-layer" }, ({ dir }) => `nearby module in ${dir}`)
    .exhaustive();

const renderExemplarsSubsection = (exemplars: readonly CodeExemplar[]): string | null => {
  if (exemplars.length === 0) return null;
  const blocks = exemplars.map(({ path, proximity, excerpt, truncated }) => {
    const fence = fenceFor(excerpt);
    return [
      `**\`${path}\`** (${renderExemplarProximity(proximity)}):`,
      `${fence}${codeFenceLanguage(path)}`,
      truncated ? `${excerpt}\n// ... (truncated)` : excerpt,
      fence,
    ].join("\n");
  });
  return [
    "### Codebase Exemplars",
    "Match the house style, error handling, and module patterns shown in these nearby modules:",
    "",
    blocks.join("\n\n"),
  ].join("\n");
};

/**
 * Render `BriefCodeContext` as the `## Local Code Context` section, or `""`
 * when no callee signatures, external callers, or exemplars were found.
 */
export function renderBriefCodeContext(context: BriefCodeContext): string {
  const subsections = [
    renderCalleesSubsection(context.callees),
    renderCallersSubsection(context.callers),
    renderExemplarsSubsection(context.exemplars),
  ].filter((part): part is string => part !== null);
  if (subsections.length === 0) return "";
  return [
    "## Local Code Context",
    "",
    "Derived deterministically from the repository's import graph and nearby modules.",
    "",
    subsections.join("\n\n"),
  ].join("\n");
}
