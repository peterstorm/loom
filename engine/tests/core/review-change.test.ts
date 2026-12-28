/**
 * Change Class (ADR-0094, loom#213 Cause 5b): what changed in a reviewed
 * Task since its last accepted review, and the reviewer roles that change
 * needs. A pure classifier over a before/after view, and a pure selection.
 * The same file classifier decides a first review's roster (ADR-0114).
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS,
  BASE_WAVE_REVIEW_AGENTS,
} from "../../src/core/agent-catalog-projections";
import {
  classifyReviewChange,
  reviewedScopeClass,
  selectReviewRoles,
  type ChangeClass,
  type ReviewChange,
  type ReviewChangeSide,
  type ReviewContextFacts,
  type ReviewedFile,
} from "../../src/core/review-change";
import {
  commentFingerprint,
  fingerprintChangeClass,
  parseCommentFingerprint,
  reviewFileContentOfBytes,
  reviewedFileClass,
  type ReviewedFileClass,
  type ReviewFileContent,
} from "../../src/core/reviewed-file";
import { testFileRuleOf } from "../../src/core/test-file-classification";
import { DEFAULT_TEST_FILE_RULE, suffixed } from "../fixtures/classified-files";

const CONTEXT: ReviewContextFacts = {
  description: "T1 work", agent: "code-implementer-agent", planContext: null,
  specAnchors: [], specContributions: [], declaredFiles: ["src/a.ts", "src/a.test.ts", "docs/a.md"],
  planFile: null, ownerMap: { kind: "observed", text: null }, contractSurface: { kind: "observed", text: null },
  settledTypes: null,
};

const SOURCE = [
  "/** Adds one. */",
  "export function inc(x: number): number {",
  "  // the increment",
  "  return x + 1;",
  "}",
  "",
].join("\n");
const TEST = "import { inc } from './a';\nit('adds', () => expect(inc(1)).toBe(2));\n";
const DOC = "# A\n\nAdds one.\n";

const text = (path: string, body: string): ReviewedFile => ({ path, content: { kind: "text", text: body } });
const side = (files: Readonly<Record<string, string>>, context: ReviewContextFacts = CONTEXT): ReviewChangeSide => ({
  files: Object.entries(files).map(([path, body]) => text(path, body)),
  context,
});
const BEFORE = side({ "docs/a.md": DOC, "src/a.test.ts": TEST, "src/a.ts": SOURCE });
const after = (changes: Readonly<Record<string, string>>, context?: ReviewContextFacts): ReviewChangeSide =>
  side({ "docs/a.md": DOC, "src/a.test.ts": TEST, "src/a.ts": SOURCE, ...changes }, context);
const classify = (next: ReviewChangeSide): ReviewChange => classifyReviewChange(BEFORE, next, DEFAULT_TEST_FILE_RULE);

