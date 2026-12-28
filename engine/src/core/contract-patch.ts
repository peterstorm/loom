/**
 * The patch of a Contract Revision (`revise-contract --apply`, ADR-0215): a
 * unified diff parsed into edits of one contract's frozen paths, and the exact
 * bytes those edits make of them.
 *
 * A parsed patch can only change the text of files the contract freezes. A
 * path outside them, a created, deleted, renamed or copied file, a mode change
 * and a binary change are refused while parsing, so no later step checks for
 * them.
 *
 * Nothing is guessed: a hunk fits at the line it names or the patch is refused.
 * `diff` cuts a hunk's context short only where the file ends, so a side with
 * less context than the other, or with none, must lie at that end of the file.
 *
 * Every file is measured against its frozen digest. A file that holds the
 * frozen bytes is to be written, unless it already reads as the patch leaves
 * it: then the patch was applied before, or its place is not certain, and it is
 * refused. So no patch fits its own result. A file the patch turns back into
 * the frozen bytes was written by an earlier run that stopped before it
 * recorded the revision, and is left as it is. Any other bytes are refused, as
 * is a frozen path the patch does not name and that no longer holds its frozen
 * bytes. So a revision with a patch records that patch and nothing else, and
 * the same command finishes what an interrupted one began.
 *
 * Pure: the shell reads the patch and the files, and writes the result.
 */

import type { FrozenPathDigest, FrozenPathObservations } from "./acceptance-contract";
import { sha256Hex } from "./digest";
import { nonEmpty, type DomainResult, type NonEmpty } from "./orchestration-contract";
import { normalizePlanPath } from "./plan-path-match";

export type ContractPatchRefusalKind =
  | "patch-malformed"
  | "patch-outside-contract"
  | "patch-does-not-fit"
  | "patch-already-in-place"
  | "frozen-bytes-differ";
export type ContractPatchRefusal = Readonly<{ kind: ContractPatchRefusalKind; message: string }>;

type Patched<T> = DomainResult<T, ContractPatchRefusal>;

/** One side of a hunk: the lines before it, and its own lines, each with its newline when it has one. */
type HunkSide = Readonly<{ preceding: number; lines: readonly string[] }>;
/** `atStart` and `atEnd`: its context says the change lies at that end of the file. */
type Hunk = Readonly<{ base: HunkSide; head: HunkSide; atStart: boolean; atEnd: boolean }>;

/** The edits of one frozen path, spelled as the contract spells it. */
type FilePatch = Readonly<{ path: string; hunks: NonEmpty<Hunk> }>;

/** A patch that changes frozen paths of one contract, each at most once. */
export type ContractPatch = NonEmpty<FilePatch>;

/** One file of a patch: its frozen bytes, its patched bytes, and which of the two it holds now. */
export type PatchedFile = Readonly<{ path: string; frozen: string; patched: string; holds: "frozen" | "patched" }>;

const ok = <T>(value: T): Readonly<{ ok: true; value: T }> => Object.freeze({ ok: true, value });
const refuse = (kind: ContractPatchRefusalKind, message: string): Readonly<{ ok: false; error: ContractPatchRefusal }> =>
  Object.freeze({ ok: false, error: Object.freeze({ kind, message }) });

/** The lines of a text, each with its newline; only the last can lack one. */
const linesOf = (text: string): readonly string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

// ── Parsing ─────────────────────────────────────────────────────────────────

/** What one step read, and the index of the line after it. */
type Step<T> = Patched<Readonly<{ value: T; next: number }>>;

const malformed = (index: number, problem: string) => refuse("patch-malformed", `the patch is malformed at line ${index + 1}: ${problem}`);

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/;
/** The lines Git and `diff -r` put before a file's own header; they carry nothing the header does not. */
const PREAMBLE = /^(?:diff .*|index [0-9a-f]+\.\.[0-9a-f]+(?: [0-7]+)?)$/;
const MORE_THAN_TEXT = /^(?:rename |copy |similarity |dissimilarity |new file |deleted file |old mode |new mode |Binary files |GIT binary patch)/;
const NO_NEWLINE = "\\ ";

/** The sides a hunk line belongs to, by its first character. */
const SIDES: ReadonlyMap<string, Readonly<{ base: boolean; head: boolean }>> = new Map([
  [" ", { base: true, head: true }],
  ["-", { base: true, head: false }],
  ["+", { base: false, head: true }],
]);

/** A side's lines before the hunk: an empty side names the line it follows, any other its own first line. */
const precedingOf = (start: number, count: number): number => (count === 0 ? start : start - 1);

