/**
 * Whether a v6 reviewer's citations hold (ADR-0180): each one checked against
 * what the request it answers was issued, which is the frozen scope, the bytes
 * frozen of it and the IDs of the Spec Index. The grammar of a citation is the
 * reviewer wire contract's; this module owns what makes one true.
 *
 * Two forms name what the engine holds no bytes of, and are admitted on their
 * form alone: `document` outside the scope, and `outside-scope`. A finding's
 * reference may take either, because a contract or a caller can live anywhere
 * in the repository. A verdict decides whether a Finding retires, so its
 * `outside-scope` citation may name only the file the prior Finding itself
 * names, which a Task's changed file list can have left behind. `unanchored`
 * is the one untyped form.
 *
 * Pure module: the caller hands it the bytes. A plain switch, not ts-pattern,
 * so the audited reviewer closure can hold it.
 */
import { escapedByteLength, escapedPrefix, oneLine } from "./json-escaped-bytes";
import { canonicalRecord, type NonEmpty } from "./orchestration-contract/identity";
import { scopeCovers } from "./path-coverage";
import type { CitationDefect, InvalidCitations, PriorFindingVerdictV6, ReviewCitation, ReviewerDraftV6 } from "./reviewer-contract";

/** One file of the frozen scope, as its packet froze it. */
export type CitableFile =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "text"; content: string }>
  | Readonly<{ kind: "binary"; bytes: Uint8Array }>;

/** The specification IDs a request was issued, or that it was issued no list of them. */
export type CitableRequirements = Readonly<{ kind: "issued"; ids: ReadonlySet<string> }> | Readonly<{ kind: "not-issued" }>;

/** What one request issued that a citation can be checked against. */
export type CitableSource = Readonly<{
  scope: readonly string[];
  /** Every file the scope holds, by path: a scoped directory is present as its files. */
  files: ReadonlyMap<string, CitableFile>;
  requirements: CitableRequirements;
}>;

/** The parts of a v6 payload that carry citations. */
type CitingPayload = Readonly<{
  findings: readonly ReviewerDraftV6[];
  prior_findings?: Readonly<Record<string, PriorFindingVerdictV6>>;
}>;

/** Whether a citation may name every file outside the scope, or only the one its prior Finding names. */
type OutsideScope = Readonly<{ kind: "any-file" }> | Readonly<{ kind: "finding-file"; file: string | null }>;

const NEWLINE = 0x0a;

/** Lines as an editor numbers them: a final newline ends the last line and starts none, and an empty file has line 1. */
function lineCount(file: Exclude<CitableFile, { kind: "absent" }>): number {
  const newlines = file.kind === "text" ? file.content.split("\n").length - 1 : file.bytes.filter((byte) => byte === NEWLINE).length;
  const closed = file.kind === "text" ? file.content.endsWith("\n") : file.bytes.at(-1) === NEWLINE;
  return closed ? newlines : newlines + 1;
}

type Scoped<F> = Readonly<{ ok: true; file: F }> | Readonly<{ ok: false; problem: string }>;
const problem = (text: string): Readonly<{ ok: false; problem: string }> => ({ ok: false, problem: text });

/** The frozen file at `path`, absent or not, or why the request issued none. */
function frozenFile(path: string, source: CitableSource): Scoped<CitableFile> {
  if (!scopeCovers(source.scope, path)) return problem(`${path} is outside the frozen review scope`);
  const file = source.files.get(path);
  return file === undefined ? problem(`the frozen snapshot holds no file ${path}`) : { ok: true, file };
}

/** The frozen file at `path` that exists. */
function existingFile(path: string, source: CitableSource): Scoped<Exclude<CitableFile, { kind: "absent" }>> {
  const frozen = frozenFile(path, source);
  if (!frozen.ok) return frozen;
  return frozen.file.kind === "absent"
    ? problem(`${path} does not exist in the frozen snapshot; cite it as "absent-file"`)
    : { ok: true, file: frozen.file };
}

const binaryText = (path: string): string => `${path} is a binary file, so its text cannot be compared; cite a line of it`;

