/**
 * Parse executable-model declarations out of an architecture plan document.
 *
 * Executable-models policy: plans may declare three kinds of model, each
 * opt-in via a dedicated `##` section:
 *
 *   - `## Lifecycles`  — `### LC-N: {title}` blocks, each binding a lifecycle
 *                        to a machine file the implementation imports and runs
 *   - `## Pipeline`    — an `**AuthoredDag:**` sidecar authored by the
 *                        architecture phase (validated deeply by fugue, not loom)
 *   - `## Invariants`  — `### INV-N: {title}` blocks tiered `checkable`
 *                        (bound to a lint-rule file, enforced fail-closed) or
 *                        `advisory` (prose, never enforced), each declaring its
 *                        owner module, sibling entry points and matrix test —
 *                        or `**Owner module:** none` with a reason — and, when
 *                        owned, optionally a reasoned `**Mutation exemption:**`
 *   - `## Contracts`   — `### CT-N: {title}` blocks, each naming a
 *                        declarations-only types file (or `none` with a
 *                        reason), the dedicated acceptance test files and the
 *                        Requirements each decides, optionally the entry
 *                        point those tests drive, and the statement
 *                        consumers rely on; frozen once observed red
 *
 * `## File Structure` may bind new implementation files to the exports they
 * provide with `**Export bindings:**` lists (AD-3), read by
 * `parsePlanExportBindings` apart from `PlanModels`; the label anywhere else
 * is a `misplaced-label` stray.
 *
 * The parser is total and pure: malformed declarations are represented, never
 * thrown. Malformed *field lines* become null fields; malformed or misplaced
 * *headings and labels* (near-miss section names, `### LC-A1:` typos, model
 * markers outside their sections) are collected into `strays` so validation
 * can fail closed instead of treating a typo as an opt-out. Judgment lives in
 * the model-binding validation. Absent sections with no stray markers mean
 * the plan genuinely opted out — no models, no checks.
 *
 * Fenced code blocks (``` / ~~~) are blanked before parsing so plans that
 * quote the template don't produce phantom declarations.
 */

import { match } from "ts-pattern";

import type {
  BlockSection,
  InvariantOwnership,
  LabelHome,
  MutationPolicy,
  OwnershipProblem,
  PlanInvariant,
  PlanInvariantTier,
  PlanLifecycle,
  PlanModels,
  PlanPipeline,
  SiblingEntryPoint,
  Stray,
  BlockPrefix,
  ContractAcceptanceFile,
  ContractDeclaration,
  ContractProblem,
  ContractTypes,
  PlanContract,
} from "../types";
import { parseInvariantId } from "./invariant-id";
import { isRepoRelativePlanPath, normalizePlanPath } from "./plan-path-match";
import { COVERABLE_ANCHOR } from "./acceptance-contract";
import { RUNTIME_SEAM_SYMBOL, type RuntimeSeam } from "./acceptance-contract/model";
import { concatNonEmpty, nonEmpty, nonEmptyOf, type NonEmpty } from "./orchestration-contract";
import { failure, success, type DomainResult } from "./orchestration-contract/identity";
import { parseExportBindings } from "./skeleton/bindings";
import type { ExportBindingsDeclaration } from "./skeleton/types";

// The plan model data shapes live in types.ts (consumers that only need the
// shapes need not import the grammar). Only the shapes importers take through
// this module are re-exported; every other shape is imported from types.ts.
// The grammar itself lives in core/ — a domain grammar whose output carries
// invariants, like the Spec Index — so the orchestration shell that renders
// implementation briefs may parse the plan.
export type { PlanContract, PlanInvariant, PlanModels, Stray };

/** Human-readable description of a stray, for validation error messages. */
export function renderStray(s: Stray): string {
  return match(s)
    .with(
      { kind: "unterminated-fence" },
      () => "unterminated code fence — everything after it is invisible to the model parser; close the fence",
    )
    .with(
      { kind: "empty-section" },
      ({ section }) =>
        `'## ${section}' section is declared but contains no '### ' blocks — declare the model or remove the section`,
    )
    .with(
      { kind: "near-miss-heading" },
      ({ heading }) =>
        `near-miss section heading '${heading}' — model sections must be exactly '## Lifecycles', '## Pipeline', '## Invariants', or '## Contracts'`,
    )
    .with(
      { kind: "bad-block-grammar" },
      ({ heading, section, prefix }) =>
        `heading '### ${heading}' inside '## ${section}' does not match '### ${prefix}-<n>: <title>' (uppercase ${prefix}, numeric id, colon)`,
    )
    .with(
      { kind: "misplaced-heading" },
      ({ heading, home }) =>
        `heading '### ${heading}' found outside its '## ${home}' section — declarations there are not parsed`,
    )
    .with(
      { kind: "misplaced-label" },
      ({ label, home }) => `'**${label}:**' line found outside a '## ${home}' section — it binds nothing there`,
    )
    .exhaustive();
}


