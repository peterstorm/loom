/**
 * The patch of a Contract Revision (loom#259, ADR-0215): what a parsed patch
 * can change, and the exact bytes it makes of the frozen files. `unifiedDiff`
 * writes the patches, so the round trip is over another module's output.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FrozenPathDigest, FrozenPathObservation } from "../../src/core/acceptance-contract";
import { parseContractPatch, patchedTexts, planContractPatch, type ContractPatchRefusal } from "../../src/core/contract-patch";
import { artifactDigestOfBytes } from "../../src/core/digest";
import { unifiedDiff } from "../../src/core/unified-diff";
import { contentDigest } from "../fixtures/acceptance-fixtures";
import { value } from "../fixtures/parse-result";

const TYPES = "src/contract.ts";
const TEST = "tests/a.test.ts";
const FROZEN_PATHS = [TYPES, TEST];

const seen = (text: string): FrozenPathObservation => ({ kind: "digest", sha256: contentDigest(text), text });
const freezeOf = (files: Readonly<Record<string, string>>): readonly FrozenPathDigest[] =>
  Object.entries(files).map(([path, text]) => ({ path, sha256: contentDigest(text) }));

/** Plan `patch` over files frozen as `frozen` that hold `onDisk` now. */
function plan(patch: string, frozen: Readonly<Record<string, string>>, onDisk: Readonly<Record<string, string>> = frozen) {
  const parsed = parseContractPatch(patch, Object.keys(frozen));
  return parsed.ok ? planContractPatch(parsed.value, freezeOf(frozen), new Map(Object.entries(onDisk).map(([path, text]) => [path, seen(text)]))) : parsed;
}

const refusalOf = (result: Readonly<{ ok: true }> | Readonly<{ ok: false; error: ContractPatchRefusal }>): ContractPatchRefusal => {
  if (result.ok) throw new Error("expected a refusal");
  return result.error;
};

const parseRefusal = (patch: string) => refusalOf(parseContractPatch(patch, FROZEN_PATHS));

/** Texts of few distinct lines, so equal lines repeat; with and without a last newline, some with carriage returns. */
const text = fc.tuple(fc.array(fc.constantFrom("a", "b", "", "--- a/x", "+c", "@@", "d\r"), { maxLength: 14 }), fc.boolean())
  .map(([lines, newline]) => lines.join("\n") + (newline && lines.length > 0 ? "\n" : ""));
const edit = fc.tuple(text, text).filter(([before, after]) => before !== after);

describe("a patch turns the frozen bytes into the patched bytes, exactly", () => {
  it("over any two texts, and recognises a file it was already applied to", () => {
    fc.assert(fc.property(edit, ([before, after]) => {
      const patch = unifiedDiff(TYPES, before, after);
      expect(value(plan(patch, { [TYPES]: before }))).toEqual([{ path: TYPES, frozen: before, patched: after, holds: "frozen" }]);
      expect(value(plan(patch, { [TYPES]: before }, { [TYPES]: after }))).toEqual([{ path: TYPES, frozen: before, patched: after, holds: "patched" }]);
    }), { numRuns: 400 });
  });

  it("changes two files at once, one written and one not", () => {
    const frozen = { [TYPES]: "one\n", [TEST]: "red\n" };
    const patch = unifiedDiff(TEST, "red\n", "green\n") + unifiedDiff(TYPES, "one\n", "two\n");
    const files = value(plan(patch, frozen, { [TYPES]: "two\n", [TEST]: "red\n" }));
    expect(files.map(({ path, holds }) => [path, holds])).toEqual([[TYPES, "patched"], [TEST, "frozen"]]);
    expect([...patchedTexts(files)]).toEqual([[TYPES, "two\n"], [TEST, "green\n"]]);
  });

  it("leaves out a frozen file it does not change", () => {
    const files = value(plan(unifiedDiff(TYPES, "one\n", "two\n"), { [TYPES]: "one\n", [TEST]: "red\n" }));
    expect(files.map(({ path }) => path)).toEqual([TYPES]);
  });

  it("reads the lines Git and `diff` add around a file's own header", () => {
    const body = "@@ -1 +1 @@ export function f() {\n-one\n+two\n";
    for (const patch of [
      `diff --git a/${TYPES} b/${TYPES}\nindex 0123abc..4567def 100644\n--- a/${TYPES}\n+++ b/${TYPES}\n${body}`,
      `diff -u a/${TYPES} b/${TYPES}\n--- a/${TYPES}\t2026-12-28 10:00:00\n+++ b/${TYPES}\t2026-12-28 10:01:00\n${body}`,
      `index 0123abc..4567def\n--- a/${TYPES}\n+++ b/${TYPES}\n${body}`,
    ]) {
      expect(value(plan(patch, { [TYPES]: "one\n" }))).toMatchObject([{ patched: "two\n" }]);
    }
  });

  it("answers with the contract's own spelling of a path", () => {
    expect(value(plan(unifiedDiff(TYPES, "one\n", "two\n"), { [`./${TYPES}`]: "one\n" }))).toMatchObject([{ path: `./${TYPES}` }]);
  });
});