function lineProblem(path: string, line: number, source: CitableSource): string | null {
  const existing = existingFile(path, source);
  if (!existing.ok) return existing.problem;
  const count = lineCount(existing.file);
  return line <= count ? null : `${path} has ${count} line(s) in the frozen snapshot, so it has no line ${line}`;
}

function absentFileProblem(path: string, source: CitableSource): string | null {
  const frozen = frozenFile(path, source);
  if (!frozen.ok) return frozen.problem;
  return frozen.file.kind === "absent" ? null : `${path} exists in the frozen snapshot`;
}

function removedCodeProblem(path: string, code: string, source: CitableSource): string | null {
  const frozen = frozenFile(path, source);
  if (!frozen.ok) return frozen.problem;
  if (frozen.file.kind === "absent") return null;
  if (frozen.file.kind === "binary") return binaryText(path);
  return frozen.file.content.includes(code) ? `${path} still contains that code` : null;
}

function outsideScopeProblem(path: string, source: CitableSource, outside: OutsideScope): string | null {
  if (scopeCovers(source.scope, path)) {
    return `${path} is in the frozen review scope; cite it by its line, or as absent when it does not exist`;
  }
  return outside.kind === "any-file" || outside.file === path
    ? null
    : `${path} is neither in the frozen review scope nor the file this prior Finding names (${outside.file ?? "it names none"})`;
}

/** The text of every ATX heading of a Markdown document, without its marks. */
const headings = (content: string): readonly string[] =>
  [...content.matchAll(/^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*\r?$/gmu)].map(([, heading]) => heading);

function documentProblem(path: string, section: string, source: CitableSource): string | null {
  // A rule document outside the scope: the engine holds no bytes of it, so only its form was checked.
  if (!scopeCovers(source.scope, path)) return null;
  const existing = existingFile(path, source);
  if (!existing.ok) return existing.problem;
  if (existing.file.kind === "binary") return binaryText(path);
  return headings(existing.file.content).includes(section.trim()) ? null : `${path} has no heading ${quoted(section)}`;
}

function citationProblem(citation: ReviewCitation, source: CitableSource, outside: OutsideScope): string | null {
  switch (citation.kind) {
    case "line": return lineProblem(citation.file, citation.line, source);
    case "absent-file": return absentFileProblem(citation.file, source);
    case "removed-code": return removedCodeProblem(citation.file, citation.text, source);
    case "outside-scope": return outsideScopeProblem(citation.file, source, outside);
    case "document": return documentProblem(citation.file, citation.section, source);
    case "requirement": return source.requirements.kind === "not-issued" || source.requirements.ids.has(citation.id)
      ? null : `${citation.id} is not an ID of the specification this review was issued`;
    case "unanchored": return null;
    default: {
      const unknown: never = citation;
      return unknown;
    }
  }
}

