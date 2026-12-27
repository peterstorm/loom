/**
 * The frozen-source sections of a reviewer packet, written and read by one
 * codec each: what the standalone and the Wave section say of a file is the
 * exact bytes that were frozen, and a section edited after it was written is
 * refused, never read as less.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { sha256Bytes } from "../../src/core/digest";
import { frozenSourceFile, type FrozenSourceFile } from "../../src/core/frozen-source-file";
import {
  parseStandaloneFrozenSource, renderStandaloneFrozenSource, renderSuccessorFrozenSource, type SuccessorFrozenFile,
} from "../../src/core/standalone-frozen-source";
import { parseWaveFrozenSource, waveFrozenSource } from "../../src/core/wave-frozen-source";
import { value } from "../fixtures/parse-result";
import { observedWorkspace } from "../fixtures/reviewed-workspace";

const HEAD = "a".repeat(40);
const BOM = Uint8Array.from([0xef, 0xbb, 0xbf]);
const decoded = (text: string): unknown => JSON.parse(text);

const text = fc.string({ unit: "binary", maxLength: 40 }).map((content) => new Uint8Array(Buffer.from(content, "utf8")));
/** A file's bytes: any text, text behind a byte order mark, any bytes at all, or no file. */
const fileBytes = fc.oneof(text, text.map((bytes) => Uint8Array.from([...BOM, ...bytes])), fc.uint8Array({ maxLength: 40 }), fc.constant(null));
const frozenBytes = fc.dictionary(fc.stringMatching(/^[a-z]{1,6}\.ts$/), fileBytes, { maxKeys: 5 })
  .map((files) => Object.entries(files).sort(([left], [right]) => left < right ? -1 : 1).map(([path, bytes]) => ({ path, bytes })));

function bytesOf(file: FrozenSourceFile): Uint8Array | null {
  switch (file.kind) {
    case "absent": return null;
    case "text": return new Uint8Array(Buffer.from(file.content, "utf8"));
    case "binary": return new Uint8Array(Buffer.from(file.contentBase64, "base64"));
  }
}

/** The successor form of a file: base64 with its mode, whatever its bytes. */
const successorFile = (path: string, bytes: Uint8Array | null): SuccessorFrozenFile => bytes === null
  ? { path, kind: "absent", digest: null, byteLength: 0 }
  : { path, kind: "binary", digest: sha256Bytes(bytes), byteLength: bytes.byteLength, contentBase64: Buffer.from(bytes).toString("base64"), mode: "100755" };

