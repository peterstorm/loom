/**
 * The two reader command lines: what each reads, and whose fault a mistyped one is (ADR-0187, loom#511).
 */
import { describe, expect, it } from "vitest";
import { parseContextReaderArguments, parseContextSectionArguments } from "../../src/core/context-reader-arguments";
import { FROZEN_DIFF_PAGE_UNITS } from "../../src/core/standalone-read-coverage";
import { refusal, value } from "../fixtures/parse-result";

const DIGEST = "d".repeat(64);
const FLAGS = "only --packet, --request, --digest, --role, --skill, --purpose, --section, --file, --diff, --offset, --limit, --archive, --archive-purpose";
const PAGE = "offset must be nonnegative; limit must be 1..4096";
const pathOf = (digest: string) => `/run/contexts/${digest}.json`;

describe("whose fault a mistyped command is", () => {
  const issued = ["--packet", pathOf(DIGEST)];
  const refused = (...args: readonly string[]) => refusal(parseContextReaderArguments(args));

  it("reads the short command an issued task carries", () => {
    expect(value(parseContextReaderArguments(issued))).toEqual({ path: pathOf(DIGEST), expected: { from: "file-name", digest: DIGEST },
      purpose: "v1-v2", selection: { kind: "index", offset: 0, limit: 4096 }, archive: null });
    expect(value(parseContextSectionArguments([...issued, "--section", "brief"]))).toEqual({ path: pathOf(DIGEST),
      expected: { from: "file-name", digest: DIGEST }, label: "brief" });
    // The issued order, and the order of a command issued before loom#511.
    for (const command of [["--purpose", "standalone-successor", ...issued], [...issued, "--purpose", "standalone-successor"]]) {
      expect(value(parseContextReaderArguments([...command, "--file", "a.ts"])))
        .toMatchObject({ purpose: "standalone-successor", selection: { kind: "file", path: "a.ts" } });
    }
  });

  it.each([
    ["a space inside the path", ["--packet", "/run/con", `texts/${DIGEST}.json`], "command",
      `"texts/${DIGEST}.json" stands where a flag belongs; a space or line break may have split the argument before it`],
    ["a space inside an appended path", [...issued, "--file", "my", "file.ts"], "selection",
      '"file.ts" stands where a flag belongs; a space or line break may have split the argument before it'],
    ["a word appended right after the issued command", [...issued, "notes"], "selection",
      '"notes" stands where a flag belongs; a space or line break may have split the argument before it'],
    ["a flag with one dash appended right after the issued command", [...issued, "-section", "x"], "selection",
      '"-section" stands where a flag belongs; a space or line break may have split the argument before it'],
    ["a misspelled purpose flag of a successor's command", ["--purpos", "standalone-successor", ...issued], "command", `the reader has no flag --purpos, ${FLAGS}`],
    ["a purpose split by a space", ["--purpose", "standalone-", "successor", ...issued], "command",
      '"successor" stands where a flag belongs; a space or line break may have split the argument before it'],
    ["a word after a command that spells its digest out", ["--packet", "/p.json", "--digest", "d", "notes"], "selection",
      '"notes" stands where a flag belongs; a space or line break may have split the argument before it'],
    ["a misspelled flag of the copied part", ["--paket", pathOf(DIGEST)], "command", `the reader has no flag --paket, ${FLAGS}`],
    ["a misspelled flag appended right after the issued command", [...issued, "--sections", "x"], "selection",
      `the reader has no flag --sections, ${FLAGS}`],
    ["a misspelled flag appended after another one", [...issued, "--offset", "0", "--sections", "x"], "selection",
      `the reader has no flag --sections, ${FLAGS}`],
    ["the packet named twice", [...issued, ...issued], "command", "reader argument --packet is given twice"],
    ["an offset given twice", [...issued, "--offset", "0", "--offset", "1"], "selection", "reader argument --offset is given twice"],
    ["a flag with no value", ["--packet"], "command", "reader argument --packet has no value"],
    ["a flag with an empty value", [...issued, "--section", ""], "selection", "reader argument --section has no value"],
    ["a foreign purpose", [...issued, "--purpose", "v9"], "command", "--purpose v9 is not a reader purpose"],
    ["two selections", [...issued, "--file", "a", "--diff", "a"], "selection", "select a section OR a source file OR a frozen diff"],
    ["a flag where a value belongs", [...issued, "--section", "--offset", "4"], "selection",
      "reader argument --section requires a value; --offset looks like another flag"],
    ["a path that names no packet", ["--packet", "/p.json"], "command",
      `--packet must end in the packet's 64-character digest and ".json", not "p.json" (6 characters)`],
    ["a limit past the page", [...issued, "--limit", "4097"], "selection", PAGE],
    ["an empty page", [...issued, "--limit", "0"], "selection", PAGE],
    ["an offset that is no count", [...issued, "--offset", "-1"], "selection", PAGE],
    ["a limit that is no count", [...issued, "--limit", "1e3"], "selection", PAGE],
    ["an offset too large to count", [...issued, "--offset", "9007199254740992"], "selection", PAGE],
  ] as const)("%s", (_name, args, fault, message) => {
    expect(refused(...args)).toEqual({ fault, message });
  });
});

