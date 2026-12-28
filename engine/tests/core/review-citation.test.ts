/** The engine's check of a v6 reviewer's typed citations against what the request was issued (ADR-0182). */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { escapedByteLength } from "../../src/core/json-escaped-bytes";
import {
  citationDefects, citationPointer, DEFECT_LIST_BYTES, invalidCitations, type CitableFile, type CitableSource,
} from "../../src/core/review-citation";
import {
  CITATION_FORMS, priorFindingVerdictV6Schema, reviewerPayloadV6Schema, type CitingField,
  type CitationDefect, type ContractCitation, type EvidenceCitation, type ReviewCitation, type ReviewerDraftV6, type PriorFindingVerdictV6,
} from "../../src/core/reviewer-contract";
import { CITING_FIELDS } from "../../src/core/reviewer-protocol";
import { assertNever } from "../fixtures/assert-never";

const text = (content: string): CitableFile => ({ kind: "text", content });
const binary = (...bytes: readonly number[]): CitableFile => ({ kind: "binary", contentBase64: Buffer.from(bytes).toString("base64") });
const RULES = [
  "# Rules", "", "## Parse, don't validate ##", "", "Body.", "",
  "```sh", "# install", "~~~", "# still in the first fence", "```", "",
  "   ~~~~ text", "# tilde", "```", "~~~", "~~~~x", "# not closed yet", "  ~~~~~  ", "",
  "``` not a fence: `inline`", "## After the fences", "",
  "    # indented code", "```", "# never closed", "",
].join("\n");
const source = (over: Partial<CitableSource> = {}): CitableSource => ({
  scope: ["docs/OLD.Markdown", "docs/bin.md", "docs/bom.md", "docs/crlf.md", "docs/page.mdx", "docs/rules.md", "gone.ts", "install.sh", "logo.png", "src"],
  files: new Map<string, CitableFile>([
    ["docs/OLD.Markdown", text("# Old\n")],
    ["docs/page.mdx", text("# Page\n")],
    ["docs/bin.md", binary(0xff, 0x0a)],
    ["docs/bom.md", text("\uFEFF# Rules\n\n\uFEFF# Not a heading\n")],
    ["docs/crlf.md", text("# Rules\r\n\r\n## Immutability\r\n```sh\r\n# install\r\n```\r\n## Last")],
    ["docs/rules.md", text(RULES)],
    ["gone.ts", { kind: "absent" }],
    ["install.sh", text("# install\nrun\n")],
    ["logo.png", binary(0xff, 0x0a, 0x00)],
    ["src/a.ts", text("one\ntwo\nthree\n")],
    ["src/crlf.ts", text("one\r\ntwo\r\nthree")],
    ["src/empty.ts", text("")],
    ["src/open.ts", text("one\ntwo")],
  ]),
  requirements: { kind: "issued", ids: new Set(["FR-001", "AS-002"]) },
  priorFiles: new Map(),
  ...over,
});

const consequence = { affected: "Users.", preconditions: "Any.", impact: "Harm.", evidenceLimits: "Static." };
type CriticalDraft = Extract<ReviewerDraftV6, { severity: "critical" }>;
const critical = (reference: EvidenceCitation, contract: ContractCitation = { kind: "unanchored", source: "Task" }): CriticalDraft => ({
  severity: "critical", file: "src/a.ts", line: 1, claim: "It breaks.",
  basis: {
    evidence: { kind: "execution-trace", preconditions: ["p"], steps: ["s"], observed: "o", expected: "e", reference },
    violatedContract: { reference: contract, statement: "It must not." },
    consequence, truthConfidence: 90, severityRationale: "Blocks.",
  },
});
const resolved = (...fixedAt: Extract<PriorFindingVerdictV6, { verdict: "resolved_by_remediation" }>["fixedAt"]): PriorFindingVerdictV6 =>
  ({ verdict: "resolved_by_remediation", reason: "Fixed.", fixedAt });
const present = (...counterEvidence: Extract<PriorFindingVerdictV6, { verdict: "still_present" }>["counterEvidence"]): PriorFindingVerdictV6 =>
  ({ verdict: "still_present", reason: "Still there.", counterEvidence });

