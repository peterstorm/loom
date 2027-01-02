/**
 * Pure derivation and rendering of local code context for implementation
 * briefs (loom#625, G3/I4):
 * - Callee & sibling exported signatures (so agents reuse existing helpers and
 *   call APIs with their real types instead of guessing);
 * - Out-of-scope callers of the Task's implementation files (so agents see
 *   external call sites they must keep compatible);
 * - Codebase exemplars (1–2 nearby modules in the same layer/directory that
 *   anchor local house style and idioms).
 *
 * Pure and deterministic: operates only over already-read file texts and the
 * existing parse-only import/surface seams (`import-graph.ts`, `ts-surface.ts`,
 * `specifier-resolution.ts`). No I/O, no clock, no randomness.
 */

import { moduleImportedNames } from "./owner-verification/import-graph";
import { directoryOf } from "./owner-verification/repo-path";
import { resolveSpecifier } from "./owner-verification/specifier-resolution";
import type { PathAliases } from "./owner-verification/types";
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

/** One nearby or imported module's exported signatures. */
export type ModuleSignatureSummary = Readonly<{
  path: string;
  relation: "imported" | "sibling";
  signatures: readonly string[];
  omittedSignatures: number;
}>;

/** One out-of-scope file that imports a file the Task modifies. */
export type ExternalCaller = Readonly<{
  callerPath: string;
  targetPath: string;
  importedNames: readonly string[];
}>;

/** One nearby module excerpt anchored as a local house-style exemplar (G3/I4). */
export type CodeExemplar = Readonly<{
  path: string;
  reason: string;
  excerpt: string;
  truncated: boolean;
}>;

/** Deterministic local code context derived for one Task's implementation brief. */
export type BriefCodeContext = Readonly<{
  callees: readonly ModuleSignatureSummary[];
  callers: readonly ExternalCaller[];
  omittedCallers: number;
  exemplars: readonly CodeExemplar[];
}>;

export const EMPTY_BRIEF_CODE_CONTEXT: BriefCodeContext = Object.freeze({
  callees: Object.freeze([]),
  callers: Object.freeze([]),
  omittedCallers: 0,
  exemplars: Object.freeze([]),
});

export type BriefCodeContextInput = Readonly<{
  taskFiles: readonly string[];
  files: ReadonlyMap<string, string>;
  isTestFile: (path: string) => boolean;
  aliases?: PathAliases;
}>;

/** Whether `path` is a TypeScript or JavaScript source file (excluding `.d.ts` declarations). */
export const isBriefContextSource = (path: string): boolean =>
  TS_JS_SOURCE.test(path) && !DECLARATION_FILE.test(path);

const parentDirectoryOf = (dir: string): string | null => {
  if (dir === "" || dir === ".") return null;
  const parent = directoryOf(dir);
  return parent === dir ? null : parent;
};

const summarizeModule = (path: string, relation: "imported" | "sibling", text: string): ModuleSignatureSummary | null => {
  const all = readTsExportSignatures(path, text);
  if (all.length === 0) return null;
  const signatures = Object.freeze(all.slice(0, MAX_SIGNATURES_PER_MODULE));
  return Object.freeze({ path, relation, signatures, omittedSignatures: all.length - signatures.length });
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

/** Select up to `MAX_EXEMPLARS` nearby modules in the same directory or parent layer. */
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
    reason: string;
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
    const nonEmpty = lines.filter((line) => line.trim() !== "").length;
    if (nonEmpty < MIN_EXEMPLAR_NON_EMPTY_LINES) continue;
    candidates.push({
      path,
      dirTier: inExact ? 0 : 1,
      isBarrel: BARREL_FILE.test(path),
      distanceFromIdeal: Math.abs(lines.length - IDEAL_EXEMPLAR_LINES),
      reason: inExact
        ? `sibling module in ${dir || "."}`
        : `nearby module in ${dir}`,
      text,
    });
  }

  candidates.sort((left, right) =>
    left.dirTier - right.dirTier ||
    Number(left.isBarrel) - Number(right.isBarrel) ||
    left.distanceFromIdeal - right.distanceFromIdeal ||
    left.path.localeCompare(right.path),
  );

  return Object.freeze(candidates.slice(0, MAX_EXEMPLARS).map(({ path, reason, text }) => {
    const { excerpt, truncated } = buildExcerpt(text);
    return Object.freeze({ path, reason, excerpt, truncated });
  }));
}