describe("the page a command selects", () => {
  it.each([
    ["the index", [], { kind: "index", offset: 0, limit: 4096 }],
    ["a section", ["--section", "notes"], { kind: "section", label: "notes", offset: 0, limit: 4096 }],
    ["a source file from an offset", ["--file", "a.ts", "--offset", "10", "--limit", "20"], { kind: "file", path: "a.ts", offset: 10, limit: 20 }],
    ["a frozen diff, whose page is larger", ["--diff", "a.ts"], { kind: "diff", path: "a.ts", offset: 0, limit: FROZEN_DIFF_PAGE_UNITS }],
  ])("is %s", (_name, args, selection) => {
    expect(value(parseContextReaderArguments(["--packet", pathOf(DIGEST), ...args])).selection).toEqual(selection);
  });
});

describe("the predecessor a command selects", () => {
  const issued = ["--purpose", "standalone-successor", "--packet", pathOf(DIGEST)];
  const LABEL = "predecessor-context:code-reviewer";
  const UNPAIRED = "archive requires exact label and explicit --archive-purpose v1-v2 or standalone-successor";

  it("is its label with an explicit purpose, in either order, beside a page selection", () => {
    for (const purpose of ["v1-v2", "standalone-successor"]) {
      for (const args of [["--archive", LABEL, "--archive-purpose", purpose], ["--archive-purpose", purpose, "--archive", LABEL]]) {
        expect(value(parseContextReaderArguments([...issued, ...args, "--file", "a.ts"])))
          .toMatchObject({ archive: { label: LABEL, purpose }, selection: { kind: "file", path: "a.ts" } });
      }
    }
  });

  it.each([
    ["an archive without a value", ["--archive"], "reader argument --archive has no value"],
    ["a flag where the label belongs", ["--archive", "--archive-purpose", "v1-v2"],
      "reader argument --archive requires a value; --archive-purpose looks like another flag"],
    ["two archives", ["--archive", "a", "--archive", "b"], "reader argument --archive is given twice"],
    ["two purposes", ["--archive-purpose", "v1-v2", "--archive-purpose", "v1-v2"], "reader argument --archive-purpose is given twice"],
    ["an archive without its purpose", ["--archive", LABEL], UNPAIRED],
    ["a purpose without its archive", ["--archive-purpose", "v1-v2"], UNPAIRED],
    ["a purpose no decoder has", ["--archive", LABEL, "--archive-purpose", "v3"], UNPAIRED],
  ])("refuses %s as the selection's fault", (_name, args, message) => {
    expect(refusal(parseContextReaderArguments([...issued, ...args]))).toEqual({ fault: "selection", message });
  });
});

describe("whole-section reader arguments", () => {
  const args = ["--packet", "/run/contexts/p.json", "--digest", "a".repeat(64), "--section", "wave-review-authority"];

  it("reads each flag's value in any order, at its first occurrence", () => {
    const expected = { ok: true, value: { path: "/run/contexts/p.json", expected: { from: "flag", digest: "a".repeat(64) }, label: "wave-review-authority" } };
    expect(parseContextSectionArguments(args)).toEqual(expected);
    expect(parseContextSectionArguments([...args.slice(4), ...args.slice(0, 4)])).toEqual(expected);
    expect(parseContextSectionArguments([...args, "--section", "other"])).toEqual(expected);
  });

  it("refuses an absent, empty or flag-shaped value, and a relative packet path", () => {
    expect(parseContextSectionArguments(args.slice(2))).toEqual({ ok: false, error: { fault: "command", message: "--packet has no value" } });
    // A digest that was meant to be checked is never ignored in favour of the one in the file name.
    for (const digest of [["--digest", ""], ["--digest", "--section", "s"], ["--digest"]]) {
      expect(parseContextSectionArguments(["--section", "s", "--packet", pathOf(DIGEST), ...digest]))
        .toEqual({ ok: false, error: { fault: "command", message: "--digest has no value" } });
    }
    expect(parseContextSectionArguments(["--packet", pathOf(DIGEST)])).toEqual({ ok: false, error: { fault: "selection", message: "--section has no value" } });
    expect(parseContextSectionArguments(["--packet", "/p.json", "--digest", "d", "--section", "--packet"])).toEqual({ ok: false, error: { fault: "selection", message: "--section has no value" } });
    expect(parseContextSectionArguments(["--packet", "contexts/p.json", "--digest", "d", "--section", "s"])).toEqual({ ok: false, error: { fault: "command", message: '--packet must be an absolute path, not "contexts/p.json"' } });
  });
});