/** Whether the context around a hunk's changes was cut short by an end of the file, given each line's first character. */
function anchorsOf(markers: string): Pick<Hunk, "atStart" | "atEnd"> {
  const leading = markers.length - markers.trimStart().length;
  const trailing = markers.length - markers.trimEnd().length;
  return { atStart: leading === 0 || leading < trailing, atEnd: trailing === 0 || trailing < leading };
}

function parseHunk(lines: readonly string[], at: number): Step<Hunk> {
  const header = HUNK_HEADER.exec(lines[at] ?? "");
  if (header === null) return malformed(at, "expected a hunk header '@@ -<line>,<count> +<line>,<count> @@'");
  const [baseStart, baseCount, headStart, headCount] = [header[1], header[2] ?? "1", header[3], header[4] ?? "1"].map(Number);
  const base: string[] = [];
  const head: string[] = [];
  let markers = "";
  let next = at + 1;
  while (base.length < baseCount || head.length < headCount) {
    const line = lines[next] ?? "";
    const sides = SIDES.get(line.charAt(0));
    if (sides === undefined) return malformed(next, "the hunk is shorter than its header says, or a line of it starts with neither ' ', '-' nor '+'");
    const lacksNewline = lines[next + 1]?.startsWith(NO_NEWLINE) ?? false;
    const text = `${line.slice(1)}${lacksNewline ? "" : "\n"}`;
    if (sides.base) base.push(text);
    if (sides.head) head.push(text);
    markers += line.charAt(0);
    next += lacksNewline ? 2 : 1;
  }
  if (base.length !== baseCount || head.length !== headCount) return malformed(at, "the hunk's lines do not add up to the counts in its header");
  const hunk: Hunk = {
    base: { preceding: precedingOf(baseStart, baseCount), lines: base },
    head: { preceding: precedingOf(headStart, headCount), lines: head },
    ...anchorsOf(markers),
  };
  return ok({ value: hunk, next });
}

/** The path a file header names, without the prefix of its side; what `diff` prints after a tab is a date. */
function headerPath(lines: readonly string[], at: number, marker: "--- " | "+++ ", side: "a/" | "b/"): Patched<string> {
  const line = lines[at] ?? "";
  const named = line.slice(marker.length).split("\t")[0] ?? "";
  if (line.startsWith(marker) && named === "/dev/null") {
    return refuse("patch-outside-contract", `line ${at + 1} creates or deletes a file; a revision only changes the text of frozen files`);
  }
  return line.startsWith(marker + side)
    ? ok(named.slice(side.length))
    : malformed(at, `expected '${marker}${side}<path from the repository root>', unquoted`);
}

/** The path both headers name, as the contract spells it. */
function patchedPath(lines: readonly string[], at: number, frozen: readonly string[]): Patched<string> {
  const from = headerPath(lines, at, "--- ", "a/");
  if (!from.ok) return from;
  const to = headerPath(lines, at + 1, "+++ ", "b/");
  if (!to.ok) return to;
  if (from.value !== to.value) return refuse("patch-outside-contract", `the patch renames '${from.value}' to '${to.value}'; a revision only changes the text of frozen files`);
  const path = frozen.find((candidate) => normalizePlanPath(candidate) === to.value);
  return path === undefined
    ? refuse("patch-outside-contract", `the patch changes '${to.value}', which the contract does not freeze (it freezes ${frozen.map((each) => `'${each}'`).join(", ")})`)
    : ok(path);
}

function parseFile(lines: readonly string[], start: number, frozen: readonly string[]): Step<FilePatch> {
  let at = start;
  while (PREAMBLE.test(lines[at] ?? "")) at += 1;
  if (MORE_THAN_TEXT.test(lines[at] ?? "")) {
    return refuse("patch-outside-contract", `line ${at + 1} ('${lines[at]}') changes more than the text of a file; a revision only changes the text of frozen files`);
  }
  const path = patchedPath(lines, at, frozen);
  if (!path.ok) return path;
  const first = parseHunk(lines, at + 2);
  if (!first.ok) return first;
  const rest: Hunk[] = [];
  let next = first.value.next;
  while (lines[next]?.startsWith("@@")) {
    const hunk = parseHunk(lines, next);
    if (!hunk.ok) return hunk;
    rest.push(hunk.value.value);
    next = hunk.value.next;
  }
  return ok({ value: { path: path.value, hunks: [first.value.value, ...rest] }, next });
}