export function hasModels(models: PlanModels): boolean {
  return (
    models.lifecycles.length > 0 ||
    models.pipeline !== null ||
    models.invariants.length > 0 ||
    models.contracts.length > 0 ||
    models.strays.length > 0
  );
}

/**
 * Blank out fenced code blocks, preserving line structure. Tracks which
 * marker opened the fence (``` vs ~~~) so a mixed marker can't close it
 * early, and reports an unterminated fence — everything after one is
 * invisible to the parser, which must be a stray, never a silent opt-out.
 */
function stripFences(markdown: string): { text: string; unterminated: boolean } {
  let fenceMarker: "```" | "~~~" | null = null;
  const text = markdown
    .split("\n")
    .map((line) => {
      const open = /^\s*(```|~~~)/.exec(line);
      if (open) {
        const marker = open[1] as "```" | "~~~";
        if (fenceMarker === null) {
          fenceMarker = marker;
          return "";
        }
        if (fenceMarker === marker) {
          fenceMarker = null;
          return "";
        }
        // other marker inside an open fence — still fenced content
        return "";
      }
      return fenceMarker !== null ? "" : line;
    })
    .join("\n");
  return { text, unterminated: fenceMarker !== null };
}

interface Section {
  readonly body: string;
  /** Offset of the body within the stripped document */
  readonly start: number;
  readonly end: number;
}

/** Extract a `## {heading}` section (up to the next `## ` heading), or null */
function section(markdown: string, heading: string): Section | null {
  const re = new RegExp(`^##\\s+${heading}\\s*$`, "im");
  const m = re.exec(markdown);
  if (!m) return null;
  const start = m.index + m[0].length;
  const rest = markdown.slice(start);
  const next = /^##\s+/m.exec(rest);
  const end = next ? start + next.index : markdown.length;
  return { body: markdown.slice(start, end), start, end };
}

/** Split a section body into `### ` blocks whose heading matches `{prefix}-N: title` */
function idBlocks(body: string, prefix: string): { id: string; title: string; block: string; from: number; to: number }[] {
  const headingRe = new RegExp(`^###\\s+(${prefix}-\\d+):\\s*(.+)$`, "gm");
  const matches = [...body.matchAll(headingRe)];
  return matches.map((m, i) => {
    const start = m.index + m[0].length;
    const to = i + 1 < matches.length ? matches[i + 1].index : body.length;
    return { id: m[1], title: m[2].trim(), block: body.slice(start, to), from: m.index, to };
  });
}

/** A `**{label}:** value` line of one block: absent, or present with its
 *  value, backticks stripped — null when that value is empty. */
type FieldLine = Readonly<{ kind: "absent" }> | Readonly<{ kind: "present"; value: string | null }>;

/** The first `**{label}:**` line inside a block. The value never crosses the
 *  line break: an empty label must not capture the next line. */
function fieldLine(block: string, label: string): FieldLine {
  const re = new RegExp(`^\\*\\*${label}:\\*\\*[ \\t]*(.*)$`, "im");
  const m = re.exec(block);
  if (!m) return { kind: "absent" };
  const value = m[1].trim().replace(/^`(.*)`$/, "$1").trim();
  return { kind: "present", value: value.length > 0 ? value : null };
}

/** Value of a `**{label}:** value` line inside a block, backticks stripped;
 *  null if the line is absent or its value is empty. */
function fieldValue(block: string, label: string): string | null {
  const line = fieldLine(block, label);
  return line.kind === "absent" ? null : line.value;
}

/** Node names from the first column of a `| Node | Kind | … |` markdown table
 *  in a section body — header (`Node`) and separator (`---`) rows skipped,
 *  backticks stripped. Empty when the body has no table. Non-table lines (the
 *  `**AuthoredDag:**` field, prose) are ignored. */
function pipelineNodes(body: string): string[] {
  const nodes: string[] = [];
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    const first = cells[0] ?? "";
    if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue; // separator row
    if (first.toLowerCase() === "node") continue; // header row
    const name = first.replace(/^`(.*)`$/, "$1").trim();
    if (name.length > 0) nodes.push(name);
  }
  return nodes;
}

/**
 * The `**Tier:**` line as its three real states. The raw text is kept on the
 * unrecognized arm — the error message names what the plan actually wrote.
 */