describe("classifyReviewChange names what changed since the basis", () => {
  it("a doc-comment edit is comment-only", () => {
    expect(classify(after({ "src/a.ts": SOURCE.replace("Adds one.", "Adds exactly one.") })))
      .toEqual({ kind: "changed", classes: ["comment"] });
  });

  it("a removed line comment and its blank line are comment-only", () => {
    expect(classify(after({ "src/a.ts": SOURCE.replace("  // the increment\n", "") })))
      .toEqual({ kind: "changed", classes: ["comment"] });
  });

  it("another interpreter line is code, also where it differs in what would be a comment", () => {
    const changed = (before: string, next: string): ReviewChange =>
      classifyReviewChange(after({ "src/a.ts": before + SOURCE }), after({ "src/a.ts": next + SOURCE }), DEFAULT_TEST_FILE_RULE);
    expect(changed("#!/bin/a // b\n", "#!/bin/a // c\n")).toEqual({ kind: "changed", classes: ["code"] });
    expect(changed("#!/bin/a\n", "\n#!/bin/a\n")).toEqual({ kind: "changed", classes: ["code"] });
    expect(changed("#!/bin/a\n", "#!/bin/a\n// c\n")).toEqual({ kind: "changed", classes: ["comment"] });
  });

  it("a code edit is code", () => {
    expect(classify(after({ "src/a.ts": SOURCE.replace("x + 1", "x + 2") })))
      .toEqual({ kind: "changed", classes: ["code"] });
  });

  it("a test-file edit is test, a doc-file edit is doc, and a mix is their union in class order", () => {
    expect(classify(after({ "src/a.test.ts": `${TEST}it('again', () => {});\n` }))).toEqual({ kind: "changed", classes: ["test"] });
    expect(classify(after({ "docs/a.md": `${DOC}More.\n` }))).toEqual({ kind: "changed", classes: ["doc"] });
    expect(classify(after({
      "docs/a.md": `${DOC}More.\n`,
      "src/a.test.ts": `${TEST}\n// note\n`,
      "src/a.ts": SOURCE.replace("the increment", "add one"),
    }))).toEqual({ kind: "changed", classes: ["comment", "doc", "test"] });
  });

  it("identical bytes and context are unchanged", () => {
    expect(classify(after({}))).toEqual({ kind: "unchanged" });
  });

  it("an added or removed path is a scope change", () => {
    expect(classify(side({ "docs/a.md": DOC, "src/a.test.ts": TEST, "src/a.ts": SOURCE, "src/b.ts": "x;\n" })))
      .toEqual({ kind: "scope-changed" });
    expect(classify(side({ "src/a.test.ts": TEST, "src/a.ts": SOURCE }))).toEqual({ kind: "scope-changed" });
  });

  it("a changed description, plan context, Requirement trace, section or settled-types notice, or an unobserved section, is a context change", () => {
    const contexts: readonly ReviewContextFacts[] = [
      { ...CONTEXT, description: "other" },
      { ...CONTEXT, planContext: "plan" },
      { ...CONTEXT, specAnchors: ["FR-001"] },
      { ...CONTEXT, ownerMap: { kind: "observed", text: "## Owner map" } },
      { ...CONTEXT, contractSurface: { kind: "unobserved" } },
      { ...CONTEXT, settledTypes: "**Settled types.**" },
    ];
    for (const context of contexts) expect(classify(after({}, context))).toEqual({ kind: "context-changed" });
  });

  it("a file created or deleted inside the scope is classed by its path", () => {
    const absent = { ...BEFORE, files: BEFORE.files.map((file) =>
      (file.path === "src/a.ts" ? { path: file.path, content: { kind: "absent" as const } } : file)) };
    expect(classifyReviewChange(absent, after({}), DEFAULT_TEST_FILE_RULE)).toEqual({ kind: "changed", classes: ["code"] });
  });

  it("anything the comment lexer cannot read safely counts as code", () => {
    const doubtful = [
      SOURCE.replace("x + 1", "x / 2 // half"),          // a division before a comment on its line
      SOURCE.replace("x + 1", "`${x} /* not */`"),        // the edit is inside a template literal
      SOURCE.replace("x + 1", "\"unterminated"),           // an unterminated string
    ];
    for (const body of doubtful) {
      expect(classify(after({ "src/a.ts": body.replace("// the increment", "// changed") })))
        .toEqual({ kind: "changed", classes: ["code"] });
    }
  });

  it("a comment-only change in a language the lexer does not read is code", () => {
    const before = side({ "src/a.py": "# one\nx = 1\n" });
    const next = side({ "src/a.py": "# two\nx = 1\n" });
    expect(classifyReviewChange(before, next, DEFAULT_TEST_FILE_RULE)).toEqual({ kind: "changed", classes: ["code"] });
    const jsx = side({ "src/a.tsx": "const a = <p>{/* one */}</p>;\n" });
    const jsxNext = side({ "src/a.tsx": "const a = <p>{/* two */}</p>;\n" });
    expect(classifyReviewChange(jsx, jsxNext, DEFAULT_TEST_FILE_RULE)).toEqual({ kind: "changed", classes: ["code"] });
  });

  it("a changed binary file is code", () => {
    const binary = (base64: string): ReviewChangeSide => ({
      files: [{ path: "assets/a.png", content: { kind: "binary", base64 } }], context: CONTEXT,
    });
    expect(classifyReviewChange(binary("AAEC"), binary("AAED"), DEFAULT_TEST_FILE_RULE))
      .toEqual({ kind: "changed", classes: ["code"] });
  });
});