describe("a patch that changes anything but the text of a frozen file is refused while it is parsed", () => {
  it.each([
    ["a path the contract does not freeze", unifiedDiff("src/other.ts", "a\n", "b\n"), "'src/other.ts', which the contract does not freeze (it freezes 'src/contract.ts', 'tests/a.test.ts')"],
    ["a path that only leads to a frozen one", unifiedDiff("src/../src/contract.ts", "a\n", "b\n"), "which the contract does not freeze"],
    ["a created file", unifiedDiff(TYPES, null, "b\n"), "line 1 creates or deletes a file"],
    ["a deleted file", unifiedDiff(TYPES, "a\n", null), "line 2 creates or deletes a file"],
    ["another name on the other side", `--- a/${TYPES}\n+++ b/${TEST}\n@@ -1 +1 @@\n-a\n+b\n`, `renames '${TYPES}' to '${TEST}'`],
    ["a rename", `diff --git a/${TYPES} b/${TEST}\nsimilarity index 100%\nrename from ${TYPES}\nrename to ${TEST}\n`, "line 2 ('similarity index 100%') changes more than the text"],
    ["a mode change", `diff --git a/${TYPES} b/${TYPES}\nold mode 100644\nnew mode 100755\n`, "line 2 ('old mode 100644')"],
    ["a new file by its mode", `diff --git a/${TYPES} b/${TYPES}\nnew file mode 100644\n`, "line 2 ('new file mode 100644')"],
    ["a binary change", `diff --git a/${TYPES} b/${TYPES}\nBinary files a/${TYPES} and b/${TYPES} differ\n`, "line 2 ('Binary files"],
  ])("%s", (_label, patch, said) => {
    expect(parseRefusal(patch)).toEqual({ kind: "patch-outside-contract", message: expect.stringContaining(said) });
  });

  it("also when only its second file is outside", () => {
    expect(parseRefusal(unifiedDiff(TYPES, "a\n", "b\n") + unifiedDiff("src/other.ts", "a\n", "b\n")).kind).toBe("patch-outside-contract");
  });
});

describe("a malformed patch is refused with the line", () => {
  const HEAD = `--- a/${TYPES}\n+++ b/${TYPES}\n`;
  it.each([
    ["nothing", "", "the patch is empty"],
    ["prose", "please change it\n", "at line 1: expected '--- a/<path from the repository root>'"],
    ["no prefix", `--- ${TYPES}\n+++ ${TYPES}\n@@ -1 +1 @@\n-a\n+b\n`, "at line 1: expected '--- a/"],
    ["a quoted path", `--- "a/${TYPES}"\n`, "at line 1: expected '--- a/"],
    ["one header", `--- a/${TYPES}\n@@ -1 +1 @@\n-a\n+b\n`, "at line 2: expected '+++ b/"],
    ["no hunk", HEAD, "at line 3: expected a hunk header"],
    ["a hunk that ends early", `${HEAD}@@ -1,2 +1,2 @@\n a\n`, "at line 5: the hunk is shorter"],
    ["a line without its marker", `${HEAD}@@ -1,2 +1,2 @@\n a\nb\n`, "at line 5: the hunk is shorter"],
    ["more removed than counted", `${HEAD}@@ -1 +1,2 @@\n-a\n-b\n+c\n+d\n`, "at line 3: the hunk's lines do not add up"],
    ["more added than counted", `${HEAD}@@ -1,2 +1 @@\n+a\n+b\n-c\n-d\n`, "at line 3: the hunk's lines do not add up"],
    ["text after the last hunk", `${HEAD}@@ -1 +1 @@\n-a\n+b\n+c\n`, "at line 6: expected '--- a/"],
    ["a second hunk that is broken", `${HEAD}@@ -1 +1 @@\n-a\n+b\n@@ nonsense\n`, "at line 6: expected a hunk header"],
    ["the same file twice", unifiedDiff(TYPES, "a\n", "b\n") + unifiedDiff(TYPES, "b\n", "c\n"), `at line 6: '${TYPES}' is changed twice`],
  ])("%s", (_label, patch, said) => {
    expect(parseRefusal(patch)).toEqual({ kind: "patch-malformed", message: expect.stringContaining(said) });
  });
});