function parseTier(raw: string | null): PlanInvariantTier {
  if (raw === null) return { status: "absent" };
  const lowered = raw.toLowerCase();
  if (lowered === "checkable" || lowered === "advisory") return { status: "ok", tier: lowered };
  return { status: "unrecognized", raw };
}

/** A list-valued label in one block: absent, a value on the label line, or
 *  the `- ` item lines after it — blank lines before the first item allowed —
 *  up to the first line that is not an item. */
type LabelledList =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "inline"; value: string }>
  | Readonly<{ kind: "items"; items: readonly string[] }>;

function labelledList(block: string, label: RegExp): LabelledList {
  const lines = block.split("\n").map((line) => line.replace(/\r$/, ""));
  const at = lines.findIndex((line) => label.test(line));
  if (at === -1) return { kind: "absent" };
  const inline = lines[at].replace(label, "").trim();
  if (inline !== "") return { kind: "inline", value: inline };
  const after = lines.slice(at + 1);
  const firstItem = after.findIndex((line) => line.trim() !== "");
  const rest = firstItem === -1 ? [] : after.slice(firstItem);
  const end = rest.findIndex((line) => !line.startsWith("- "));
  return { kind: "items", items: end === -1 ? rest : rest.slice(0, end) };
}

/** The `**Sibling entry points:**` declaration of one block, in its four real
 *  states. `none` is a declared empty list; a bare label with no items is not. */
type SiblingDeclaration =
  | Readonly<{ status: "absent" }>
  | Readonly<{ status: "empty" }>
  | Readonly<{ status: "malformed"; line: string }>
  | Readonly<{ status: "declared"; entries: readonly SiblingEntryPoint[] }>;

