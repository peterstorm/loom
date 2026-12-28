/**
 * Panel run shell — the filesystem boundary of the architecture panel's
 * `helper panel-contract`.
 *
 * Companion to `core/panel-kernel.ts`: the kernel owns the pure envelope rules,
 * this owns the untrusted-path rules. The panel writes its artifacts into a
 * unique run directory under a runs-root inside the cwd, and the helper must
 * reject a symlinked hop, an escaping path, and an empty or non-regular
 * artifact before any agent output is believed.
 *
 * Not pure: lstat/realpath/read/write. Kept out of `core/` for that reason.
 */

import {
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { HookResult } from "../../types";
import type { ParseResult, RunLayout } from "../../core/panel-kernel";
import { ARCHITECTURE_LAYOUT, fail, ok } from "../../core/panel-kernel";
import { admitPanelRun, type AdmittedPanelRun, type PanelContractResult } from "../../core/panel-contract";
import { describeCause } from "../../utils/describe-cause";

// `RunLayout` and the architecture layout are pure data and live in the kernel, beside
// the manifest parsers that give them meaning — those parsers used to hardcode
// `"interview.md"` / `"candidates"` while this module declared them as
// constants, with nothing comparing the two. Re-exported so the shell's own
// callers need not know where the definition moved.
export { ARCHITECTURE_LAYOUT } from "../../core/panel-kernel";
export type { RunLayout } from "../../core/panel-kernel";

export { argumentValue } from "./cli-args";

export function contractError(context: string, errors: readonly string[]) {
  return {
    kind: "error" as const,
    message: [`${context} contract failed:`, ...errors.map((error) => `- ${error}`)].join("\n"),
  };
}

export type RunBoundary = Readonly<{ runDir: string; manifestPath: string }>;

/** The runs-root must sit inside the cwd, reached without traversing a symlink.
 *  Every hop is checked, not just the leaf: a symlinked ancestor is enough to
 *  point the whole run somewhere the containment checks never see. */
function runsRootErrors(cwd: string, fromCwd: string): string[] {
  const errors: string[] = [];
  if (isAbsolute(fromCwd) || fromCwd === ".." || fromCwd.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) {
    errors.push("panel-runs root must be inside the current working directory");
    return errors;
  }
  let cursor = cwd;
  for (const segment of fromCwd.split(/[\\/]/).filter(Boolean)) {
    cursor = join(cursor, segment);
    try {
      if (lstatSync(cursor).isSymbolicLink()) errors.push(`path component must not be a symbolic link: ${cursor}`);
    } catch (error) {
      errors.push(`cannot inspect path component ${cursor}: ${error instanceof Error ? error.message : String(error)}`);
      break;
    }
  }
  return errors;
}

/** One run-scoped path's shape check: exists, right kind, not a symlink. */
function entryErrors(label: string, path: string, kind: "directory" | "file"): string[] {
  const errors: string[] = [];
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) errors.push(`${label} must not be a symbolic link: ${path}`);
    if (kind === "directory" && !stat.isDirectory()) errors.push(`${label} must be a directory: ${path}`);
    if (kind === "file" && (!stat.isFile() || stat.size === 0)) errors.push(`${label} must be a non-empty regular file: ${path}`);
  } catch (error) {
    errors.push(`cannot inspect ${label} ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return errors;
}

/** Bind the run to an explicit panel-runs root and reject every symlinked hop. */
export function parseRunBoundary(runsRoot: string, manifestPath: string): ParseResult<RunBoundary> {
  const cwd = realpathSync(process.cwd());
  const absoluteRoot = resolve(runsRoot);
  const absoluteManifest = resolve(manifestPath);
  const absoluteRunDir = dirname(absoluteManifest);

  const errors = runsRootErrors(cwd, relative(cwd, absoluteRoot));
  if (manifestPath.split(/[\\/]/).some((segment) => segment === "." || segment === "..")) {
    errors.push(`manifest path must not contain dot path segments: ${manifestPath}`);
  }
  if (dirname(absoluteRunDir) !== absoluteRoot) {
    errors.push("manifest must be directly inside one run directory under --runs-root");
  }
  if (absoluteManifest !== join(absoluteRunDir, "manifest.json")) {
    errors.push("manifest filename must be exactly manifest.json");
  }
  errors.push(...entryErrors("run directory", absoluteRunDir, "directory"));
  errors.push(...entryErrors("manifest", absoluteManifest, "file"));
  try {
    if (realpathSync(dirname(manifestPath)) !== absoluteRunDir) {
      errors.push(`manifest run directory must resolve directly to its lexical path: ${dirname(manifestPath)}`);
    }
    if (realpathSync(manifestPath) !== absoluteManifest) {
      errors.push(`manifest must resolve directly to its lexical path: ${manifestPath}`);
    }
  } catch (error) {
    errors.push(`cannot resolve manifest boundary ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (errors.length > 0) return fail(errors);
  return ok({ runDir: dirname(manifestPath), manifestPath });
}

/** One artifact's existence/shape/containment check. Returns null when the file
 *  is a non-empty regular file resolving directly inside `expectedParent`. */
export function artifactError(path: string, expectedParent: string): string | null {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return `artifact must not be a symbolic link: ${path}`;
    if (!stat.isFile() || stat.size === 0) {
      return `artifact must be a non-empty regular file: ${path}`;
    }
    if (dirname(realpathSync(path)) !== expectedParent) {
      return `artifact resolves outside its run-scoped directory: ${path}`;
    }
    return null;
  } catch (error) {
    return `cannot verify artifact ${path}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * Every artifact one run names, each checked against the directory it must
 * resolve into.
 *
 * Two TIERS, taken as separate arguments: context files (the interview digest,
 * the findings brief) sit at the run root, item files (candidates, findings) in
 * the run's item directory. Both panels ran this loop; the architecture copy
 * discriminated the tiers after the fact by comparing each path against
 * `manifest.interviewFile` by VALUE, which is safe only because
 * `parsePanelManifest` guarantees candidate paths live under `candidates/` — a
 * guarantee held two modules away with nothing linking them. Change
 * `candidateFilename` or the layout so a candidate path could equal a context
 * path, and that copy would check the candidate against the run root instead of
 * the item directory: a containment check passing on a path it should reject.
 * Which list a path came from is the fact that decides the tier, so it is the
 * fact the signature carries.
 */
export function runArtifactErrors(
  runDir: string,
  layout: RunLayout,
  contextPaths: readonly string[],
  itemPaths: readonly string[],
): string[] {
  const resolved = realRunDir(runDir);
  if (!resolved.ok) return [...resolved.errors];
  const root = resolved.value;
  const itemDir = join(root, layout.itemDir);
  const check = (path: string, parent: string): string[] => {
    const error = artifactError(path, parent);
    return error ? [error] : [];
  };
  return [
    ...contextPaths.flatMap((path) => check(path, root)),
    ...itemPaths.flatMap((path) => check(path, itemDir)),
    ...(itemPaths.length === 0 ? [] : surplusItemErrors(itemDir, itemPaths, layout)),
  ];
}

/**
 * Item files on disk that the manifest does not name.
 *
 * The exact-set rules prove the manifest names every EXPECTED item; nothing
 * looked at what is actually in the item directory. A surplus
 * `candidate-performance-first.md` is not junk to ignore — it is positive
 * evidence that the panel which RAN was larger than the manifest claims, the
 * same reasoning `surplusVerdictErrors` applies to the verdict directory. The
 * architecture panel had no analogue, so a run with five designed candidates and
 * a two-candidate manifest declared a winner from two of five at exit 0, with
 * nothing on stderr.
 *
 * A missing item directory is NOT an error here: `artifactError` above already
 * reports every named item that does not resolve, and reporting the absence
 * twice tells the operator nothing new.
 */
function surplusItemErrors(
  itemDir: string,
  itemPaths: readonly string[],
  layout: RunLayout,
): string[] {
  let names: readonly string[];
  try {
    names = readdirSync(itemDir);
  } catch (error) {
    // Missing is already diagnosed once per named artifact by artifactError.
    // Every other failure leaves the on-disk item set unknown and must block.
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    return [
      `cannot list ${layout.itemDir} directory ${itemDir}: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }
  const named = new Set(itemPaths.map((path) => basename(path)));
  const surplus = names.filter((name) => !named.has(name)).sort();
  return surplus.length === 0
    ? []
    : [
        `${layout.itemDir} directory holds ${surplus.length} file(s) the manifest does not name ` +
          `(${surplus.join(", ")}) — the panel that produced them was larger than the manifest ` +
          `declares, so this run would decide on a subset of the work done`,
      ];
}