const pointerSegment = (key: string): string => key.replace(/~/g, "~0").replace(/\//g, "~1");

/** One citation of a payload with everything a check of it needs. */
type PlacedCitation = Omit<CitationDefect, "problem"> & Readonly<{ outside: OutsideScope }>;

function verdictCitations(findingId: string, verdict: PriorFindingVerdictV6, file: string | null): readonly PlacedCitation[] {
  const [field, citations] = verdict.verdict === "resolved_by_remediation"
    ? ["fixedAt", verdict.fixedAt] as const : ["counterEvidence", verdict.counterEvidence] as const;
  return citations.map((citation, index) => ({
    path: `/prior_findings/${pointerSegment(findingId)}/${field}/${index}`,
    subject: { kind: "prior-finding", findingId }, citation, outside: { kind: "finding-file", file },
  }));
}

function draftCitations({ basis }: ReviewerDraftV6, index: number): readonly PlacedCitation[] {
  if (basis === undefined) return [];
  const placed = { subject: { kind: "new-finding", index }, outside: { kind: "any-file" } } as const;
  return [
    { ...placed, path: `/findings/${index}/basis/evidence/reference`, citation: basis.evidence.reference },
    { ...placed, path: `/findings/${index}/basis/violatedContract/reference`, citation: basis.violatedContract.reference },
  ];
}

/**
 * `source` as one prior Finding's verdict cites it. A scoped directory is
 * frozen as the files it holds, so one deleted from it has no entry: the file
 * this Finding names is then known to be absent. Any other path without an
 * entry stays unknown, because nothing issued ever named it.
 */
function sourceFor(outside: OutsideScope, source: CitableSource): CitableSource {
  if (outside.kind === "any-file" || outside.file === null || source.files.has(outside.file)) return source;
  return { ...source, files: new Map(source.files).set(outside.file, { kind: "absent" }) };
}

/**
 * Every citation of `payload` that does not hold, its verdicts' first, each in
 * payload order. `priorFiles` is the file each issued prior Finding names.
 */
export function citationDefects(
  payload: CitingPayload, source: CitableSource, priorFiles: ReadonlyMap<string, string | null>,
): readonly CitationDefect[] {
  const placed = [
    ...Object.entries(payload.prior_findings ?? {}).flatMap(([id, verdict]) => verdictCitations(id, verdict, priorFiles.get(id) ?? null)),
    ...payload.findings.flatMap(draftCitations),
  ];
  return placed.flatMap(({ outside, ...at }) => {
    const wrong = citationProblem(at.citation, sourceFor(outside, source), outside);
    return wrong === null ? [] : [canonicalRecord({ ...at, problem: wrong })];
  });
}

const QUOTED_CHARACTERS = 120;

/** Reviewer text as one short quoted line. */
function quoted(text: string): string {
  const flat = [...oneLine(text)];
  return JSON.stringify(flat.length > QUOTED_CHARACTERS ? `${flat.slice(0, QUOTED_CHARACTERS).join("")}…` : flat.join(""));
}

/** A citation as a person writes it. */
export function citationText(citation: ReviewCitation): string {
  switch (citation.kind) {
    case "line": return `${citation.file}:${citation.line}`;
    case "absent-file": return `absent file ${citation.file}`;
    case "removed-code": return `removed code in ${citation.file}`;
    case "outside-scope": return `${citation.file}${citation.line === null ? "" : `:${citation.line}`} outside the scope`;
    case "document": return `${citation.file} section ${quoted(citation.section)}`;
    case "requirement": return `requirement ${citation.id}`;
    case "unanchored": return quoted(citation.source);
    default: {
      const unknown: never = citation;
      return unknown;
    }
  }
}

/** Where a defect stands, in the reviewer's own words: the finding, then the field. */
function placeText({ path, subject }: CitationDefect): string {
  if (subject.kind === "new-finding") return `findings[${subject.index}] ${path.split("/").slice(-2).join(".")}`;
  const [field, index] = path.split("/").slice(-2);
  return `prior Finding ${subject.findingId} ${field}[${index}]`;
}

/**
 * How many escaped bytes the listed defects may take. With the lead sentence
 * and a payload diagnostic around it the refusal stays under the diagnostic's
 * own budget (`REFUSAL_DIAGNOSTIC_BYTES`), so no bound ever cuts its guidance.
 */
const DEFECT_LIST_BYTES = 2_048;

/** One defect as one line: a cited path can hold any character a file name can. */
const defectLine = (defect: CitationDefect): string => oneLine(`${placeText(defect)} cites ${citationText(defect.citation)}: ${defect.problem}`);

/** The defects, in order, while they fit {@link DEFECT_LIST_BYTES}; the rest counted. The first is always listed, cut to fit. */
function defectList(defects: NonEmpty<CitationDefect>): string {
  const lines = defects.map(defectLine);
  const fits = lines.filter((_line, index) => escapedByteLength(lines.slice(0, index + 1).join("; ")) <= DEFECT_LIST_BYTES);
  const listed = fits.length === 0 ? [escapedPrefix(lines[0], DEFECT_LIST_BYTES)] : fits;
  const unlisted = lines.length - listed.length;
  return `${listed.join("; ")}${unlisted === 0 ? "" : ` (and ${unlisted} more)`}`;
}

/** The one constructor of {@link InvalidCitations}: the refusal that names every defect. */
export function invalidCitations(defects: NonEmpty<CitationDefect>): InvalidCitations {
  return canonicalRecord({
    kind: "reviewer-protocol-failed", code: "invalid-citation", path: defects[0].path,
    message: `${defects.length} citation(s) do not hold against what this review was issued. ` +
      `Correct each one; never invent a place. ${defectList(defects)}`,
    defects,
  });
}