const SIBLING_LABEL = /^\*\*Sibling entry points:\*\*/i;
const SIBLING_ITEM = /^-\s+`?([^`\s]+)`?(?:\s+[—–-]\s+(.+?))?\s*$/;

/** `none` on the label line, or `- path — note` items. `none` belongs on the
 *  label line, never as an item. */
function siblingDeclaration(block: string): SiblingDeclaration {
  const list = labelledList(block, SIBLING_LABEL);
  if (list.kind === "absent") return { status: "absent" };
  if (list.kind === "inline") {
    return list.value.toLowerCase() === "none"
      ? { status: "declared", entries: [] }
      : { status: "malformed", line: list.value };
  }
  const entries: SiblingEntryPoint[] = [];
  for (const line of list.items) {
    const item = SIBLING_ITEM.exec(line);
    if (item === null || item[1].toLowerCase() === "none") return { status: "malformed", line };
    entries.push({ path: item[1], note: item[2]?.trim() ?? null });
  }
  return entries.length === 0 ? { status: "empty" } : { status: "declared", entries };
}

/**
 * Exemption reasons that state no reason, compared trimmed, case-insensitive
 * and without trailing punctuation: `**Mutation exemption:** none` mirrors
 * `**Owner module:** none` but would otherwise opt the owner out of mutation
 * verification with the "reason" `none`. The plan grammar and the State File
 * stamp parser both refuse through `isPlaceholderExemptionReason`.
 */
const PLACEHOLDER_EXEMPTION_REASONS: ReadonlySet<string> = new Set([
  "none", "n/a", "na", "tbd", "todo", "-", "—", "null", "nil", "no", "nothing",
]);

export const isPlaceholderExemptionReason = (reason: string): boolean =>
  PLACEHOLDER_EXEMPTION_REASONS.has(reason.trim().replace(/[.!?,;:]+$/, "").trim().toLowerCase());

/** An owned invariant's mutation policy, or the problem that refuses its exemption line. */
type MutationPolicyReading =
  | Readonly<{ kind: "policy"; policy: MutationPolicy }>
  | Readonly<{ kind: "refused"; problem: Extract<OwnershipProblem, { kind: "exemption-without-reason" | "exemption-placeholder-reason" }> }>;

/** No line verifies; a stated reason exempts; a blank or placeholder reason is refused, never an opt-out. */
function mutationPolicyOf(exemption: FieldLine): MutationPolicyReading {
  if (exemption.kind === "absent") return { kind: "policy", policy: { kind: "verify" } };
  if (exemption.value === null) return { kind: "refused", problem: { kind: "exemption-without-reason" } };
  return isPlaceholderExemptionReason(exemption.value)
    ? { kind: "refused", problem: { kind: "exemption-placeholder-reason", reason: exemption.value } }
    : { kind: "policy", policy: { kind: "exempt", reason: exemption.value } };
}

/**
 * The block's ownership declaration as its three real states. Every problem
 * decidable from the text is collected, so one validation run names all of
 * them — without an owner line, only a malformed sibling line is decidable,
 * since whether siblings and a matrix test are owed depends on the owner. An
 * owned or unowned value exists only when the declaration is complete and
 * consistent.
 *
 * `**Mutation exemption:**` is meaningful only on an owned invariant: there a
 * reason makes it `exempt`, a blank one is `exemption-without-reason` and a
 * placeholder one is `exemption-placeholder-reason`; on an unowned one any
 * exemption line is `exemption-on-unowned`. Without an owner line whether it
 * is owed cannot be decided, like siblings.
 */
function parseOwnership(block: string): InvariantOwnership {
  const owner = fieldValue(block, "Owner module");
  const reason = fieldValue(block, "Unowned reason");
  const matrixTest = fieldValue(block, "Matrix test");
  const exemption = fieldLine(block, "Mutation exemption");
  const siblings = siblingDeclaration(block);
  const malformedSibling: readonly OwnershipProblem[] =
    siblings.status === "malformed" ? [{ kind: "malformed-sibling", line: siblings.line }] : [];
  if (owner === null) return { kind: "malformed", problems: [{ kind: "missing-owner" }, ...malformedSibling] };

  if (owner.toLowerCase() === "none") {
    const ownerLabels = [
      ...(siblings.status === "absent" ? [] : ["Sibling entry points"]),
      ...(matrixTest === null ? [] : ["Matrix test"]),
    ];
    const labelProblems: readonly OwnershipProblem[] = [
      ...(ownerLabels.length > 0 ? [{ kind: "owner-fields-on-unowned", labels: ownerLabels } as const] : []),
      ...(exemption.kind === "absent" ? [] : [{ kind: "exemption-on-unowned" } as const]),
    ];
    if (reason === null) return { kind: "malformed", problems: [{ kind: "unowned-without-reason" }, ...labelProblems] };
    const [first, ...rest] = labelProblems;
    return first === undefined ? { kind: "unowned", reason } : { kind: "malformed", problems: [first, ...rest] };
  }

  const mutation = mutationPolicyOf(exemption);
  if (reason === null && siblings.status === "declared" && matrixTest !== null && mutation.kind === "policy") {
    return { kind: "owned", owner, siblings: siblings.entries, matrixTest, mutation: mutation.policy };
  }
  // Not owned, so at least one of these four is present.
  const [first, ...rest]: readonly OwnershipProblem[] = [
    ...(reason === null ? [] : [{ kind: "reason-on-owned" } as const]),
    ...match(siblings)
      .with({ status: "declared" }, () => [])
      .with({ status: "malformed" }, () => malformedSibling)
      .with({ status: "absent" }, { status: "empty" }, () => [{ kind: "missing-siblings" } as const])
      .exhaustive(),
    ...(matrixTest === null ? [{ kind: "missing-matrix-test" } as const] : []),
    ...(mutation.kind === "refused" ? [mutation.problem] : []),
  ];
  return { kind: "malformed", problems: [first, ...rest] };
}

/** One part of a contract declaration: its parsed value, or the non-empty
 *  problems that stopped it — never both, never neither. */
type ContractPart<T> =
  | Readonly<{ kind: "parsed"; value: T }>
  | Readonly<{ kind: "refused"; problems: NonEmpty<ContractProblem> }>;

const parsedPart = <T>(value: T): ContractPart<T> => ({ kind: "parsed", value });
const refusedPart = <T>(problem: ContractProblem, ...more: readonly ContractProblem[]): ContractPart<T> =>
  ({ kind: "refused", problems: nonEmptyOf(problem, ...more) });
const partProblems = (part: ContractPart<unknown>): readonly ContractProblem[] =>
  part.kind === "refused" ? part.problems : [];

/** The types surface: one of its two declared states, or the problem decidable from the text. */
function contractTypes(block: string): ContractPart<ContractTypes> {
  const file = fieldValue(block, "Types file");
  const reason = fieldValue(block, "No types reason");
  if (file === null) return refusedPart({ kind: "missing-types" });
  if (file.toLowerCase() === "none") {
    return reason === null ? refusedPart({ kind: "none-without-reason" }) : parsedPart({ kind: "none", reason });
  }
  return reason === null
    ? parsedPart({ kind: "file", path: normalizePlanPath(file) })
    : refusedPart({ kind: "reason-with-types-file" });
}

const ACCEPTANCE_LABEL = /^\*\*Acceptance tests:\*\*/i;
const RUNTIME_SEAMS_LABEL = /^\*\*Runtime seams:\*\*/i;
/** `- \`symbol\`` optionally followed by `(source)` or `— source`; the symbol's grammar is `RUNTIME_SEAM_SYMBOL`. */
const RUNTIME_SEAM_ITEM = /^-\s+`([^`\s]+)`(?:\s*\(([^)]+)\)|\s+[—–-]\s+(.+?))?\s*$/;

/**
 * The `- \`symbol\` (source)` items under `**Runtime seams:**` (ADR-0088): none
 * when the label is absent, and every malformed or repeated item as a problem.
 */
