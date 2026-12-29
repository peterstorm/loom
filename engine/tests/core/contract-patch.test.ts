/**
 * The patch of a Contract Revision (loom#259, ADR-0215): what a parsed patch
 * can change, and the exact bytes it makes of the frozen files. `unifiedDiff`
 * writes the patches, so the round trip is over another module's output.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FrozenPathDigest } from "../../src/core/acceptance-contract";
import { parseContractPatch, patchedTexts, planContractPatch, type ContractPatchRefusal } from "../../src/core/contract-patch";
import { artifactDigestOfBytes } from "../../src/core/digest";
import { unifiedDiff } from "../../src/core/unified-diff";
import { contentDigest, seen } from "../fixtures/acceptance-fixtures";
import { value } from "../fixtures/parse-result";

const TYPES = "src/contract.ts";
const TEST = "tests/a.test.ts";
const FROZEN_PATHS = [TYPES, TEST];

const freezeOf = (files: Readonly<Record<string, string>>): readonly FrozenPathDigest[] =>
  Object.entries(files).map(([path, text]) => ({ path, sha256: contentDigest(text) }));

/** Plan `patch` over files frozen as `frozen` that hold `onDisk` now. */
function plan(patch: string, frozen: Readonly<Record<string, string>>, onDisk: Readonly<Record<string, string>> = frozen) {
  const parsed = parseContractPatch(patch, Object.keys(frozen));
  return parsed.ok ? planContractPatch(parsed.value, freezeOf(frozen), new Map(Object.entries(onDisk).map(([path, text]) => [path, seen(contentDigest(text), text)]))) : parsed;
}

/** A patch of the types file with these hunk lines. */
const hunks = (...body: readonly string[]) => `--- a/${TYPES}\n+++ b/${TYPES}\n${body.join("\n")}\n`;
const numbered = (count: number): readonly string[] => Array.from({ length: count }, (_, index) => `line ${index + 1}\n`);

const refusalOf = (result: Readonly<{ ok: true }> | Readonly<{ ok: false; error: ContractPatchRefusal }>): ContractPatchRefusal => {
  if (result.ok) throw new Error("expected a refusal");
  return result.error;
};

const parseRefusal = (patch: string) => refusalOf(parseContractPatch(patch, FROZEN_PATHS));

/** Texts of few distinct lines, so equal lines repeat; with and without a last newline, some with carriage returns. */
const text = fc.tuple(fc.array(fc.constantFrom("a", "b", "", "--- a/x", "+c", "@@", "d\r"), { maxLength: 14 }), fc.boolean())
  .map(([lines, newline]) => lines.join("\n") + (newline && lines.length > 0 ? "\n" : ""));
const edit = fc.tuple(text, text).filter(([before, after]) => before !== after);

/** A long text of distinct lines and local edits of it, so that a patch has several hunks and no line repeats. */
const localEdits = fc.array(
  fc.oneof({ weight: 9, arbitrary: fc.constant("keep") }, { weight: 1, arbitrary: fc.constantFrom("drop", "change", "insert") }),
  { minLength: 1, maxLength: 60 },
).map((steps) => {
  const before = numbered(steps.length);
  const after = before.flatMap((line, index) => {
    if (steps[index] === "drop") return [];
    if (steps[index] === "change") return [`changed ${line}`];
    return steps[index] === "insert" ? [line, `after ${line}`] : [line];
  });
  return [before.join(""), after.join("")] as const;
}).filter(([before, after]) => before !== after);

