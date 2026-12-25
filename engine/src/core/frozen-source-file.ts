/**
 * One frozen file of a reviewer's Context Packet: the entry the Wave and the
 * standalone frozen-source sections share. It is built from the exact bytes
 * and read back by re-proving them, so a section's writer, the citation check
 * and the fixtures cannot disagree about its shape.
 *
 * Pure leaf module: the caller hands it the bytes.
 */
import { sha256Bytes } from "./digest";
import type { DomainResult } from "./orchestration-contract";
import { hasExactPlainKeys, isRecord } from "./plain-record";

export type FrozenSourceFile =
  | Readonly<{ path: string; kind: "absent"; digest: null; byteLength: 0 }>
  | Readonly<{ path: string; kind: "text"; digest: string; byteLength: number; content: string }>
  | Readonly<{ path: string; kind: "binary"; digest: string; byteLength: number; contentBase64: string }>;

/** `bytes` as text when they are UTF-8, else null. A byte order mark is content: the text encodes back to the same bytes. */
export function exactUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** The entry of the file at `path` holding `bytes`, or of a file that does not exist when they are null. */
export function frozenSourceFile(path: string, bytes: Uint8Array | null): FrozenSourceFile {
  if (bytes === null) return Object.freeze({ path, kind: "absent", digest: null, byteLength: 0 });
  const content = exactUtf8(bytes);
  const proof = { digest: sha256Bytes(bytes), byteLength: bytes.byteLength };
  return content === null
    ? Object.freeze({ path, kind: "binary", ...proof, contentBase64: Buffer.from(bytes).toString("base64") })
    : Object.freeze({ path, kind: "text", ...proof, content });
}

/** A read entry beside the bytes it was proved to hold, null for an absent file. */
export type ProvedFrozenFile = Readonly<{ file: FrozenSourceFile; bytes: Uint8Array | null }>;

const CONTENT_KEYS = { text: "content", binary: "contentBase64" } as const;

/** An entry of a section's file list whose path is known to be one. */
export type FrozenFileEntry = Readonly<Record<string, unknown>> & Readonly<{ path: string }>;
const namesPath = (entry: unknown): entry is FrozenFileEntry =>
  isRecord(entry) && typeof entry.path === "string" && entry.path.trim() !== "";

/**
 * Read a section's file list, every entry with `read`, up to the first
 * refusal. No two entries name one path. `source` names the section in a refusal.
 */
export function parseFrozenFiles<F>(
  entries: readonly unknown[], source: string, read: (entry: FrozenFileEntry, index: number) => DomainResult<F, string>,
): DomainResult<readonly F[], string> {
  const files: F[] = [];
  const paths = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    if (!namesPath(entry) || paths.has(entry.path)) return { ok: false, error: `${source} file ${index} has an invalid or duplicate path` };
    paths.add(entry.path);
    const file = read(entry, index);
    if (!file.ok) return file;
    files.push(file.value);
  }
  return { ok: true, value: Object.freeze(files) };
}

/** Read one entry and re-prove its bytes against its digest and length. */
export function parseFrozenSourceFile(entry: FrozenFileEntry, index: number, source: string): DomainResult<ProvedFrozenFile, string> {
  const failed = (error: string): DomainResult<never, string> => ({ ok: false, error: `${source} ${error}` });
  const { path, kind, digest, byteLength } = entry;
  if (kind === "absent") {
    return hasExactPlainKeys(entry, ["path", "kind", "digest", "byteLength"]) && digest === null && byteLength === 0
      ? { ok: true, value: { file: frozenSourceFile(path, null), bytes: null } }
      : failed(`absent file ${index} is malformed`);
  }
  if (kind !== "text" && kind !== "binary") return failed(`file ${index} is malformed`);
  const contentKey = CONTENT_KEYS[kind];
  const content = entry[contentKey];
  if (!hasExactPlainKeys(entry, ["path", "kind", "digest", "byteLength", contentKey]) || typeof content !== "string" ||
      typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest) ||
      typeof byteLength !== "number" || !Number.isSafeInteger(byteLength) || byteLength < 0) {
    return failed(`file ${index} is malformed`);
  }
  const bytes = Buffer.from(content, kind === "text" ? "utf8" : "base64");
  if ((kind === "binary" && bytes.toString("base64") !== content) || bytes.byteLength !== byteLength || sha256Bytes(bytes) !== digest) {
    return failed(`file ${index} content differs from its digest or length`);
  }
  const file: FrozenSourceFile = kind === "text"
    ? Object.freeze({ path, kind, digest, byteLength, content })
    : Object.freeze({ path, kind, digest, byteLength, contentBase64: content });
  return { ok: true, value: { file, bytes } };
}
