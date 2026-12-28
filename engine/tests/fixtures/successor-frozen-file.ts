import { sha256Bytes } from "../../src/core/digest";
import type { SuccessorFrozenFile } from "../../src/core/standalone-frozen-source";

/** The successor form of the file at `path`: base64 with its mode, whatever its bytes, or absent when they are null. */
export const successorFrozenFile = (path: string, bytes: Uint8Array | null, mode: "100644" | "100755" = "100644"): SuccessorFrozenFile => bytes === null
  ? { path, kind: "absent", digest: null, byteLength: 0 }
  : { path, kind: "binary", digest: sha256Bytes(bytes), byteLength: bytes.byteLength, contentBase64: Buffer.from(bytes).toString("base64"), mode };