describe("selectReviewRoles follows the operator's role table", () => {
  const changed = (first: ChangeClass, ...rest: ChangeClass[]): ReviewChange => ({ kind: "changed", classes: [first, ...rest] });

  const narrowed = (roster: readonly string[], ...change: ChangeClass[]) => ({ kind: "narrowed", roster, change });
  const WHOLE = { kind: "whole" };

  it("a comment- or doc-only change issues comment-analyzer only", () => {
    expect(selectReviewRoles(BASE_WAVE_REVIEW_AGENTS, changed("comment"), [])).toEqual(narrowed(["comment-analyzer"], "comment"));
    expect(selectReviewRoles(ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS, changed("doc"), [])).toEqual(narrowed(["comment-analyzer"], "doc"));
  });

  it("a test-only change issues code-reviewer and pr-test-analyzer", () => {
    expect(selectReviewRoles(BASE_WAVE_REVIEW_AGENTS, changed("test"), []))
      .toEqual(narrowed(["code-reviewer", "pr-test-analyzer"], "test"));
  });

  it("a mix issues the union, in roster order", () => {
    expect(selectReviewRoles(BASE_WAVE_REVIEW_AGENTS, changed("comment", "test"), []))
      .toEqual(narrowed(["code-reviewer", "pr-test-analyzer", "comment-analyzer"], "comment", "test"));
  });

  it("the owner of an open prior Finding on the derived roster is always issued", () => {
    expect(selectReviewRoles(BASE_WAVE_REVIEW_AGENTS, changed("comment"), ["code-reviewer", "recovered-view"]))
      .toEqual(narrowed(["code-reviewer", "comment-analyzer"], "comment"));
    expect(selectReviewRoles(ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS, changed("comment"), ["architecture-tech-lead"]))
      .toEqual(narrowed(["comment-analyzer", "architecture-tech-lead"], "comment"));
  });

  it("a code, scope, context or no detected change issues the whole derived roster", () => {
    const full: readonly ReviewChange[] = [
      changed("code"), changed("comment", "code"), { kind: "scope-changed" }, { kind: "context-changed" }, { kind: "unchanged" },
    ];
    for (const change of full) {
      expect(selectReviewRoles(BASE_WAVE_REVIEW_AGENTS, change, [])).toEqual(WHOLE);
      expect(selectReviewRoles(ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS, change, [])).toEqual(WHOLE);
    }
  });

  it("a selection that covers the whole roster is the whole roster", () => {
    expect(selectReviewRoles(BASE_WAVE_REVIEW_AGENTS, changed("comment"), [...BASE_WAVE_REVIEW_AGENTS])).toEqual(WHOLE);
  });

  it("is monotone in code: adding any code change to any change issues the full roster", () => {
    const file = fc.record({
      path: fc.constantFrom("src/a.ts", "src/a.test.ts", "docs/a.md"),
      body: fc.constantFrom("// c\n", "x;\n", "# h\n", "it('t', () => {});\n"),
    });
    const original: Readonly<Record<string, string>> = { "docs/a.md": DOC, "src/a.test.ts": TEST, "src/a.ts": SOURCE };
    fc.assert(fc.property(fc.array(file, { maxLength: 3 }), fc.subarray([...BASE_WAVE_REVIEW_AGENTS]), (edits, owners) => {
      const edited: Record<string, string> = {};
      for (const { path, body } of edits) edited[path] = `${edited[path] ?? original[path]}${body}`;
      const withCode = { ...edited, "src/a.ts": `${edited["src/a.ts"] ?? SOURCE}export const changed = 1;\n` };
      expect(selectReviewRoles(BASE_WAVE_REVIEW_AGENTS, classify(after(withCode)), owners)).toEqual({ kind: "whole" });
    }));
  });
});

