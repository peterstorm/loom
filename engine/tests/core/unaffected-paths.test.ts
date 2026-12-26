/** The `unaffectedBy` grammar of a manifest check (ADR-0191), from the declaration to the frozen authority. */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isUnaffectedBy, parseUnaffectedBy } from "../../src/core/unaffected-paths";
import { completionCheckDigest } from "../../src/core/completion-suite";
import { parseFrozenVerificationManifest, parseVerificationManifest } from "../../src/core/verification-manifest";
import { frozenDocument, sourceRefusal, storedManifest } from "../fixtures/manifest-documents";
import { present, value } from "../fixtures/parse-result";

const declared = (...entries: string[]) => value(parseUnaffectedBy(entries, "unaffectedBy"));

describe("which paths a declaration names", () => {
  it.each([
    ["docs", "docs/guide.md", true],
    ["docs", "docs", true],
    ["docs", "docs-site/index.ts", false],
    ["docs", "src/docs/guide.md", false],
    ["README.md", "README.md", true],
    ["*.md", "README.md", true],
    ["*.md", "src/deep/notes.md", true],
    ["*.md", "src/readmd", false],
    ["*.test.ts", "src/a.test.ts", true],
    ["*.test.ts", "src/a.ts", false],
  ])("%s and %s: %s", (entry, path, expected) => {
    expect(isUnaffectedBy(declared(entry), path)).toBe(expected);
  });

  it("names a path when any entry does, in whatever order they stand", () => {
    const entries = ["docs", "*.md", "tools/dev"];
    fc.assert(fc.property(fc.shuffledSubarray(entries, { minLength: 1 }), fc.constantFrom("docs/a.ts", "src/a.md", "tools/dev/x", "src/a.ts"), (some, path) => {
      expect(isUnaffectedBy(declared(...some), path)).toBe(some.some((entry) => isUnaffectedBy(declared(entry), path)));
    }));
  });
});

describe("parsing a declaration", () => {
  const ENTRY = "unaffectedBy[0] must be a repository-relative path or *.<suffix>";
  it.each([
    ["no list", "docs", "unaffectedBy must be a non-empty array"],
    ["an empty list", [], "unaffectedBy must be a non-empty array"],
    ["a repeated entry", ["docs", "docs"], "unaffectedBy repeats an entry"],
    ["a number", [1], ENTRY],
    ["the whole repository", ["."], ENTRY],
    ["every file", ["*"], ENTRY],
    ["a bare dot suffix", ["*."], ENTRY],
    ["a glob over directories", ["src/*.md"], ENTRY],
    ["a suffix with a directory", ["*.d/x"], ENTRY],
    ["a second star", ["*.*"], ENTRY],
    ["an absolute path", ["/docs"], ENTRY],
    ["a trailing slash", ["docs/"], ENTRY],
    ["a way out", ["../docs"], ENTRY],
  ])("refuses %s", (_label, raw, error) => {
    expect(parseUnaffectedBy(raw, "unaffectedBy")).toEqual({ ok: false, error: [error] });
  });
});

describe("the key in the verification manifest", () => {
  const CHECK = {
    id: "project:verify", scope: "wave", executable: "npm", args: ["test"], cwd: ".", timeoutMs: 1000, report: { kind: "not-required" },
  };
  const withKey = (unaffectedBy: unknown) => ({ checks: [{ ...CHECK, unaffectedBy }] });

  it("is frozen with the check, survives the State File, and changes the manifest's and the check's digest", () => {
    const plain = frozenDocument({ checks: [CHECK] });
    const keyed = frozenDocument(withKey(["docs", "*.md"]));
    const check = present("the frozen check", keyed.projectChecks[0]);
    expect(check.unaffectedBy).toEqual(["docs", "*.md"]);
    expect(value(parseFrozenVerificationManifest(storedManifest(keyed)))).toEqual(keyed);
    expect(keyed.manifestDigest).not.toBe(frozenDocument(withKey(["docs"])).manifestDigest);
    expect(completionCheckDigest(check)).not.toBe(completionCheckDigest(present("the plain check", plain.projectChecks[0])));
    expect(plain.projectChecks[0]).not.toHaveProperty("unaffectedBy");
  });

  it("is covered by the frozen digest", () => {
    const stored = storedManifest(frozenDocument(withKey(["docs"])));
    const widened = { ...stored, projectChecks: (stored.projectChecks as object[]).map((check) => ({ ...check, unaffectedBy: ["src"] })) };
    expect(parseFrozenVerificationManifest(widened)).toMatchObject({
      error: { errors: ["frozenVerificationManifest.manifestDigest does not match its canonical authority"] },
    });
  });

  it("is refused when malformed, and in a schema-1 manifest", () => {
    expect(sourceRefusal(withKey([]))).toEqual(["verificationManifest.checks[0].unaffectedBy must be a non-empty array"]);
    expect(sourceRefusal(withKey(["/docs"]))).toEqual(["verificationManifest.checks[0].unaffectedBy[0] must be a repository-relative path or *.<suffix>"]);
    const old = parseVerificationManifest({ schemaVersion: 1, kind: "loom-verification-manifest", ...withKey(["docs"]) });
    expect(old.ok ? [] : old.error.errors.join("; ")).toContain("unaffectedBy");
  });
});