const problemsOf = (verdict: PriorFindingVerdictV6, file: string | null = "src/a.ts", over: Partial<CitableSource> = {}): readonly string[] =>
  citationDefects({ findings: [], prior_findings: { "code-reviewer-1": verdict } }, source({ priorFiles: new Map([["code-reviewer-1", file]]), ...over }))
    .map(({ problem }) => problem);
const contractProblems = (contract: ContractCitation, over: Partial<CitableSource> = {}): readonly string[] =>
  citationDefects({ findings: [critical({ kind: "line", file: "src/a.ts", line: 1 }, contract)] }, source(over)).map(({ problem }) => problem);

describe("a verdict's citations", () => {
  it.each<[string, PriorFindingVerdictV6]>([
    ["the last line of a file that ends in a newline", resolved({ kind: "line", file: "src/a.ts", line: 3 })],
    ["the last line of a file that does not", resolved({ kind: "line", file: "src/open.ts", line: 2 })],
    ["the one place an empty file has", present({ kind: "line", file: "src/empty.ts", line: 1 })],
    ["a line of a binary file", present({ kind: "line", file: "logo.png", line: 2 })],
    ["a deleted file, as the fix", resolved({ kind: "absent-file", file: "gone.ts" })],
    ["a missing file, as the defect", present({ kind: "absent-file", file: "gone.ts" })],
    ["code the file no longer holds", resolved({ kind: "removed-code", file: "src/a.ts", text: "four" })],
    ["code of a file that is gone", resolved({ kind: "removed-code", file: "gone.ts", text: "four" })],
    ["whole lines the file never held in that order", resolved({ kind: "removed-code", file: "src/a.ts", text: "two\none\n" })],
    ["several places at once", resolved({ kind: "line", file: "src/a.ts", line: 1 }, { kind: "absent-file", file: "gone.ts" })],
  ])("admits %s", (_name, verdict) => {
    expect(problemsOf(verdict)).toEqual([]);
  });

  it.each<[string, PriorFindingVerdictV6, string]>([
    ["a line past the end", resolved({ kind: "line", file: "src/a.ts", line: 4 }),
      "src/a.ts has 3 line(s) in the frozen snapshot, so it has no line 4"],
    ["a line past the end of a file without a final newline", resolved({ kind: "line", file: "src/open.ts", line: 3 }),
      "src/open.ts has 2 line(s) in the frozen snapshot, so it has no line 3"],
    ["a second line of an empty file", present({ kind: "line", file: "src/empty.ts", line: 2 }),
      "src/empty.ts has 1 line(s) in the frozen snapshot, so it has no line 2"],
    ["a line past the end of a binary file", present({ kind: "line", file: "logo.png", line: 3 }),
      "logo.png has 2 line(s) in the frozen snapshot, so it has no line 3"],
    ["a file outside the scope", present({ kind: "line", file: "lib/b.ts", line: 1 }),
      "lib/b.ts is outside the frozen review scope"],
    ["an invented file under a scoped directory", present({ kind: "line", file: "src/invented.ts", line: 1 }),
      "the frozen snapshot holds no file src/invented.ts"],
    ["a line of a file that does not exist", resolved({ kind: "line", file: "gone.ts", line: 1 }),
      'gone.ts does not exist in the frozen snapshot; cite it as "absent-file"'],
    ["a file said to be absent that exists", resolved({ kind: "absent-file", file: "src/a.ts" }),
      "src/a.ts exists in the frozen snapshot"],
    ["an absent file the snapshot never named", resolved({ kind: "absent-file", file: "src/invented.ts" }),
      "the frozen snapshot holds no file src/invented.ts"],
    ["an absent file outside the scope", resolved({ kind: "absent-file", file: "lib/b.ts" }),
      "lib/b.ts is outside the frozen review scope"],
    ["removed code the file still holds", resolved({ kind: "removed-code", file: "src/a.ts", text: "two" }),
      "src/a.ts still contains that code"],
    ["removed code a CRLF file still holds, copied with LF", resolved({ kind: "removed-code", file: "src/crlf.ts", text: "one\ntwo" }),
      "src/crlf.ts still contains that code"],
    ["removed code an LF file still holds, copied with CRLF", resolved({ kind: "removed-code", file: "src/a.ts", text: "one\r\ntwo\r\n" }),
      "src/a.ts still contains that code"],
    ["a removed last line, when the file only lacks its final newline", resolved({ kind: "removed-code", file: "src/open.ts", text: "two\n" }),
      "src/open.ts still contains that code"],
    ["removed code of a binary file", resolved({ kind: "removed-code", file: "logo.png", text: "two" }),
      'logo.png is a binary file, so its text cannot be compared; cite it as "line"'],
    ["removed code with the newline before it, still on the first line", resolved({ kind: "removed-code", file: "src/open.ts", text: "\none" }),
      "src/open.ts still contains that code"],
    ["removed code outside the scope", resolved({ kind: "removed-code", file: "lib/b.ts", text: "two" }),
      "lib/b.ts is outside the frozen review scope"],
    ["the first line of a file behind a byte order mark, copied with the newline before it", resolved({ kind: "removed-code", file: "docs/bom.md", text: "\n# Rules" }),
      "docs/bom.md still contains that code"],
    ["the first line of a file without a byte order mark, copied behind one", resolved({ kind: "removed-code", file: "src/a.ts", text: "\uFEFFone" }),
      "src/a.ts still contains that code"],
  ])("refuses %s", (_name, verdict, problem) => {
    expect(problemsOf(verdict)).toEqual([problem]);
  });

  it.each([" ", "\n\t\n", "\r\n"])("cannot cite %j as removed code: the schema takes no blank text", (blank) => {
    expect(priorFindingVerdictV6Schema.safeParse(resolved({ kind: "removed-code", file: "src/a.ts", text: blank })).success).toBe(false);
  });

  describe("of a file its scoped directory does not list", () => {
    // `src` is in the scope as a directory, frozen as the files Git sees in it. One it does not list can be
    // deleted, ignored by Git or invented: the snapshot observed none of these, so it says nothing of the file.
    const own = "src/unlisted.ts";
    const UNKNOWN = `the frozen snapshot holds no file ${own}`;
    const outside = (file: string) => ({ kind: "outside-scope", file, line: null }) as const;

    it.each<[string, PriorFindingVerdictV6]>([
      ["absent", resolved({ kind: "absent-file", file: own })],
      ["without the removed code", resolved({ kind: "removed-code", file: own, text: "four" })],
      ["still showing the defect at a line", present({ kind: "line", file: own, line: 1 })],
      ["absent, as the defect", present({ kind: "absent-file", file: own })],
    ])("never takes it as %s, and offers the one unverified form to the prior Finding that names it", (_name, verdict) => {
      expect(problemsOf(verdict, own)).toEqual([`${UNKNOWN}; cite it as "outside-scope"`]);
      for (const other of ["src/a.ts", null]) expect(problemsOf(verdict, other)).toEqual([UNKNOWN]);
    });

    it("admits it, unverified, as outside what was frozen, only for the prior Finding that names it", () => {
      for (const verdict of [resolved(outside(own)), present(outside(own))]) {
        expect(problemsOf(verdict, own)).toEqual([]);
        for (const other of ["src/a.ts", null]) expect(problemsOf(verdict, other)).toEqual([`${own} is in the frozen review scope`]);
      }
      expect(contractProblems(outside(own))).toEqual([`${own} is in the frozen review scope`]);
    });

    it("does not take a scoped directory itself, which a prior Finding can name, as absent", () => {
      expect(problemsOf(resolved({ kind: "absent-file", file: "src" }), "src")).toEqual(['the frozen snapshot holds no file src; cite it as "outside-scope"']);
    });
  });

  it.each<[string, PriorFindingVerdictV6]>([
    ["a line", present({ kind: "line", file: "lib/b.ts", line: 1 })],
    ["an absent file", resolved({ kind: "absent-file", file: "lib/b.ts" })],
    ["removed code", resolved({ kind: "removed-code", file: "lib/b.ts", text: "two" })],
  ])("offers \"outside-scope\" for %s outside the scope only to the prior Finding that names the file", (_name, verdict) => {
    expect(problemsOf(verdict, "lib/b.ts")).toEqual(['lib/b.ts is outside the frozen review scope; cite it as "outside-scope"']);
    for (const other of ["lib/c.ts", null]) expect(problemsOf(verdict, other)).toEqual(["lib/b.ts is outside the frozen review scope"]);
  });

  it("admits a place outside the scope only in the file the prior Finding itself names", () => {
    const outside = present({ kind: "outside-scope", file: "lib/b.ts", line: 7 });
    expect(problemsOf(outside, "lib/b.ts")).toEqual([]);
    expect(problemsOf(resolved({ kind: "outside-scope", file: "lib/b.ts", line: null }), "lib/b.ts")).toEqual([]);
    expect(problemsOf(outside, "lib/c.ts")).toEqual([
      "lib/b.ts is neither in the frozen review scope nor the file this prior Finding names (lib/c.ts)"]);
    expect(problemsOf(outside, null)).toEqual([
      "lib/b.ts is neither in the frozen review scope nor the file this prior Finding names (it names none)"]);
    expect(problemsOf(present({ kind: "outside-scope", file: "src/a.ts", line: 1 }), "src/a.ts")).toEqual([
      'src/a.ts is in the frozen review scope; cite it as "line"']);
    expect(problemsOf(present({ kind: "outside-scope", file: "gone.ts", line: null }), "gone.ts")).toEqual([
      'gone.ts is in the frozen review scope; cite it as "absent-file"']);
  });
});