function contractRuntimeSeams(block: string): ContractPart<readonly RuntimeSeam[]> {
  const list = labelledList(block, RUNTIME_SEAMS_LABEL);
  if (list.kind === "absent") return parsedPart(Object.freeze([]));
  if (list.kind === "inline") return refusedPart({ kind: "malformed-runtime-seam", line: list.value });
  const seams: RuntimeSeam[] = [];
  const problems: ContractProblem[] = [];
  for (const line of list.items) {
    const item = RUNTIME_SEAM_ITEM.exec(line);
    if (item === null || !RUNTIME_SEAM_SYMBOL.test(item[1])) {
      problems.push({ kind: "malformed-runtime-seam", line });
      continue;
    }
    const symbol = item[1];
    if (seams.some((seam) => seam.symbol === symbol)) problems.push({ kind: "duplicate-runtime-seam", symbol });
    else seams.push(Object.freeze({ symbol, source: (item[2] ?? item[3] ?? "").trim() || null }));
  }
  const [problem, ...more] = problems;
  return problem === undefined ? parsedPart(Object.freeze(seams)) : refusedPart(problem, ...more);
}
const ACCEPTANCE_ITEM = /^-\s+`?([^`\s]+)`?\s+[—–-]\s+(.+?)\s*$/;

/** The `- path — FR-n, AS-n` items, every problem in them, and no file twice:
 *  every well-formed file (the cross-part checks read them even when a sibling
 *  line is malformed) and the part as the declaration takes it. */
function contractAcceptance(block: string): Readonly<{
  files: readonly ContractAcceptanceFile[];
  part: ContractPart<NonEmpty<ContractAcceptanceFile>>;
}> {
  const list = labelledList(block, ACCEPTANCE_LABEL);
  if (list.kind === "absent") return { files: [], part: refusedPart({ kind: "missing-acceptance" }) };
  if (list.kind === "inline") return { files: [], part: refusedPart({ kind: "malformed-acceptance", line: list.value }) };
  const files: ContractAcceptanceFile[] = [];
  const problems: ContractProblem[] = [];
  const seen = new Set<string>();
  for (const line of list.items) {
    const item = ACCEPTANCE_ITEM.exec(line);
    if (item === null) {
      problems.push({ kind: "malformed-acceptance", line });
      continue;
    }
    const path = normalizePlanPath(item[1]);
    const anchors = item[2].split(",").map((anchor) => anchor.trim()).filter((anchor) => anchor !== "");
    problems.push(...anchors.filter((anchor) => !COVERABLE_ANCHOR.test(anchor))
      .map((anchor): ContractProblem => ({ kind: "invalid-anchor", path, anchor })));
    problems.push(...[...new Set(anchors.filter((anchor, index) => anchors.indexOf(anchor) !== index))]
      .map((anchor): ContractProblem => ({ kind: "duplicate-anchor", path, anchor })));
    if (seen.has(path)) problems.push({ kind: "duplicate-acceptance", path });
    seen.add(path);
    const [first, ...rest] = anchors.filter((anchor) => COVERABLE_ANCHOR.test(anchor));
    if (first !== undefined) files.push({ path, anchors: [first, ...rest] });
  }
  const [problem, ...more] = problems;
  if (problem !== undefined) return { files, part: refusedPart(problem, ...more) };
  const listed = nonEmpty(files);
  return { files, part: listed === null ? refusedPart({ kind: "missing-acceptance" }) : parsedPart(listed) };
}

/**
 * Every problem of one contract declaration, in one order: types, acceptance,
 * the cross-part checks, runtime seams, statement; or null when there is none.
 * A refused part carries the proof that the list is non-empty.
 */
function contractProblems(
  types: ContractPart<unknown>,
  acceptance: ContractPart<unknown>,
  crossProblems: readonly ContractProblem[],
  runtimeSeams: ContractPart<unknown>,
  statement: ContractPart<unknown>,
): NonEmpty<ContractProblem> | null {
  const trailing = [...partProblems(runtimeSeams), ...partProblems(statement)];
  if (types.kind === "refused") return concatNonEmpty([], types.problems, [...partProblems(acceptance), ...crossProblems, ...trailing]);
  if (acceptance.kind === "refused") return concatNonEmpty([], acceptance.problems, [...crossProblems, ...trailing]);
  if (runtimeSeams.kind === "refused") return concatNonEmpty(crossProblems, runtimeSeams.problems, partProblems(statement));
  if (statement.kind === "refused") return concatNonEmpty(crossProblems, statement.problems);
  const [problem, ...more] = crossProblems;
  return problem === undefined ? null : nonEmptyOf(problem, ...more);
}

/**
 * One contract block as its two real states. Every problem decidable from the
 * text is collected, so one validation run names all of them; a declared value
 * exists only when the declaration is complete and consistent.
 */
function parseContract(block: string): ContractDeclaration {
  const types = contractTypes(block);
  const { files, part: acceptance } = contractAcceptance(block);
  const supportedDomain = fieldValue(block, "Supported domain");
  const rawEntryPoint = fieldValue(block, "Entry point");
  const entryPoint = rawEntryPoint === null ? null : normalizePlanPath(rawEntryPoint);
  const runtimeSeams = contractRuntimeSeams(block);
  const statementLine = fieldValue(block, "Statement");
  const statement: ContractPart<string> =
    statementLine === null ? refusedPart({ kind: "missing-statement" }) : parsedPart(statementLine);
  const domainProblems: readonly ContractProblem[] =
    supportedDomain !== null && files.length > 0 &&
    !files.some(({ path }) => path === normalizePlanPath(supportedDomain))
      ? [{ kind: "supported-domain-not-acceptance", path: supportedDomain }]
      : [];
  // Frozen paths are hashed through `join(root, path)`: only a path that stays
  // inside the repository may be frozen.
  const declaredPaths = [
    ...(types.kind === "parsed" && types.value.kind === "file" ? [types.value.path] : []),
    ...files.map(({ path }) => path),
  ];
  const unsafeProblems = [...declaredPaths, ...(entryPoint === null ? [] : [entryPoint])]
    .filter((path) => !isRepoRelativePlanPath(path))
    .map((path): ContractProblem => ({ kind: "unsafe-path", path }));
  // The entry point is production code the claimants build; a frozen path
  // cannot be it, because nothing may write a frozen path after the freeze.
  const entryProblems: readonly ContractProblem[] = entryPoint !== null && declaredPaths.includes(entryPoint)
    ? [{ kind: "entry-point-frozen", path: entryPoint }]
    : [];
  const malformed = contractProblems(types, acceptance, [...domainProblems, ...unsafeProblems, ...entryProblems], runtimeSeams, statement);
  if (malformed !== null) return malformedContract(malformed);
  if (types.kind === "refused" || acceptance.kind === "refused" || runtimeSeams.kind === "refused" || statement.kind === "refused") {
    throw new Error("unreachable: a refused contract part always yields problems");
  }
  return {
    kind: "declared",
    types: types.value,
    acceptance: acceptance.value,
    supportedDomain: supportedDomain === null ? null : normalizePlanPath(supportedDomain),
    entryPoint,
    runtimeSeams: runtimeSeams.value,
    statement: statement.value,
  };
}

const malformedContract = (problems: NonEmpty<ContractProblem>): ContractDeclaration => ({ kind: "malformed", problems });

const CANONICAL_SECTIONS = ["Lifecycles", "Pipeline", "Invariants", "Contracts"] as const;

function inRange(index: number, s: Section | null): boolean {
  return s !== null && index >= s.start && index < s.end;
}

/** Collect near-miss and misplaced model markers — see PlanModels.strays */
function collectStrays(
  text: string,
  lifecycles: Section | null,
  pipeline: Section | null,
  invariants: Section | null,
  contracts: Section | null,
  fileStructure: Section | null,
): Stray[] {
  const strays: Stray[] = [];

  // Near-miss `##` section headings: start with a model-section word but
  // don't match the canonical heading exactly.
  for (const m of text.matchAll(/^##\s+((?:lifecycles?|pipelines?|invariants?|contracts?)\b[^\n]*)$/gim)) {
    const line = m[0].trim();
    const exact = CANONICAL_SECTIONS.some((name) =>
      new RegExp(`^##\\s+${name}\\s*$`, "i").test(line)
    );
    if (!exact) {
      strays.push({ kind: "near-miss-heading", heading: line });
    }
  }

  // `###` headings inside a model section must match the block grammar.
  const blockGrammar: Array<{ s: Section | null; prefix: BlockPrefix; section: BlockSection }> = [
    { s: lifecycles, prefix: "LC", section: "Lifecycles" },
    { s: invariants, prefix: "INV", section: "Invariants" },
    { s: contracts, prefix: "CT", section: "Contracts" },
  ];
  for (const { s, prefix, section: sectionName } of blockGrammar) {
    if (s === null) continue;
    for (const m of s.body.matchAll(/^###\s+([^\n]+)$/gm)) {
      const heading = m[1].trim();
      if (!new RegExp(`^${prefix}-\\d+:\\s*.+$`).test(heading)) {
        strays.push({ kind: "bad-block-grammar", heading, section: sectionName, prefix });
      }
    }
  }

  // LC/INV/CT-shaped headings outside their sections.
  // Scanned per grammar entry, so the entry IS the heading's home: no prefix
  // can be matched that the grammar does not declare. The prefixes are
  // disjoint, so sorting by position restores document order.
  const misplaced = blockGrammar.flatMap(({ s, prefix, section: home }) =>
    [...text.matchAll(new RegExp(`^###\\s+(${prefix}[-\\s][^\\n]*)$`, "gim"))]
      .map((m) => ({ index: m.index ?? 0, heading: m[1].trim(), home }))
      .filter(({ index }) => !inRange(index, s)));
  for (const { heading, home } of misplaced.sort((left, right) => left.index - right.index)) {
    strays.push({ kind: "misplaced-heading", heading, home });
  }

  // Model field labels outside their sections.
  const labelHomes: Array<{ label: string; s: Section | null; home: LabelHome }> = [
    { label: "Machine file", s: lifecycles, home: "Lifecycles" },
    { label: "AuthoredDag", s: pipeline, home: "Pipeline" },
    { label: "Rule file", s: invariants, home: "Invariants" },
    { label: "Tier", s: invariants, home: "Invariants" },
    { label: "Owner module", s: invariants, home: "Invariants" },
    { label: "Unowned reason", s: invariants, home: "Invariants" },
    { label: "Sibling entry points", s: invariants, home: "Invariants" },
    { label: "Matrix test", s: invariants, home: "Invariants" },
    { label: "Mutation exemption", s: invariants, home: "Invariants" },
    { label: "Types file", s: contracts, home: "Contracts" },
    { label: "No types reason", s: contracts, home: "Contracts" },
    { label: "Acceptance tests", s: contracts, home: "Contracts" },
    { label: "Supported domain", s: contracts, home: "Contracts" },
    { label: "Entry point", s: contracts, home: "Contracts" },
    { label: "Runtime seams", s: contracts, home: "Contracts" },
    { label: "Export bindings", s: fileStructure, home: "File Structure" },
  ];
  for (const { label, s, home } of labelHomes) {
    for (const m of text.matchAll(new RegExp(`^\\*\\*${label}:\\*\\*[^\\n]*$`, "gim"))) {
      const idx = m.index ?? 0;
      if (!inRange(idx, s)) {
        strays.push({ kind: "misplaced-label", label, home });
      }
    }
  }

  return strays;
}

/** A section that opted in must contain at least one block heading */
function emptySectionStray(s: Section | null, section: BlockSection): Stray[] {
  if (s === null || /^###\s+/m.test(s.body)) return [];
  return [{ kind: "empty-section", section }];
}

/**
 * The `## Invariants` blocks. The heading grammar admits exactly `INV-N`, the
 * Invariant id's own rule, so every id parses; this is the plan's one minting
 * point for an `InvariantId`.
 */
function invariantBlocks(body: string): PlanInvariant[] {
  return idBlocks(body, "INV").flatMap(({ id, title, block }) => {
    const invariant = parseInvariantId(id);
    return invariant.ok
      ? [{
          id: invariant.value,
          title,
          tier: parseTier(fieldValue(block, "Tier")),
          ruleFile: fieldValue(block, "Rule file"),
          statement: fieldValue(block, "Statement"),
          ownership: parseOwnership(block),
        }]
      : [];
  });
}

export function parsePlanModels(markdown: string): PlanModels {
  const { text, unterminated } = stripFences(markdown);

  const lifecyclesSection = section(text, "Lifecycles");
  const lifecycles: PlanLifecycle[] = lifecyclesSection === null
    ? []
    : idBlocks(lifecyclesSection.body, "LC").map(({ id, title, block }) => ({
        id,
        title,
        machineFile: fieldValue(block, "Machine file"),
      }));

  const pipelineSection = section(text, "Pipeline");
  const pipeline: PlanPipeline | null = pipelineSection === null
    ? null
    : {
        dagFile: fieldValue(pipelineSection.body, "AuthoredDag"),
        declaredNodes: pipelineNodes(pipelineSection.body),
      };

  const invariantsSection = section(text, "Invariants");
  const invariants: PlanInvariant[] = invariantsSection === null ? [] : invariantBlocks(invariantsSection.body);

  const contractsSection = section(text, "Contracts");
  const contracts: PlanContract[] = contractsSection === null
    ? []
    : idBlocks(contractsSection.body, "CT").map(({ id, title, block }) => ({
        id,
        title,
        declaration: parseContract(block),
      }));

  const strays: Stray[] = [
    ...(unterminated ? [{ kind: "unterminated-fence" } as const] : []),
    ...emptySectionStray(lifecyclesSection, "Lifecycles"),
    ...emptySectionStray(invariantsSection, "Invariants"),
    ...emptySectionStray(contractsSection, "Contracts"),
    ...collectStrays(text, lifecyclesSection, pipelineSection, invariantsSection, contractsSection, section(text, "File Structure")),
  ];

  return { lifecycles, pipeline, invariants, contracts, strays };
}

/** Whether `stray` may stand for a lifecycle that no block shows. */
const mayHideLifecycle = (stray: Stray): boolean =>
  match(stray)
    .with({ kind: "unterminated-fence" }, () => true)
    .with({ kind: "near-miss-heading" }, ({ heading }) => /^##\s+lifecycles?\b/i.test(heading))
    .with({ kind: "empty-section" }, { kind: "bad-block-grammar" }, ({ section: declared }) => declared === "Lifecycles")
    .with({ kind: "misplaced-heading" }, { kind: "misplaced-label" }, ({ home }) => home === "Lifecycles")
    .exhaustive();

/** One `### LC-N: <Title>` block as the plan's author wrote it, heading and fenced charts included. */
export type PlanLifecycleBlock = Readonly<{ id: string; title: string; text: string }>;

/**
 * The plan's lifecycle blocks for a reader, in plan order: the blocks
 * `parsePlanModels` finds, with their text taken from the plan itself, since
 * a state chart may stand in a fence. A plan with a stray that may hide a
 * lifecycle is refused, naming it: "no lifecycle" would be a guess.
 */
export function parsePlanLifecycleBlocks(markdown: string): DomainResult<readonly PlanLifecycleBlock[], string> {
  const hiding = parsePlanModels(markdown).strays.filter(mayHideLifecycle);
  if (hiding.length > 0) return failure(hiding.map(renderStray).join("; "));
  const { text } = stripFences(markdown);
  const lifecycles = section(text, "Lifecycles");
  if (lifecycles === null) return success([]);
  // Stripping keeps every line in its place, so a line number holds in both texts.
  const lines = markdown.split("\n");
  const lineAt = (offset: number): number => text.slice(0, lifecycles.start + offset).split("\n").length - 1;
  return success(idBlocks(lifecycles.body, "LC").map(({ id, title, from, to }) => {
    const end = lifecycles.start + to === text.length ? lines.length : lineAt(to);
    return { id, title, text: lines.slice(lineAt(from), end).join("\n").trimEnd() };
  }));
}

/** One `### AD-N: <Title>` block of the plan's `## Architectural Decisions`. */
export type PlanDecision = Readonly<{ id: string; title: string }>;

/**
 * The plan's Architectural Decisions, in plan order: every `### AD-N:` block
 * of `## Architectural Decisions`, after the same fence stripping
 * `parsePlanModels` applies. Each one owes its ADR Task (decompose rule 6).
 * A repeated id is read once. Pure and total.
 */
export function parsePlanDecisions(markdown: string): readonly PlanDecision[] {
  const decisions = section(stripFences(markdown).text, "Architectural Decisions");
  if (decisions === null) return Object.freeze([]);
  const seen = new Set<string>();
  return Object.freeze(idBlocks(decisions.body, "AD").flatMap(({ id, title }) => {
    if (seen.has(id)) return [];
    seen.add(id);
    return [Object.freeze({ id, title })];
  }));
}

/**
 * The plan's `**Export bindings:**` (AD-3), read from `## File Structure`
 * after the same fence stripping `parsePlanModels` applies, so a label quoted
 * in a fence binds nothing. Kept off `PlanModels` so a plan without bindings
 * parses to its pre-feature models; a label outside the section is a
 * `misplaced-label` stray of `parsePlanModels`. Pure and total.
 */
export function parsePlanExportBindings(markdown: string): ExportBindingsDeclaration {
  return parseExportBindings(section(stripFences(markdown).text, "File Structure")?.body ?? "");
}