describe("the frozen-source codecs", () => {
  it("property: an entry holds its exact bytes, a byte order mark included, beside their digest and length", () => {
    fc.assert(fc.property(fileBytes, (bytes) => {
      const file = frozenSourceFile("a.ts", bytes);
      expect(bytesOf(file)).toEqual(bytes);
      expect(file).toMatchObject({ digest: bytes === null ? null : sha256Bytes(bytes), byteLength: bytes?.byteLength ?? 0 });
    }));
  });

  it("keeps a byte order mark as content, and only bytes that are not UTF-8 as base64", () => {
    expect(frozenSourceFile("a.ts", Uint8Array.from([...BOM, 0x78]))).toMatchObject({ kind: "text", content: "\ufeffx", byteLength: 4 });
    expect(frozenSourceFile("a.ts", Uint8Array.from([0xff]))).toMatchObject({ kind: "binary", contentBase64: "/w==" });
  });

  it("property: the independent, the successor and the Wave section each read back as what they were written from", () => {
    fc.assert(fc.property(frozenBytes, (frozen) => {
      const files = frozen.map(({ path, bytes }) => frozenSourceFile(path, bytes));
      expect(value(parseStandaloneFrozenSource(decoded(renderStandaloneFrozenSource(HEAD, files))))).toEqual({ schemaVersion: 1, headRevision: HEAD, files });

      const successor = frozen.map(({ path, bytes }) => successorFile(path, bytes));
      expect(value(parseStandaloneFrozenSource(decoded(renderSuccessorFrozenSource(HEAD, successor)))))
        .toEqual({ schemaVersion: 2, headRevision: HEAD, files: successor });

      const wave = waveFrozenSource(observedWorkspace("T1", frozen.map(({ path }) => path), frozen));
      expect(wave.files).toEqual(files);
      expect(value(parseWaveFrozenSource(decoded(JSON.stringify(wave))))).toEqual(wave);
    }));
  });

  const file = frozenSourceFile("a.ts", Buffer.from("one\n"));
  const executable = successorFile("a.ts", Buffer.from("one\n"));
  it.each<[string, unknown, string]>([
    ["another version", { schemaVersion: 3, headRevision: HEAD, files: [] }, "has an unsupported schema version"],
    ["a field the section does not have", { schemaVersion: 1, headRevision: HEAD, files: [], note: "x" }, "has an invalid schema"],
    ["no head revision", { schemaVersion: 1, headRevision: " ", files: [] }, "has an invalid schema"],
    ["one path twice", { schemaVersion: 1, headRevision: HEAD, files: [file, file] }, "file 1 has an invalid or duplicate path"],
    ["content its digest does not name", { schemaVersion: 1, headRevision: HEAD, files: [{ ...file, content: "two\n" }] },
      "file 0 content differs from its digest or length"],
    ["an absent file with content", { schemaVersion: 1, headRevision: HEAD, files: [{ path: "a.ts", kind: "absent", digest: null, byteLength: 0, content: "" }] },
      "absent file 0 is malformed"],
    ["a file mode in an independent review", { schemaVersion: 1, headRevision: HEAD, files: [executable] }, "file 0 is malformed"],
    ["a successor file without its mode", { schemaVersion: 2, headRevision: HEAD, files: [{ ...executable, mode: undefined }] }, "file 0 is malformed"],
    ["a successor file its digest does not name", { schemaVersion: 2, headRevision: HEAD, files: [{ ...executable, contentBase64: "dHdvCg==" }] },
      "file 0 content differs from its digest or length"],
    ["a successor file kept as text", { schemaVersion: 2, headRevision: HEAD, files: [{ ...file, mode: "100644" }] }, "file 0 is malformed"],
  ])("refuses a standalone section with %s", (_name, raw, error) => {
    expect(parseStandaloneFrozenSource(raw)).toEqual({ ok: false, error: `standalone-frozen-source ${error}` });
  });

  // Each entry is the good one with a single fact wrong, so no check stands only behind another.
  const asBase64 = frozenSourceFile("a.ts", Uint8Array.from([0xff]));
  it.each<[string, unknown, string]>([
    ["is nothing", null, "has an invalid or duplicate path"],
    ["names its path with a number", { ...file, path: 5 }, "has an invalid or duplicate path"],
    ["names a blank path", { ...file, path: " " }, "has an invalid or duplicate path"],
    ["is of a kind no file has", { ...asBase64, kind: "link" }, "is malformed"],
    ["has a field no file has", { ...file, note: "x" }, "is malformed"],
    ["has content that is not text", { ...file, content: 1 }, "is malformed"],
    ["has a digest that is not text", { ...file, digest: 7 }, "is malformed"],
    ["has a digest that is not SHA-256", { ...file, digest: "abc" }, "is malformed"],
    ["has a length that is not a number", { ...file, byteLength: "4" }, "is malformed"],
    ["has a fractional length", { ...file, byteLength: 1.5 }, "is malformed"],
    ["has a negative length", { ...file, byteLength: -1 }, "is malformed"],
    ["has another length", { ...file, byteLength: 5 }, "content differs from its digest or length"],
    ["has base64 no encoder writes", { ...asBase64, contentBase64: "/w" },
      "content differs from its digest or length"],
  ])("refuses a file entry that %s", (_name, entry, error) => {
    expect(parseStandaloneFrozenSource({ schemaVersion: 1, headRevision: HEAD, files: [entry] }))
      .toEqual({ ok: false, error: `standalone-frozen-source file 0 ${error}` });
  });
});