describe("a finding's references", () => {
  it.each<[string, ContractCitation]>([
    ["a heading of a document in the scope", { kind: "document", file: "docs/rules.md", section: "Parse, don't validate" }],
    ["a heading cited with space around it", { kind: "document", file: "docs/rules.md", section: "  After the fences\n" }],
    ["a heading of an .mdx document", { kind: "document", file: "docs/page.mdx", section: "Page" }],
    ["a heading of a .markdown document, whatever the case of its name", { kind: "document", file: "docs/OLD.Markdown", section: "Old" }],
    ["a heading below closed fences", { kind: "document", file: "docs/rules.md", section: "After the fences" }],
    ["the first heading of a document that starts with a byte order mark", { kind: "document", file: "docs/bom.md", section: "Rules" }],
    ["a heading of a CRLF document", { kind: "document", file: "docs/crlf.md", section: "Immutability" }],
    ["the last heading of a CRLF document, below its closed fence", { kind: "document", file: "docs/crlf.md", section: "Last" }],
    ["a document outside the scope", { kind: "document", file: "rules/architecture.md", section: "Immutability" }],
    ["a listed requirement", { kind: "requirement", id: "AS-002" }],
    ["a contract in a file outside the scope", { kind: "outside-scope", file: "lib/b.ts", line: 9 }],
    ["a contract with no repository address", { kind: "unanchored", source: "ECMAScript Array.prototype.sort" }],
  ])("admits %s", (_name, contract) => {
    expect(contractProblems(contract)).toEqual([]);
  });

  it("admits a well-formed requirement when the request was issued no Spec Index", () => {
    expect(contractProblems({ kind: "requirement", id: "FR-999" }, { requirements: { kind: "not-issued" } })).toEqual([]);
  });

  it.each<[string, ContractCitation, string]>([
    ["a heading the document does not have", { kind: "document", file: "docs/rules.md", section: "Body." },
      'docs/rules.md has no heading "Body."'],
    // This field admits neither "absent-file" nor "removed-code", so its refusals never offer them.
    ["a scoped document that does not exist", { kind: "document", file: "gone.ts", section: "Rules" }, "gone.ts does not exist in the frozen snapshot"],
    ["a line of a scoped file that does not exist", { kind: "line", file: "gone.ts", line: 1 }, "gone.ts does not exist in the frozen snapshot"],
    ["an absent scoped file cited as outside the scope", { kind: "outside-scope", file: "gone.ts", line: null }, "gone.ts is in the frozen review scope"],
    ["a fenced line of a CRLF document", { kind: "document", file: "docs/crlf.md", section: "install" }, 'docs/crlf.md has no heading "install"'],
    ["a byte order mark that does not start the document", { kind: "document", file: "docs/bom.md", section: "Not a heading" },
      'docs/bom.md has no heading "Not a heading"'],
    ...["install", "still in the first fence", "tilde", "not closed yet", "indented code", "never closed"].map((section): [string, ContractCitation, string] =>
      [`the fenced or indented line "# ${section}"`, { kind: "document", file: "docs/rules.md", section }, `docs/rules.md has no heading "${section}"`]),
    ["a comment of a script", { kind: "document", file: "install.sh", section: "install" },
      'install.sh is not a Markdown file, so it has no headings to check; cite it as "line"'],
    ["a binary Markdown document", { kind: "document", file: "docs/bin.md", section: "Rules" },
      'docs/bin.md is a binary file, so its text cannot be compared; cite it as "line"'],
    ["a requirement the Spec Index does not list", { kind: "requirement", id: "FR-009" },
      "FR-009 is not an ID of the specification this review was issued"],
    ["a scoped file cited as outside the scope", { kind: "outside-scope", file: "src/a.ts", line: 1 },
      'src/a.ts is in the frozen review scope; cite it as "line"'],
    ["a line past the end", { kind: "line", file: "src/a.ts", line: 9 },
      "src/a.ts has 3 line(s) in the frozen snapshot, so it has no line 9"],
    ["a line of a file outside the scope", { kind: "line", file: "lib/b.ts", line: 1 },
      'lib/b.ts is outside the frozen review scope; cite it as "outside-scope"'],
    ["a line of a file its scoped directory does not list", { kind: "line", file: "src/new.ts", line: 1 },
      "the frozen snapshot holds no file src/new.ts"],
  ])("refuses %s", (_name, contract, problem) => {
    expect(contractProblems(contract)).toEqual([problem]);
  });

  it("checks an advisory's basis when it has one, and needs none", () => {
    const { basis } = critical({ kind: "line", file: "src/a.ts", line: 99 });
    const advisory: ReviewerDraftV6 = { severity: "advisory", file: null, line: null, claim: "Tidy.", reason: "Clearer." };
    expect(citationDefects({ findings: [advisory] }, source())).toEqual([]);
    expect(citationDefects({ findings: [advisory, { ...advisory, basis }] }, source())).toMatchObject([
      { place: { kind: "new-finding", finding: 1, field: "evidence.reference" } }]);
  });
});