describe("a patch is measured against the freeze", () => {
  const TEN = "0\n1\n2\n3\n4\n5\n6\n7\n8\n9\n";
  const hunks = (...body: readonly string[]) => `--- a/${TYPES}\n+++ b/${TYPES}\n${body.join("\n")}\n`;

  it.each([
    ["other text at its line", hunks("@@ -2 +2 @@", "-x", "+y"), 1],
    ["its text one line further on", hunks("@@ -2 +2 @@", "-2", "+y"), 1],
    ["a line past the end", hunks("@@ -11 +11 @@", "-9", "+y"), 1],
    ["a result at another line than its header says", hunks("@@ -2 +3 @@", "-1", "+y"), 1],
    ["a second hunk above the first", hunks("@@ -5 +5 @@", "-4", "+y", "@@ -2 +2 @@", "-1", "+z"), 2],
    ["a last line without its newline in the middle", hunks("@@ -2 +2 @@", "-1", "+y", "\\ No newline at end of file"), 1],
  ])("and refused when a hunk names %s", (_label, patch, hunk) => {
    expect(refusalOf(plan(patch, { [TYPES]: TEN }))).toEqual({
      kind: "patch-does-not-fit", message: `hunk ${hunk} of '${TYPES}' does not fit the frozen bytes at the line it names`,
    });
  });

  it("refuses a file that holds neither its frozen nor its patched bytes", () => {
    const patch = unifiedDiff(TYPES, TEN, TEN.replace("4\n", "four\n"));
    for (const onDisk of [TEN.replace("9\n", "nine\n"), TEN.replace("4\n", "four\n").replace("9\n", "nine\n")]) {
      expect(refusalOf(plan(patch, { [TYPES]: TEN }, { [TYPES]: onDisk }))).toEqual({
        kind: "frozen-bytes-differ", message: expect.stringContaining(`'${TYPES}' holds neither its frozen bytes nor what this patch makes of them`),
      });
    }
  });

  it("refuses a frozen file the patch leaves alone and that has changed", () => {
    const frozen = { [TYPES]: "one\n", [TEST]: "red\n" };
    expect(refusalOf(plan(unifiedDiff(TYPES, "one\n", "two\n"), frozen, { ...frozen, [TEST]: "edited\n" }))).toEqual({
      kind: "frozen-bytes-differ", message: expect.stringContaining(`'${TEST}' no longer holds its frozen bytes, and the patch does not change it`),
    });
  });

  it("refuses a frozen file nobody could read, with the reason", () => {
    const patch = value(parseContractPatch(unifiedDiff(TYPES, "one\n", "two\n"), [TYPES]));
    const freeze = freezeOf({ [TYPES]: "one\n" });
    expect(refusalOf(planContractPatch(patch, freeze, new Map([[TYPES, { kind: "unreadable", reason: "a symbolic link" }]]))))
      .toEqual({ kind: "frozen-bytes-differ", message: `frozen path '${TYPES}' cannot be read (a symbolic link)` });
    expect(refusalOf(planContractPatch(patch, freeze, new Map())).message).toContain("(not observed)");
  });

  it("refuses a file whose bytes are not UTF-8 text, however its decoded text reads", () => {
    const bytes = Buffer.from([0x6f, 0xff, 0x0a]);
    const patch = value(parseContractPatch(unifiedDiff(TYPES, bytes.toString("utf8"), "two\n"), [TYPES]));
    const sha256 = artifactDigestOfBytes(bytes);
    expect(refusalOf(planContractPatch(patch, [{ path: TYPES, sha256 }], new Map([[TYPES, { kind: "digest", sha256, text: bytes.toString("utf8") }]]))).kind)
      .toBe("frozen-bytes-differ");
  });
});