/** Collect imported callees first, then same-directory siblings, capped at `MAX_CALLEE_MODULES`. */
function selectCallees(
  taskImplFiles: readonly string[],
  taskSet: ReadonlySet<string>,
  files: ReadonlyMap<string, string>,
  isTestFile: (path: string) => boolean,
  aliases: PathAliases,
  knownFiles: ReadonlySet<string>,
): readonly ModuleSignatureSummary[] {
  const importedPaths = new Set<string>();
  for (const implPath of [...taskImplFiles].sort()) {
    const text = files.get(implPath);
    if (text === undefined) continue;
    for (const specifier of moduleImportedNames(implPath, text).keys()) {
      const target = resolveSpecifier(implPath, specifier, aliases, knownFiles);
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
    .sort();

  const callees: ModuleSignatureSummary[] = [];
  for (const [path, relation] of [
    ...[...importedPaths].sort().map((path): readonly [string, "imported"] => [path, "imported"]),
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

/** Collect out-of-scope files that import any of the Task's implementation files, capped at `MAX_EXTERNAL_CALLERS`. */
function selectExternalCallers(
  taskImplSet: ReadonlySet<string>,
  taskSet: ReadonlySet<string>,
  files: ReadonlyMap<string, string>,
  aliases: PathAliases,
  knownFiles: ReadonlySet<string>,
): Readonly<{ callers: readonly ExternalCaller[]; omittedCallers: number }> {
  const allCallers: ExternalCaller[] = [];
  for (const callerPath of [...files.keys()].sort()) {
    if (taskSet.has(callerPath) || !isBriefContextSource(callerPath)) continue;
    const text = files.get(callerPath);
    if (text === undefined) continue;
    for (const [specifier, names] of moduleImportedNames(callerPath, text)) {
      const target = resolveSpecifier(callerPath, specifier, aliases, knownFiles);
      if (target !== null && taskImplSet.has(target)) {
        allCallers.push(Object.freeze({
          callerPath,
          targetPath: target,
          importedNames: Object.freeze([...names]),
        }));
      }
    }
  }
  allCallers.sort((left, right) =>
    left.targetPath.localeCompare(right.targetPath) || left.callerPath.localeCompare(right.callerPath),
  );
  const callers = Object.freeze(allCallers.slice(0, MAX_EXTERNAL_CALLERS));
  return { callers, omittedCallers: allCallers.length - callers.length };
}

/**
 * Derive deterministic local code context (callee/sibling signatures,
 * out-of-scope callers, and nearby exemplars) from already-read files.
 */
export function deriveBriefCodeContext({
  taskFiles,
  files,
  isTestFile,
  aliases = [],
}: BriefCodeContextInput): BriefCodeContext {
  const taskSet = new Set(taskFiles);
  const taskImplFiles = taskFiles.filter((path) => isBriefContextSource(path) && !isTestFile(path));
  if (taskImplFiles.length === 0) return EMPTY_BRIEF_CODE_CONTEXT;

  const taskImplSet = new Set(taskImplFiles);
  const knownFiles = new Set<string>([...files.keys(), ...taskFiles]);
  const callees = selectCallees(taskImplFiles, taskSet, files, isTestFile, aliases, knownFiles);
  const { callers, omittedCallers } = selectExternalCallers(taskImplSet, taskSet, files, aliases, knownFiles);
  const exemplars = selectExemplars(taskImplFiles, taskSet, files, isTestFile);

  return Object.freeze({ callees, callers, omittedCallers, exemplars });
}

const codeFenceLanguage = (path: string): string =>
  path.endsWith(".tsx") ? "tsx"
  : path.endsWith(".jsx") ? "jsx"
  : /\.(?:js|mjs|cjs)$/i.test(path) ? "javascript"
  : "typescript";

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

const renderCallersSubsection = (callers: readonly ExternalCaller[], omittedCallers: number): string | null => {
  if (callers.length === 0) return null;
  const lines = callers.map(({ callerPath, targetPath, importedNames }) => {
    const symbols = importedNames.length === 0 ? "side-effect import" : importedNames.map((n) => `\`${n}\``).join(", ");
    return `- \`${callerPath}\` imports ${symbols} from \`${targetPath}\``;
  });
  if (omittedCallers > 0) lines.push(`- … (+${omittedCallers} more out-of-scope callers)`);
  return [
    "### Out-of-Scope Callers",
    "These files outside your file list import modules you modify; preserve their call contracts unless the plan coordinates a removal:",
    ...lines,
  ].join("\n");
};

const renderExemplarsSubsection = (exemplars: readonly CodeExemplar[]): string | null => {
  if (exemplars.length === 0) return null;
  const blocks = exemplars.map(({ path, reason, excerpt, truncated }) => [
    `**\`${path}\`** (${reason}):`,
    `\`\`\`${codeFenceLanguage(path)}`,
    truncated ? `${excerpt}\n// ... (truncated)` : excerpt,
    "```",
  ].join("\n"));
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
    renderCallersSubsection(context.callers, context.omittedCallers),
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