/**
 * Read and admit the architecture panel run in `directory`, whose manifest names
 * its files below `namedDirectory` (the same directory, as the panel was started
 * with it). The interview digest must exist always; the candidates only once they
 * should, because a manifest is checked before any designer has written one.
 */
export function readPanelRun(
  directory: string,
  namedDirectory: string,
  designers: number,
  stage: "before-candidates" | "with-candidates",
): PanelContractResult<AdmittedPanelRun> {
  const refused = (contract: string, errors: readonly string[]) => ({ ok: false as const, failure: { contract, errors } });
  let artifacts: Parameters<typeof admitPanelRun>[0];
  try {
    const manifestJson: unknown = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf-8"));
    const interviewJson: unknown = JSON.parse(readFileSync(join(directory, ARCHITECTURE_LAYOUT.contextJson), "utf-8"));
    artifacts = { manifestJson, interviewJson, interviewMarkdown: readFileSync(join(directory, ARCHITECTURE_LAYOUT.contextMd), "utf-8") };
  } catch (error) {
    return refused("panel JSON", [`cannot read manifest/interview artifacts: ${describeCause(error)}`]);
  }
  const admitted = admitPanelRun(artifacts, namedDirectory, ARCHITECTURE_LAYOUT, designers);
  if (!admitted.ok) return admitted;
  const errors = runArtifactErrors(directory, ARCHITECTURE_LAYOUT,
    [ARCHITECTURE_LAYOUT.contextMd, ARCHITECTURE_LAYOUT.contextJson].map((file) => join(directory, file)),
    stage === "with-candidates" ? admitted.value.candidates.map((file) => join(directory, ARCHITECTURE_LAYOUT.itemDir, file)) : []);
  return errors.length > 0 ? refused("panel artifacts", errors) : admitted;
}