/** Parse a unified diff that changes only the text of `frozen` paths, each once. */
export function parseContractPatch(text: string, frozen: readonly string[]): Patched<ContractPatch> {
  const lines = linesOf(text).map((line) => line.replace(/\n$/, ""));
  const files: FilePatch[] = [];
  for (let next = 0; next < lines.length;) {
    const file = parseFile(lines, next, frozen);
    if (!file.ok) return file;
    const { value } = file.value;
    if (files.some(({ path }) => path === value.path)) return malformed(next, `'${value.path}' is changed twice`);
    files.push(value);
    next = file.value.next;
  }
  const patch = nonEmpty(files);
  return patch === null ? refuse("patch-malformed", "the patch is empty") : ok(patch);
}

// ── Applying ────────────────────────────────────────────────────────────────

const OTHER_SIDE = { base: "head", head: "base" } as const;

/** `text` with the `from` side of every hunk replaced by its other side, or the number of the hunk that does not fit. */
function replaceSides(text: string, hunks: readonly Hunk[], from: "base" | "head"): DomainResult<string, number> {
  const lines = linesOf(text);
  const out: string[] = [];
  let cursor = 0;
  for (const [index, hunk] of hunks.entries()) {
    const expected = hunk[from];
    const replacement = hunk[OTHER_SIDE[from]];
    const end = expected.preceding + expected.lines.length;
    const fits = expected.preceding >= cursor && end <= lines.length &&
      (!hunk.atStart || expected.preceding === 0) && (!hunk.atEnd || end === lines.length) &&
      expected.lines.every((line, offset) => lines[expected.preceding + offset] === line) &&
      out.length + expected.preceding - cursor === replacement.preceding;
    if (!fits) return { ok: false, error: index + 1 };
    out.push(...lines.slice(cursor, expected.preceding), ...replacement.lines);
    cursor = end;
  }
  out.push(...lines.slice(cursor));
  // A line without its newline can only end a file.
  return out.slice(0, -1).every((line) => line.endsWith("\n")) ? { ok: true, value: out.join("") } : { ok: false, error: hunks.length };
}

/** What `file` makes of the bytes on disk, judged by the digest they were frozen under. */
function patchFile({ path, hunks }: FilePatch, frozenSha256: string, text: string): Patched<PatchedFile> {
  const restored = replaceSides(text, hunks, "head");
  if (sha256Hex(text) === frozenSha256) {
    if (restored.ok) {
      return refuse("patch-already-in-place", `'${path}' already reads as this patch leaves it, at the lines the patch names; ` +
        "if the patch was not applied before, the text there repeats, so make it again with more context lines");
    }
    const patched = replaceSides(text, hunks, "base");
    return patched.ok
      ? ok({ path, frozen: text, patched: patched.value, holds: "frozen" })
      : refuse("patch-does-not-fit", `hunk ${patched.error} of '${path}' does not fit the frozen bytes at the line it names; ` +
        "make the patch from the files as they are, with context lines");
  }
  return restored.ok && sha256Hex(restored.value) === frozenSha256
    ? ok({ path, frozen: restored.value, patched: text, holds: "patched" })
    : refuse("frozen-bytes-differ", `'${path}' holds neither its frozen bytes nor what this patch makes of them (or is not UTF-8 text); restore the frozen bytes first`);
}

/**
 * The files `patch` changes, measured against the freeze: `paths` with their
 * frozen digests, `observations` of what they hold now. An edit of a path that
 * is not among `paths` is refused, never dropped.
 */
export function planContractPatch(
  patch: ContractPatch,
  paths: readonly FrozenPathDigest[],
  observations: FrozenPathObservations,
): Patched<readonly PatchedFile[]> {
  const stray = patch.find((edits) => !paths.some(({ path }) => path === edits.path));
  if (stray !== undefined) return refuse("patch-outside-contract", `the patch changes '${stray.path}', which is not among the frozen paths it is applied to`);
  const planned: PatchedFile[] = [];
  for (const { path, sha256 } of paths) {
    const seen = observations.get(path);
    if (seen?.kind !== "digest") {
      return refuse("frozen-bytes-differ", `frozen path '${path}' cannot be read (${seen?.kind === "unreadable" ? seen.reason : "not observed"})`);
    }
    const edits = patch.find((candidate) => candidate.path === path);
    if (edits === undefined) {
      if (seen.sha256 === sha256) continue;
      return refuse("frozen-bytes-differ", `'${path}' no longer holds its frozen bytes, and the patch does not change it; restore the frozen bytes first`);
    }
    const file = patchFile(edits, sha256, seen.text);
    if (!file.ok) return file;
    planned.push(file.value);
  }
  return ok(planned);
}

/** What each patched file is to hold, by path. */
export const patchedTexts = (files: readonly PatchedFile[]): ReadonlyMap<string, string> =>
  new Map(files.map(({ path, patched }) => [path, patched]));