const defectAt = (finding: number, file: string, problem = "p"): CitationDefect =>
  ({ place: { kind: "new-finding", finding, field: "evidence.reference" }, citation: { kind: "absent-file", file }, problem });
const LEAD = (count: number) => `${count} citation(s) do not hold against what this review was issued. Correct each one; never invent a place. `;

describe("the refusal", () => {
  const defects = citationDefects({
    findings: [critical({ kind: "line", file: "src/a.ts", line: 40 }, { kind: "requirement", id: "FR-009" })],
    prior_findings: {
      "a/b-1": present({ kind: "line", file: "src/a.ts", line: 1 }, { kind: "line", file: "src/x.ts", line: 2 }),
      "b-1": resolved({ kind: "removed-code", file: "src/a.ts", text: "one" }),
    },
  }, source());

  it("carries every defect, priors first, each with its place as data and the citation", () => {
    expect(defects.map(({ place, citation }) => ({ place, citation }))).toEqual([
      { place: { kind: "prior-finding", findingId: "a/b-1", field: "counterEvidence", index: 1 }, citation: { kind: "line", file: "src/x.ts", line: 2 } },
      { place: { kind: "prior-finding", findingId: "b-1", field: "fixedAt", index: 0 }, citation: { kind: "removed-code", file: "src/a.ts", text: "one" } },
      { place: { kind: "new-finding", finding: 0, field: "evidence.reference" }, citation: { kind: "line", file: "src/a.ts", line: 40 } },
      { place: { kind: "new-finding", finding: 0, field: "violatedContract.reference" }, citation: { kind: "requirement", id: "FR-009" } },
    ]);
  });

  it("renders a place as the JSON pointer of the citation in the payload", () => {
    expect(defects.map(({ place }) => citationPointer(place))).toEqual([
      "/prior_findings/a~1b-1/counterEvidence/1", "/prior_findings/b-1/fixedAt/0",
      "/findings/0/basis/evidence/reference", "/findings/0/basis/violatedContract/reference",
    ]);
  });

  it("names every one in its message, with the finding ID and the citation", () => {
    const [head, ...tail] = defects;
    expect(invalidCitations([head!, ...tail])).toEqual({
      kind: "reviewer-protocol-failed", code: "invalid-citation", path: "/prior_findings/a~1b-1/counterEvidence/1", defects,
      message: "4 citation(s) do not hold against what this review was issued. Correct each one; never invent a place. " +
        "prior Finding a/b-1 counterEvidence[1] cites src/x.ts:2: the frozen snapshot holds no file src/x.ts; " +
        "prior Finding b-1 fixedAt[0] cites removed code in src/a.ts: src/a.ts still contains that code; " +
        "findings[0] evidence.reference cites src/a.ts:40: src/a.ts has 3 line(s) in the frozen snapshot, so it has no line 40; " +
        "findings[0] violatedContract.reference cites requirement FR-009: FR-009 is not an ID of the specification this review was issued",
    });
  });

  it("counts what its bound leaves out, and never more than the bound", () => {
    const file = `src/${"x".repeat(200)}.ts`;
    const many = citationDefects({ findings: [], prior_findings: Object.fromEntries(Array.from({ length: 40 }, (_, index) =>
      [`r-${index}`, present({ kind: "line", file, line: 1 })])) }, source());
    const [head, ...tail] = many;
    const { message, defects: carried } = invalidCitations([head!, ...tail]);
    expect(carried).toHaveLength(40);
    expect(message).toMatch(/ \(and \d+ more\)$/);
    expect(new TextEncoder().encode(message).length).toBeLessThan(2_400);
  });

  /** Three defects whose list, with `beside` in front of it, takes exactly `bytes`. */
  const listOf = (bytes: number, beside: string | null): [CitationDefect, CitationDefect, CitationDefect] => {
    const filled = (fill: number): [CitationDefect, CitationDefect, CitationDefect] =>
      [defectAt(0, "a.ts"), defectAt(1, "b.ts"), defectAt(2, "c.ts", "p".repeat(fill))];
    const used = escapedByteLength(invalidCitations(filled(1), beside).message) - escapedByteLength(LEAD(3));
    return filled(1 + bytes - used);
  };
  it.each<[string, string | null]>([["alone", null], ["beside another defect", "findings[0].file is outside the frozen review scope: lib/b.ts"]])(
    "%s, lists every defect at exactly the budget, and counts the one a further byte pushes out", (_name, beside) => {
      const exact = invalidCitations(listOf(DEFECT_LIST_BYTES, beside), beside).message;
      expect(escapedByteLength(exact)).toBe(DEFECT_LIST_BYTES + escapedByteLength(LEAD(3)));
      expect(exact).toContain("findings[2] evidence.reference");
      expect(exact).not.toContain("more)");
      const over = invalidCitations(listOf(DEFECT_LIST_BYTES + 1, beside), beside).message;
      expect(over).toContain("findings[1] evidence.reference");
      expect(over).not.toContain("findings[2]");
      expect(over).toMatch(/ \(and 1 more\)$/);
      for (const message of [exact, over]) expect(message.startsWith(`${beside === null ? "" : `${beside}; `}${LEAD(3)}`)).toBe(true);
    });

  it("leaves room for the count itself: a defect that fits only without it is counted, not listed", () => {
    const { message } = invalidCitations([...listOf(DEFECT_LIST_BYTES, null), defectAt(3, "d.ts")]);
    expect(message).toContain("findings[1] evidence.reference");
    expect(message).not.toContain("findings[2]");
    expect(message).toMatch(/ \(and 2 more\)$/);
    expect(escapedByteLength(message)).toBeLessThanOrEqual(DEFECT_LIST_BYTES + escapedByteLength(LEAD(4)));
  });

  it.each([0, 3])("names a first defect too long for the budget, marks the cut and counts the %i others", (others) => {
    const file = `src/${"x".repeat(1_500)}.ts`;
    const defects = citationDefects({ findings: Array.from({ length: others + 1 }, () => critical({ kind: "line", file, line: 1 })) }, source());
    const [head, ...tail] = defects;
    const { message } = invalidCitations([head!, ...tail]);
    expect(message).toContain(`findings[0] evidence.reference cites src/xxx`);
    expect(message).toMatch(others === 0 ? /x…$/ : /x… \(and 3 more\)$/);
    expect(escapedByteLength(message)).toBeLessThan(2_400);
  });

  it("marks the cut of another defect too long to stand beside the citations, and still names one", () => {
    const { message } = invalidCitations([defectAt(0, "a.ts"), defectAt(1, "b.ts")], `lib/${"y".repeat(3_000)}`);
    expect(message).toMatch(/^lib\/y+…; 2 citation\(s\)/);
    expect(message).toContain("findings[1] evidence.reference cites absent file b.ts: p");
    expect(escapedByteLength(message)).toBeLessThan(2_400);
  });

  it("names every reference form it can carry", () => {
    const said = (citation: ReviewCitation): string => invalidCitations([{ ...defectAt(0, "a.ts"), citation }]).message;
    expect(said({ kind: "absent-file", file: "a.ts" })).toContain("cites absent file a.ts: p");
    expect(said({ kind: "outside-scope", file: "a.ts", line: 3 })).toContain("cites a.ts:3 outside the scope: p");
    expect(said({ kind: "outside-scope", file: "a.ts", line: null })).toContain("cites a.ts outside the scope: p");
    expect(said({ kind: "document", file: "a.md", section: "One\nTwo" })).toContain('cites a.md section "One Two": p');
    expect(said({ kind: "unanchored", source: "HTTP" })).toContain('cites "HTTP": p');
    // Reviewer text is quoted whole up to 120 characters, an emoji as one, and visibly cut after them.
    for (const [quoted, shown] of [["é".repeat(120), "é".repeat(120)], ["🙂".repeat(121), `${"🙂".repeat(120)}…`]] as const) {
      expect(said({ kind: "document", file: "a.md", section: quoted })).toContain(`cites a.md section "${shown}": p`);
      expect(said({ kind: "unanchored", source: quoted })).toContain(`cites "${shown}": p`);
    }
  });
});