/**
 * The initial roster rubric (ADR-0114, loom#285): one file classifier, shared
 * with the Change Class above, decides what a Task's whole reviewed scope
 * holds, and so whether its first review owes `pr-test-analyzer`.
 */
describe("reviewedFileClass is the one file classifier of the Change Class and the initial roster", () => {
  it.each([
    ["src/a.test.ts", "test"],
    ["src/a.spec.tsx", "test"],
    ["docs/adr/ADR-0001-a-decision.md", "doc"],
    ["README.MD", "doc"],
    ["docs/guide.mdx", "doc"],
    ["docs/guide.markdown", "doc"],
    ["docs/guide.rst", "doc"],
    ["docs/guide.adoc", "doc"],
    ["NOTES.txt", "doc"],
    ["src/a.ts", "source"],
    ["src/A.java", "source"],
    ["scripts/build.py", "source"],
    ["package.json", "source"],
    ["config/app.yaml", "source"],
    ["Cargo.toml", "source"],
    ["Makefile", "source"],
    ["assets/logo.png", "source"],
  ] as const)("%s is %s", (path, expected) => {
    expect(reviewedFileClass(path, DEFAULT_TEST_FILE_RULE)).toBe(expected);
  });

  it("the frozen Test-File Classification decides what a test file is, ahead of the document suffixes", () => {
    expect(reviewedFileClass("src/a.test.ts", testFileRuleOf(suffixed(".spec.ts")))).toBe("source");
    expect(reviewedFileClass("docs/a.check.md", testFileRuleOf(suffixed(".check.md")))).toBe("test");
  });

  it("property: a changed file's Change Class is its file class, a source file's being comment or code", () => {
    const changeClassFor: Readonly<Record<ReviewedFileClass, readonly ChangeClass[]>> = {
      test: ["test"], doc: ["doc"], source: ["comment", "code"],
    };
    const path = fc.constantFrom(
      "src/a.ts", "src/a.test.ts", "src/a.spec.tsx", "docs/a.md", "a.mdx", "a.markdown", "a.rst", "a.adoc", "a.txt",
      "package.json", "a.yaml", "a.py", "Makefile", "a.png", "A.java",
    );
    fc.assert(fc.property(path, fc.string(), fc.string(), (file, before, next) => {
      fc.pre(before !== next);
      const sideOf = (body: string): ReviewChangeSide => ({ files: [text(file, body)], context: CONTEXT });
      const change = classifyReviewChange(sideOf(before), sideOf(next), DEFAULT_TEST_FILE_RULE);
      expect(change.kind).toBe("changed");
      if (change.kind !== "changed") return;
      expect(changeClassFor[reviewedFileClass(file, DEFAULT_TEST_FILE_RULE)]).toContain(change.classes[0]);
    }));
  });
});

/**
 * Lua (ADR-0149): the Change Class reads Lua comments, so a Lua header fix
 * narrows to `comment-analyzer` as a TypeScript one does.
 */
describe("classifyReviewChange reads Lua comments", () => {
  const LUA = "--- The review module.\n-- Pure core.\nlocal M = {}\nfunction M.title(s) return \"-- \" .. s end --[[ helper ]]\nreturn M\n";
  const lua = (body: string): ReviewChangeSide => side({ "lua/lookout/core/review.lua": body });

  it("a Lua line- or long-comment edit is comment-only", () => {
    expect(classifyReviewChange(lua(LUA), lua(LUA.replace("The review module.", "Review submission planning.")), DEFAULT_TEST_FILE_RULE))
      .toEqual({ kind: "changed", classes: ["comment"] });
    expect(classifyReviewChange(lua(LUA), lua(LUA.replace("--[[ helper ]]", "--[==[ the title helper\n]==]")), DEFAULT_TEST_FILE_RULE))
      .toEqual({ kind: "changed", classes: ["comment"] });
    expect(classifyReviewChange(lua(LUA), lua(`--[[\nA new header.\n]]\n${LUA}`), DEFAULT_TEST_FILE_RULE))
      .toEqual({ kind: "changed", classes: ["comment"] });
  });

  it("an edit to a string that holds `--`, or to code, is code", () => {
    expect(classifyReviewChange(lua(LUA), lua(LUA.replace("\"-- \"", "\"--- \"")), DEFAULT_TEST_FILE_RULE))
      .toEqual({ kind: "changed", classes: ["code"] });
    expect(classifyReviewChange(lua(LUA), lua(LUA.replace("local M = {}", "local M = { x = 1 }")), DEFAULT_TEST_FILE_RULE))
      .toEqual({ kind: "changed", classes: ["code"] });
  });

  it("a Lua spec file edit is a test change by the frozen classification", () => {
    const before = side({ "tests/core/review_spec.lua": "describe('x', function() end)\n" });
    const next = side({ "tests/core/review_spec.lua": "describe('x', function() it('y', function() end) end)\n" });
    expect(classifyReviewChange(before, next, testFileRuleOf(suffixed("_spec.lua")))).toEqual({ kind: "changed", classes: ["test"] });
  });
});