/** Canonical per-criterion verdict path. Positional by index, but the content
 *  is re-validated against `criteria[index]` when read, so a verdict written to
 *  the wrong slot is a hard error rather than a silent mis-adjudication. */
export function verdictPath(runDir: string, layout: RunLayout, index: number): string {
  return join(runDir, layout.verdictDir, `verdict-${index + 1}.json`);
}

/** Resolve a run directory once, so every containment check compares against
 *  the same real path. Errors are returned, never thrown — a panel helper's
 *  failure must reach the operator as a contract diagnostic. */
export function realRunDir(runDir: string): ParseResult<string> {
  try {
    return ok(realpathSync(runDir));
  } catch (error) {
    return fail([`cannot resolve run directory ${runDir}: ${error instanceof Error ? error.message : String(error)}`]);
  }
}

/** The verdict files a run holds, in the order of the criteria they are numbered by. */
export function verdictFiles(verdictsDir: string): ParseResult<readonly Readonly<{ name: string; index: number }>[]> {
  let names: readonly string[];
  try {
    names = readdirSync(verdictsDir);
  } catch (error) {
    return fail([`cannot list verdict directory ${verdictsDir}: ${error instanceof Error ? error.message : String(error)}`]);
  }
  return ok(names
    .flatMap((name) => {
      const match = /^verdict-(\d+)\.json$/.exec(name);
      return match ? [{ name, index: Number(match[1]) }] : [];
    })
    .sort((a, b) => a.index - b.index));
}

/**
 * Verdict files numbered past the criteria set, which the read loop below would
 * otherwise never open.
 *
 * A surplus `verdict-4.json` is not junk to ignore — it is positive evidence
 * that the panel which actually RAN was larger than the criteria set now
 * claims. That is exactly the shape a shrunken panel leaves behind, and
 * ignoring it is what let a 5-lens run be adjudicated as a 3-lens one with a lower absolute refutation
 * bar. Reported, never silently skipped.
 */
function surplusVerdictErrors(verdictsDir: string, expected: number): readonly string[] {
  const listed = verdictFiles(verdictsDir);
  if (!listed.ok) return listed.errors;
  const surplus = listed.value.filter(({ index }) => index > expected).map(({ name }) => name);

  return surplus.length === 0
    ? []
    : [
        `verdict directory holds ${surplus.length} verdict file(s) beyond the ${expected} this run ` +
          `expects (${surplus.join(", ")}) — the panel that produced them was larger than the ` +
          `criteria set names, so this tally would adjudicate on a subset of the votes cast`,
      ];
}

/**
 * Read and re-validate every criterion's verdict from disk.
 *
 * Both panels re-read rather than trusting the step that just wrote — the
 * verdict operation validated ONE agent's output in isolation, and nothing
 * until now has looked at the collected set. Shared because it is the same
 * loop: per-criterion path, artifact shape check, read, parse, prefix every
 * diagnostic with the file that produced it, and collect across all of them so
 * a re-run learns every bad verdict at once rather than the first.
 */
export function readVerdicts<T, Criterion extends string>(
  runDir: string,
  layout: RunLayout,
  verdictsDir: string,
  criteria: readonly Criterion[],
  parse: (raw: string, criterion: Criterion) => ParseResult<T>,
): ParseResult<readonly T[]> {
  const verdicts: T[] = [];
  const errors: string[] = [...surplusVerdictErrors(verdictsDir, criteria.length)];
  for (const [index, criterion] of criteria.entries()) {
    const path = verdictPath(runDir, layout, index);
    const fileError = artifactError(path, verdictsDir);
    if (fileError) {
      errors.push(fileError);
      continue;
    }
    let raw: string;
    try {
      raw = readFileSync(path, "utf-8");
    } catch (error) {
      errors.push(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const parsed = parse(raw, criterion);
    if (!parsed.ok) {
      errors.push(...parsed.errors.map((error) => `${path}: ${error}`));
      continue;
    }
    verdicts.push(parsed.value);
  }
  return errors.length > 0 ? fail(errors) : ok(verdicts);
}

export function writeCanonicalOutput(output: string): HookResult {
  try {
    writeFileSync(process.stdout.fd, output);
    return { kind: "allow" as const };
  } catch (error) {
    return contractError("canonical output", [
      `stdout write failed: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
}