describe("laws", () => {
  const paths = fc.constantFrom("docs/rules.md", "gone.ts", "src/a.ts", "src/empty.ts", "src/open.ts", "src/new.ts", "lib/b.ts", "srcs/a.ts");
  const lines = new Map([["docs/rules.md", 26], ["src/a.ts", 3], ["src/empty.ts", 1], ["src/open.ts", 2]]);

  it("no line is ever admitted outside the issued scope or past its file's end", () => {
    fc.assert(fc.property(paths, fc.integer({ min: 1, max: 9 }), (file, line) => {
      const admitted = problemsOf(present({ kind: "line", file, line })).length === 0;
      expect(admitted).toBe(line <= (lines.get(file) ?? 0));
    }));
  });

  it("a verdict cites as outside the scope only the prior Finding's own file, and only when the snapshot observed nothing of it", () => {
    fc.assert(fc.property(paths, fc.option(paths, { nil: null }), fc.option(fc.integer({ min: 1, max: 9 }), { nil: null }), (file, own, line) => {
      const admitted = problemsOf(resolved({ kind: "outside-scope", file, line }), own).length === 0;
      expect(admitted).toBe(file === own && ["lib/b.ts", "srcs/a.ts", "src/new.ts"].includes(file));
    }));
  });

  it("a refusal advises only forms its field admits, and following one is admitted", () => {
    const files = ["docs/bin.md", "docs/rules.md", "gone.ts", "install.sh", "logo.png", "src/a.ts", "src/new.ts", "lib/b.ts"];
    const cited = (kind: ReviewCitation["kind"], path: string): ReviewCitation => {
      switch (kind) {
        case "line": return { kind, file: path, line: 1 };
        case "absent-file": return { kind, file: path };
        case "removed-code": return { kind, file: path, text: "one" };
        case "outside-scope": return { kind, file: path, line: null };
        case "document": return { kind, file: path, section: "Nowhere" };
        case "requirement": return { kind, id: "FR-009" };
        case "unanchored": return { kind, source: "HTTP" };
        default: return assertNever(kind);
      }
    };
    const holds = { kind: "line", file: "src/a.ts", line: 1 } as const;
    const { basis, ...draft } = critical(holds);
    const finding = (changed: object): object => ({ prior_findings: { p: present(holds) }, findings: [{ ...draft, basis: { ...basis, ...changed } }] });
    const placed: Record<CitingField, (citation: ReviewCitation) => object> = {
      fixedAt: (citation) => ({ prior_findings: { p: { ...resolved(holds), fixedAt: [citation] } }, findings: [] }),
      counterEvidence: (citation) => ({ prior_findings: { p: { ...present(holds), counterEvidence: [citation] } }, findings: [] }),
      "evidence.reference": (reference) => finding({ evidence: { ...basis.evidence, reference } }),
      "violatedContract.reference": (reference) => finding({ violatedContract: { ...basis.violatedContract, reference } }),
    };
    const payloadSchema = reviewerPayloadV6Schema({ kind: "wave-review", priorRoster: ["p"] });
    /** The problem of `citation` in `field`, or null when it holds; the parse throws on a form the field does not take. */
    const problemIn = (field: CitingField, citation: ReviewCitation, own: string): string | null => {
      const payload = payloadSchema.parse({ schemaVersion: 6, kind: "wave-review", ...placed[field](citation) });
      return citationDefects(payload, source({ priorFiles: new Map([["p", own]]) }))[0]?.problem ?? null;
    };
    // Every field, form, file and judged file there is, so each piece of advice is followed, never only by chance.
    const uses = CITING_FIELDS.flatMap((field) => CITATION_FORMS[field].flatMap(({ kind }) =>
      files.flatMap((path) => files.map((own) => ({ field, kind, path, own })))));
    const advice = uses.flatMap(({ field, kind, path, own }) => {
      const advised = /; cite it as "([a-z-]+)"$/.exec(problemIn(field, cited(kind, path), own) ?? "")?.[1];
      if (advised === undefined) return [];
      const form = CITATION_FORMS[field].find((candidate) => candidate.kind === advised);
      expect(form, `${field} advised ${advised}`).toBeDefined();
      expect(problemIn(field, cited(form!.kind, path), own)).toBeNull();
      return [`${field} ${advised}`];
    });
    expect([...new Set(advice)].sort()).toEqual([
      "counterEvidence absent-file", "counterEvidence line", "counterEvidence outside-scope",
      "evidence.reference absent-file", "evidence.reference line", "evidence.reference outside-scope",
      "fixedAt absent-file", "fixedAt line", "fixedAt outside-scope",
      "violatedContract.reference line", "violatedContract.reference outside-scope",
    ]);
  });

  it("code still in a file is never admitted as removed, whatever line endings either side has", () => {
    const row = fc.constantFrom("a", "b", "c", " x");
    const ending = fc.constantFrom("\n", "\r\n");
    fc.assert(fc.property(fc.array(row, { maxLength: 3 }), fc.array(row, { minLength: 1, maxLength: 3 }), fc.array(row, { maxLength: 3 }), ending, ending,
      (before, code, after, inFile, inCitation) => {
        const files = new Map([["src/t.ts", text([...before, ...code, ...after].join(inFile))]]);
        const cited = resolved({ kind: "removed-code", file: "src/t.ts", text: code.join(inCitation) });
        expect(problemsOf(cited, null, { files })).toEqual(["src/t.ts still contains that code"]);
      }));
  });

  it("a file has the lines it was written with: each closed one, then the text after the last, and never fewer than one", () => {
    fc.assert(fc.property(fc.array(fc.constantFrom("a", "", "\r", "é"), { maxLength: 8 }), fc.constantFrom("", "a", "\r", "é"), (closed, open) => {
      const content = closed.map((row) => `${row}\n`).join("") + open;
      const count = Math.max(1, closed.length + (open === "" ? 0 : 1));
      const files = new Map<string, CitableFile>([["src/t.ts", text(content)], ["src/b.ts", binary(...new TextEncoder().encode(content))]]);
      for (const file of ["src/t.ts", "src/b.ts"]) {
        expect(problemsOf(present({ kind: "line", file, line: count }), null, { files })).toEqual([]);
        expect(problemsOf(present({ kind: "line", file, line: count + 1 }), null, { files })).toHaveLength(1);
      }
    }));
  });
});
