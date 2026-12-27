/**
 * Whether a v6 reviewer's citations hold (ADR-0182): each one checked against
 * what the request it answers was issued, which is the frozen scope, the bytes
 * frozen of it, the IDs of the Spec Index and the file each issued prior
 * Finding names. The grammar of a citation is the reviewer wire contract's;
 * this module owns what makes one true.
 *
 * Four forms name what the engine has nothing to compare with, and are
 * admitted on their form alone: `outside-scope`, `document` outside the scope,
 * `requirement` when the request was issued no list of IDs, and `unanchored`,
 * the one untyped form. A finding's reference may take them, because a
 * contract or a caller can live anywhere in the repository. A verdict decides
 * whether a Finding retires, so its `outside-scope` citation may name only the
 * file the prior Finding itself names, which a Task's changed file list can
 * have left behind.
 *
 * Absence is a fact the snapshot observed, never a missing entry. A scoped
 * directory is frozen as the files Git sees in it, so a path under it without
 * an entry can be deleted, ignored by Git or invented. Nothing verified may
 * name one, and a verdict on a Finding that names it says so as `outside-scope`.
 *
 * Pure module: the caller hands it the bytes. A plain switch, not ts-pattern,
 * so the audited reviewer closure can hold it.
 */
import type { FrozenSourceFile } from "./frozen-source-file";
import { escapedByteLength, escapedWithin, oneLine } from "./json-escaped-bytes";
import { canonicalRecord, type NonEmpty } from "./orchestration-contract/identity";
import { scopeCovers } from "./path-coverage";
import {
  CITATION_FORMS,
  type CitationDefect, type CitationPlace, type InvalidCitations, type InvalidCitationsFields,
  type PriorFindingVerdictV6, type ReviewCitation, type ReviewerDraftV6,
} from "./reviewer-contract";

type ContentOf<F> = F extends FrozenSourceFile ? Omit<F, "path" | "digest" | "byteLength"> : never;
/** What a packet froze of one file of the scope. */
export type CitableFile = ContentOf<FrozenSourceFile>;

/** The specification IDs a request was issued, or that it was issued no list of them. */
export type CitableRequirements = Readonly<{ kind: "issued"; ids: ReadonlySet<string> }> | Readonly<{ kind: "not-issued" }>;

/** What one request issued that a citation can be checked against. */
export type CitableSource = Readonly<{
  scope: readonly string[];
  /** Every file the snapshot observed, by path, present or absent. A scoped directory is here as the files Git sees in it. */
  files: ReadonlyMap<string, CitableFile>;
  requirements: CitableRequirements;
  /** The file each issued prior Finding names, null when it names none. Holds every issued ID; empty when none was issued. */
  priorFiles: ReadonlyMap<string, string | null>;
}>;

/** The parts of a v6 payload that carry citations. */
type CitingPayload = Readonly<{
  findings: readonly ReviewerDraftV6[];
  prior_findings?: Readonly<Record<string, PriorFindingVerdictV6>>;
}>;

/** Where a citation stands, and which files outside the scope it may name there: any from a new Finding, only the judged Finding's own from a verdict. */
type Citing =
  | Readonly<{ place: Extract<CitationPlace, { kind: "new-finding" }>; outside: Readonly<{ kind: "any-file" }> }>
  | Readonly<{ place: Extract<CitationPlace, { kind: "prior-finding" }>; outside: Readonly<{ kind: "finding-file"; file: string | null }> }>;

/** What one citation is checked against: what the request issued, and what the citing field admits. */
type Check = Citing & Readonly<{ source: CitableSource }>;

/** The advice to cite `kind` instead, or nothing when the citing field does not take that form. */
const instead = ({ place }: Check, kind: ReviewCitation["kind"]): string =>
  CITATION_FORMS[place.field].some((form) => form.kind === kind) ? `; cite it as "${kind}"` : "";

/** Lines as an editor numbers them: a final newline ends the last line and starts none, and an empty file has line 1. */
function lineCount(file: Exclude<CitableFile, { kind: "absent" }>): number {
  // One character per byte, so a binary file's newlines are counted as a text file's are.
  const content = file.kind === "text" ? file.content : Buffer.from(file.contentBase64, "base64").toString("latin1");
  const newlines = content.split("\n").length - 1;
  return content.endsWith("\n") ? newlines : newlines + 1;
}

type Scoped<F> = Readonly<{ ok: true; file: F }> | Readonly<{ ok: false; problem: string }>;
const problem = (text: string): Readonly<{ ok: false; problem: string }> => ({ ok: false, problem: text });

/** The frozen file at `path`, observed absent or not, or why the request issued none, with `outside-scope` advised where it would hold. */
function frozenFile(path: string, check: Check): Scoped<CitableFile> {
  const { scope, files } = check.source;
  const file = files.get(path);
  const isScoped = scopeCovers(scope, path);
  if (isScoped && file !== undefined) return { ok: true, file };
  const advice = outsideScopeProblem(path, check) === null ? instead(check, "outside-scope") : "";
  return problem((isScoped ? `the frozen snapshot holds no file ${path}` : `${path} is outside the frozen review scope`) + advice);
}