describe("a patch turns the frozen bytes into the patched bytes, exactly", () => {
  it("over local edits of a text whose lines are distinct, and recognises a file it was already applied to", () => {
    fc.assert(fc.property(localEdits, ([before, after]) => {
      const patch = unifiedDiff(TYPES, before, after);
      expect(value(plan(patch, { [TYPES]: before }))).toEqual([{ path: TYPES, frozen: before, patched: after, holds: "frozen" }]);
      expect(value(plan(patch, { [TYPES]: before }, { [TYPES]: after }))).toEqual([{ path: TYPES, frozen: before, patched: after, holds: "patched" }]);
    }), { numRuns: 300 });
  });

  it("over texts whose lines repeat, or refuses because its place there is not certain", () => {
    fc.assert(fc.property(edit, ([before, after]) => {
      const patch = unifiedDiff(TYPES, before, after);
      const planned = plan(patch, { [TYPES]: before });
      if (planned.ok) expect(planned.value).toEqual([{ path: TYPES, frozen: before, patched: after, holds: "frozen" }]);
      else expect(planned.error.kind).toBe("patch-already-in-place");
      expect(value(plan(patch, { [TYPES]: before }, { [TYPES]: after }))).toEqual([{ path: TYPES, frozen: before, patched: after, holds: "patched" }]);
    }), { numRuns: 400 });
  });

  it("never changes its own result a second time", () => {
    fc.assert(fc.property(fc.oneof(edit, localEdits), ([before, after]) => {
      expect(refusalOf(plan(unifiedDiff(TYPES, before, after), { [TYPES]: after })).kind).toBe("patch-already-in-place");
    }), { numRuns: 400 });
  });

  it("in two hunks, the first of which moves the lines of the second", () => {
    const lines = numbered(20);
    const patch = hunks(
      "@@ -2,6 +2,8 @@", " line 2", " line 3", " line 4", "+new a", "+new b", " line 5", " line 6", " line 7",
      "@@ -12,7 +14,7 @@", " line 12", " line 13", " line 14", "-line 15", "+changed", " line 16", " line 17", " line 18",
    );
    const patched = [...lines.slice(0, 4), "new a\n", "new b\n", ...lines.slice(4, 14), "changed\n", ...lines.slice(15)].join("");
    const frozen = { [TYPES]: lines.join("") };
    expect(value(plan(patch, frozen))).toEqual([{ path: TYPES, frozen: frozen[TYPES], patched, holds: "frozen" }]);
    expect(value(plan(patch, frozen, { [TYPES]: patched }))).toMatchObject([{ frozen: frozen[TYPES], holds: "patched" }]);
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

  it.each([
    ["other text at its line", hunks("@@ -2,3 +2,3 @@", " 1", "-x", "+y", " 3"), 1],
    ["its text one line further on", hunks("@@ -2,3 +2,3 @@", " 2", "-3", "+y", " 4"), 1],
    ["a line past the end", hunks("@@ -10,2 +10,2 @@", " 9", "-10", "+y"), 1],
    ["a result at another line than its header says", hunks("@@ -2,3 +3,3 @@", " 1", "-2", "+y", " 3"), 1],
    ["a second hunk above the first", hunks("@@ -5,3 +5,3 @@", " 4", "-5", "+y", " 6", "@@ -2,3 +2,3 @@", " 1", "-2", "+z", " 3"), 2],
    ["a last line without its newline in the middle", hunks("@@ -9,2 +9,2 @@", " 8", "-9", "+y", "\\ No newline at end of file", "@@ -11,0 +11,1 @@", "+z"), 2],
    ["less context after its change than before it, away from the end", hunks("@@ -2,2 +2,3 @@", " 1", " 2", "+y"), 1],
    ["less context before its change than after it, away from the start", hunks("@@ -3,2 +3,3 @@", "+y", " 2", " 3"), 1],
    ["one line of context before its change and two after it, away from the start", hunks("@@ -3,3 +3,4 @@", " 2", "+y", " 3", " 4"), 1],
    ["no context, away from either end", hunks("@@ -3 +3 @@", "-2", "+y"), 1],
  ])("and refused when a hunk names %s", (_label, patch, hunk) => {
    expect(refusalOf(plan(patch, { [TYPES]: TEN }))).toEqual({
      kind: "patch-does-not-fit",
      message: `hunk ${hunk} of '${TYPES}' does not fit the frozen bytes at the line it names; make the patch from the files as they are, with context lines`,
    });
  });

  it.each([
    ["appends at the end", hunks("@@ -8,3 +8,4 @@", " 7", " 8", " 9", "+ten"), `${TEN}ten\n`],
    ["inserts at the start", hunks("@@ -1,3 +1,4 @@", "+first", " 0", " 1", " 2"), `first\n${TEN}`],
  ])("and fits where its context stops because the file does: %s, once", (_label, patch, patched) => {
    expect(value(plan(patch, { [TYPES]: TEN }))).toMatchObject([{ patched, holds: "frozen" }]);
    expect(value(plan(patch, { [TYPES]: TEN }, { [TYPES]: patched }))).toMatchObject([{ frozen: TEN, holds: "patched" }]);
    expect(refusalOf(plan(patch, { [TYPES]: patched }))).toEqual({
      kind: "patch-already-in-place", message: expect.stringContaining(`'${TYPES}' already reads as this patch leaves it, at the lines the patch names`),
    });
  });

  it("refuses a hunk that fits both ways among repeating lines, since nothing says whether it was applied", () => {
    const repeating = "a\nb\n".repeat(8);
    const patch = hunks("@@ -5,6 +5,8 @@", " a", " b", " a", "+b", "+a", " b", " a", " b");
    expect(refusalOf(plan(patch, { [TYPES]: repeating })).kind).toBe("patch-already-in-place");
  });

  it("refuses an edit of a path it is given no freeze for, instead of dropping it", () => {
    const patch = value(parseContractPatch(unifiedDiff(TEST, "red\n", "green\n"), FROZEN_PATHS));
    expect(refusalOf(planContractPatch(patch, freezeOf({ [TYPES]: "one\n" }), new Map([[TYPES, seen(contentDigest("one\n"), "one\n")]])))).toEqual({
      kind: "patch-outside-contract", message: `the patch changes '${TEST}', which is not among the frozen paths it is applied to`,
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