/**
 * One classifier, two inputs (ADR-0149): a comments-only reopening judges a
 * file from fingerprints the State File keeps, the Change Class from bytes;
 * `fingerprintChangeClass` is the rule both apply.
 */
describe("fingerprintChangeClass is the Change Class of two fingerprints", () => {
  const content = (body: string | null): ReviewFileContent =>
    body === null ? { kind: "absent" } : { kind: "text", text: body };

  it("fingerprints absent, text and binary content by their bytes, and a lexed source by its stripped form", () => {
    expect(commentFingerprint("src/a.ts", { kind: "absent" })).toEqual({ kind: "absent" });
    const ts = commentFingerprint("src/a.ts", content("// c\nx;\n"));
    expect(ts).toMatchObject({ kind: "file", sha256: expect.stringMatching(/^[0-9a-f]{64}$/), stripped: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(commentFingerprint("src/a.py", content("# c\nx = 1\n"))).toMatchObject({ kind: "file", stripped: null });
    expect(commentFingerprint("assets/a.png", { kind: "binary", base64: "AAEC" })).toMatchObject({ kind: "file", stripped: null });
    // The same bytes fingerprint alike whichever way the view holds them.
    expect(commentFingerprint("a.txt", { kind: "binary", base64: Buffer.from("hi").toString("base64") }).kind).toBe("file");
    expect(commentFingerprint("a.txt", { kind: "binary", base64: Buffer.from("hi").toString("base64") }))
      .toEqual({ ...commentFingerprint("a.txt", content("hi")), stripped: null });
  });

  it("decodes bytes the way a reviewed workspace does: UTF-8 is text, anything else binary, nothing absent", () => {
    expect(reviewFileContentOfBytes(null)).toEqual({ kind: "absent" });
    expect(reviewFileContentOfBytes(Buffer.from("-- c\n"))).toEqual({ kind: "text", text: "-- c\n" });
    expect(reviewFileContentOfBytes(Uint8Array.from([0xff, 0xfe, 0x00]))).toEqual({ kind: "binary", base64: "//4A" });
  });

  it("an unreadable path is never comment-only, not even against itself", () => {
    expect(fingerprintChangeClass("src/a.ts", { kind: "not-a-file" }, { kind: "not-a-file" }, DEFAULT_TEST_FILE_RULE)).toBe("code");
    expect(fingerprintChangeClass("src/a.ts", { kind: "absent" }, { kind: "absent" }, DEFAULT_TEST_FILE_RULE)).toBeNull();
  });

  it("property: over bytes, it agrees with the Change Class of the same files", () => {
    const path = fc.constantFrom("src/a.ts", "lua/a.lua", "src/a.test.ts", "docs/a.md", "a.py", "A.java");
    const body = fc.option(fc.constantFrom(
      "x = 1\n", "-- c\nx = 1\n", "// c\nx = 1;\n", "x = 1 --[[ c ]]\n", "/* c */ x = 1;\n", "s = '--'\n", "s = \"//\"\n", "x = 2\n",
    ), { nil: null });
    fc.assert(fc.property(path, body, body, (file, before, next) => {
      const viaBytes = classifyReviewChange(
        { files: [{ path: file, content: content(before) }], context: CONTEXT },
        { files: [{ path: file, content: content(next) }], context: CONTEXT },
        DEFAULT_TEST_FILE_RULE,
      );
      const viaFingerprints = fingerprintChangeClass(
        file, commentFingerprint(file, content(before)), commentFingerprint(file, content(next)), DEFAULT_TEST_FILE_RULE,
      );
      expect(viaBytes).toEqual(viaFingerprints === null ? { kind: "unchanged" } : { kind: "changed", classes: [viaFingerprints] });
    }));
  });

  it("parses a stored fingerprint exactly, refusing what no capture issues", () => {
    const stored = commentFingerprint("lua/a.lua", content("-- c\nx = 1\n"));
    expect(parseCommentFingerprint(JSON.parse(JSON.stringify(stored)), "f")).toEqual({ ok: true, value: stored });
    expect(parseCommentFingerprint({ kind: "absent" }, "f")).toEqual({ ok: true, value: { kind: "absent" } });
    expect(parseCommentFingerprint({ kind: "not-a-file" }, "f")).toEqual({ ok: true, value: { kind: "not-a-file" } });
    expect(parseCommentFingerprint({ kind: "file", sha256: "nope", stripped: null }, "f")).toMatchObject({ ok: false });
    expect(parseCommentFingerprint({ kind: "file", sha256: "a".repeat(64), stripped: null, extra: 1 }, "f")).toMatchObject({ ok: false });
    expect(parseCommentFingerprint({ kind: "other" }, "f")).toMatchObject({ ok: false });
  });
});

describe("reviewedScopeClass names what a whole reviewed scope holds", () => {
  const scopeClass = (...paths: string[]) => reviewedScopeClass({ paths, testFiles: DEFAULT_TEST_FILE_RULE });

  it("a scope of documents only is documents: the adr-writer-agent Task of loom#285", () => {
    expect(scopeClass("docs/adr/ADR-0001-a-decision.md")).toBe("documents");
    expect(scopeClass("README.md", "docs/guide.rst", "CHANGELOG.txt")).toBe("documents");
  });

  it("tests only, source only, source with docs, tests with docs, and config files all hold behaviour", () => {
    expect(scopeClass("src/a.test.ts")).toBe("behaviour");
    expect(scopeClass("src/a.ts")).toBe("behaviour");
    expect(scopeClass("src/a.ts", "docs/a.md")).toBe("behaviour");
    expect(scopeClass("src/a.test.ts", "docs/a.md")).toBe("behaviour");
    expect(scopeClass("package.json")).toBe("behaviour");
    expect(scopeClass("docs/a.md", ".github/workflows/ci.yml")).toBe("behaviour");
  });

  it("an empty scope proves nothing, so it holds behaviour", () => {
    expect(scopeClass()).toBe("behaviour");
  });

  it("property: a scope is documents exactly when it is non-empty and every file in it is a document", () => {
    const file = fc.constantFrom("docs/a.md", "b.txt", "c.rst", "src/a.ts", "src/a.test.ts", "x.json", "Makefile");
    fc.assert(fc.property(fc.array(file, { maxLength: 6 }), (paths) => {
      const documents = paths.length > 0 && paths.every((path) => reviewedFileClass(path, DEFAULT_TEST_FILE_RULE) === "doc");
      expect(scopeClass(...paths)).toBe(documents ? "documents" : "behaviour");
    }));
  });

  it("property: adding a source or test file to any scope makes it hold behaviour", () => {
    const file = fc.constantFrom("docs/a.md", "b.txt", "src/a.ts", "src/a.test.ts", "x.json");
    const behaviour = fc.constantFrom("src/b.ts", "src/b.test.ts", "config.yaml");
    fc.assert(fc.property(fc.array(file, { maxLength: 5 }), behaviour, (paths, added) => {
      expect(scopeClass(...paths, added)).toBe("behaviour");
    }));
  });
});