/** The frozen file at `path` that exists. */
function existingFile(path: string, check: Check): Scoped<Exclude<CitableFile, { kind: "absent" }>> {
  const frozen = frozenFile(path, check);
  if (!frozen.ok) return frozen;
  return frozen.file.kind === "absent"
    ? problem(`${path} does not exist in the frozen snapshot${instead(check, "absent-file")}`)
    : { ok: true, file: frozen.file };
}

const binaryText = (path: string, check: Check): string =>
  `${path} is a binary file, so its text cannot be compared${instead(check, "line")}`;

function lineProblem(path: string, line: number, check: Check): string | null {
  const existing = existingFile(path, check);
  if (!existing.ok) return existing.problem;
  const count = lineCount(existing.file);
  return line <= count ? null : `${path} has ${count} line(s) in the frozen snapshot, so it has no line ${line}`;
}

function absentFileProblem(path: string, check: Check): string | null {
  const frozen = frozenFile(path, check);
  if (!frozen.ok) return frozen.problem;
  return frozen.file.kind === "absent" ? null : `${path} exists in the frozen snapshot`;
}

/** `text` as a reader sees it: every line ending as one newline, and no byte order mark before the first line. */
const readableText = (text: string): string => text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");

/**
 * Compared without regard to line endings or a byte order mark, which a
 * reviewer's tools may have changed or hidden, and with a newline at both ends
 * of the file, so code copied with the newline around it is found on the first
 * and the last line too.
 */
function removedCodeProblem(path: string, code: string, check: Check): string | null {
  const frozen = frozenFile(path, check);
  if (!frozen.ok) return frozen.problem;
  if (frozen.file.kind === "absent") return null;
  if (frozen.file.kind === "binary") return binaryText(path, check);
  return `\n${readableText(frozen.file.content)}\n`.includes(readableText(code)) ? `${path} still contains that code` : null;
}

function outsideScopeProblem(path: string, check: Check): string | null {
  const { source, outside } = check;
  if (scopeCovers(source.scope, path)) {
    const file = source.files.get(path);
    if (file !== undefined) return `${path} is in the frozen review scope${instead(check, file.kind === "absent" ? "absent-file" : "line")}`;
    // The snapshot observed nothing of it: a verdict may still name the file its own Finding names.
    return outside.kind === "finding-file" && outside.file === path ? null : `${path} is in the frozen review scope`;
  }
  return outside.kind === "any-file" || outside.file === path
    ? null
    : `${path} is neither in the frozen review scope nor the file this prior Finding names (${outside.file ?? "it names none"})`;
}

const MARKDOWN_PATH = /\.(?:md|mdx|markdown)$/i;
/** A line that opens or closes a fenced code block, and what follows its marks. An opening backtick line holds no other backtick. */
const FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})(.*)$/;
const HEADING = /^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;

/** The text of every ATX heading of a Markdown document, without its marks. A line of a fenced code block is no heading. */
function headings(content: string): readonly string[] {
  const found: string[] = [];
  let fence: string | null = null;
  for (const line of readableText(content).split("\n")) {
    const [, marks, rest] = FENCE.exec(line) ?? [null, null, ""];
    if (fence === null) {
      const heading = HEADING.exec(line);
      if (heading !== null) found.push(heading[1]);
      fence = marks;
    } else if (marks?.startsWith(fence) && rest.trim() === "") {
      // Closed by the same mark, at least as many of it, and nothing after.
      fence = null;
    }
  }
  return found;
}

function documentProblem(path: string, section: string, check: Check): string | null {
  // A rule document outside the scope: the engine holds no bytes of it, so only its form was checked.
  if (!scopeCovers(check.source.scope, path)) return null;
  const existing = existingFile(path, check);
  if (!existing.ok) return existing.problem;
  if (!MARKDOWN_PATH.test(path)) return `${path} is not a Markdown file, so it has no headings to check${instead(check, "line")}`;
  if (existing.file.kind === "binary") return binaryText(path, check);
  return headings(existing.file.content).includes(section.trim()) ? null : `${path} has no heading ${quoted(section)}`;
}

function requirementProblem(id: string, { source: { requirements } }: Check): string | null {
  return requirements.kind === "not-issued" || requirements.ids.has(id)
    ? null : `${id} is not an ID of the specification this review was issued`;
}

function citationProblem(citation: ReviewCitation, check: Check): string | null {
  switch (citation.kind) {
    case "line": return lineProblem(citation.file, citation.line, check);
    case "absent-file": return absentFileProblem(citation.file, check);
    case "removed-code": return removedCodeProblem(citation.file, citation.text, check);
    case "outside-scope": return outsideScopeProblem(citation.file, check);
    case "document": return documentProblem(citation.file, citation.section, check);
    case "requirement": return requirementProblem(citation.id, check);
    case "unanchored": return null;
    default: {
      const unknown: never = citation;
      return unknown;
    }
  }
}

/** One citation of a payload with everything a check of it needs. */
type PlacedCitation = Citing & Readonly<{ citation: ReviewCitation }>;

function verdictCitations(findingId: string, verdict: PriorFindingVerdictV6, file: string | null): readonly PlacedCitation[] {
  const [field, citations] = verdict.verdict === "resolved_by_remediation"
    ? ["fixedAt", verdict.fixedAt] as const : ["counterEvidence", verdict.counterEvidence] as const;
  return citations.map((citation, index) => ({
    place: { kind: "prior-finding", findingId, field, index }, citation, outside: { kind: "finding-file", file },
  }));
}

function draftCitations({ basis }: ReviewerDraftV6, finding: number): readonly PlacedCitation[] {
  if (basis === undefined) return [];
  const outside = { kind: "any-file" } as const;
  return [
    { place: { kind: "new-finding", finding, field: "evidence.reference" }, citation: basis.evidence.reference, outside },
    { place: { kind: "new-finding", finding, field: "violatedContract.reference" }, citation: basis.violatedContract.reference, outside },
  ];
}

/**
 * Every citation of `payload` that does not hold, its verdicts' first, each in
 * payload order. The payload answers issued prior Findings only, which its
 * parse has proved.
 */
export function citationDefects(payload: CitingPayload, source: CitableSource): readonly CitationDefect[] {
  const placed: readonly PlacedCitation[] = [
    ...Object.entries(payload.prior_findings ?? {}).flatMap(([id, verdict]) => verdictCitations(id, verdict, source.priorFiles.get(id) ?? null)),
    ...payload.findings.flatMap(draftCitations),
  ];
  return placed.flatMap(({ citation, ...citing }) => {
    const wrong = citationProblem(citation, { source, ...citing });
    return wrong === null ? [] : [canonicalRecord({ place: citing.place, citation, problem: wrong })];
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

const pointerSegment = (key: string): string => key.replace(/~/g, "~0").replace(/\//g, "~1");

/** The JSON pointer of the citation at `place` in the payload that holds it. */
export const citationPointer = (place: CitationPlace): string => place.kind === "prior-finding"
  ? `/prior_findings/${pointerSegment(place.findingId)}/${place.field}/${place.index}`
  : `/findings/${place.finding}/basis/${place.field.replace(".", "/")}`;

/** `place` in the reviewer's own words: the finding, then the field. */
const placeText = (place: CitationPlace): string => place.kind === "prior-finding"
  ? `prior Finding ${place.findingId} ${place.field}[${place.index}]`
  : `findings[${place.finding}] ${place.field}`;

/**
 * How many escaped bytes the listed defects may take, with whatever is named
 * beside them. The lead sentence comes on top. What is left out is counted, so
 * this is the only bound that ever cuts the list: the whole message stays well
 * under the diagnostic's own (`REFUSAL_DIAGNOSTIC_BYTES`).
 */
export const DEFECT_LIST_BYTES = 2_048;
/** The most of {@link DEFECT_LIST_BYTES} a defect that is no citation's may take. */
const BESIDE_BYTES = DEFECT_LIST_BYTES / 2;

/** One defect as one line: a cited path can hold any character a file name can. */
const defectLine = ({ place, citation, problem: wrong }: CitationDefect): string =>
  oneLine(`${placeText(place)} cites ${citationText(citation)}: ${wrong}`);

/** The defects, in order, while they and the count of the others fit `budget`. The first is always listed, visibly cut when it alone is too long. */
function defectList([first, ...others]: NonEmpty<CitationDefect>, budget: number): string {
  const more = (unlisted: number): string => unlisted === 0 ? "" : ` (and ${unlisted} more)`;
  let list = escapedWithin(defectLine(first), budget - escapedByteLength(more(others.length)));
  for (const [index, defect] of others.entries()) {
    const longer = `${list}; ${defectLine(defect)}`;
    const unlisted = others.length - index - 1;
    if (escapedByteLength(longer) + escapedByteLength(more(unlisted)) > budget) return `${list}${more(unlisted + 1)}`;
    list = longer;
  }
  return list;
}

/**
 * The one constructor of {@link InvalidCitations}. `beside` is another defect
 * of the same payload, named first, because a retry is the last attempt and
 * has to correct both.
 */
export function invalidCitations(defects: NonEmpty<CitationDefect>, beside: string | null = null): InvalidCitations {
  const lead = beside === null ? "" : `${escapedWithin(oneLine(beside), BESIDE_BYTES)}; `;
  // Checked as fields first: the cast adds the brand and nothing else.
  const fields: InvalidCitationsFields = {
    kind: "reviewer-protocol-failed", code: "invalid-citation", path: citationPointer(defects[0].place),
    message: `${lead}${defects.length} citation(s) do not hold against what this review was issued. ` +
      `Correct each one; never invent a place. ${defectList(defects, DEFECT_LIST_BYTES - escapedByteLength(lead))}`,
    defects,
  };
  return canonicalRecord(fields) as InvalidCitations;
}
