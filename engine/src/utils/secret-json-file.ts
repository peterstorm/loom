/**
 * Imperative shell: reads one of Pi's JSON config files that hold provider
 * keys (`models.json`, `auth.json`). Its errors name the file and what went
 * wrong, never the text: V8's `JSON.parse` error quotes the text around the
 * fault, which in these files can be a key.
 */

import { readFileSync } from "node:fs";
import { observePathPresence } from "./path-presence";

export type SecretJsonFile =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "parsed"; value: unknown }>
  | Readonly<{ kind: "error"; error: string }>;

/** Remove `//` comments and trailing commas outside strings, exactly as Pi's `stripJsonComments` does for `models.json`. */
const stripJsonComments = (text: string): string => text
  .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (match) => match.startsWith('"') ? match : "")
  .replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (match, tail: string | undefined) => tail ?? match);

/**
 * The JSON value at `path` (a leading BOM stripped, as Pi strips it), absent, or an
 * error that quotes nothing of the file. Pi accepts comments in `models.json` and
 * not in `auth.json`, so the caller says which it reads.
 */
export function readSecretJsonFile(path: string, comments: "allowed" | "refused"): SecretJsonFile {
  const presence = observePathPresence(path);
  if (presence.kind === "absent") return { kind: "absent" };
  if (presence.kind === "unknown") return { kind: "error", error: `cannot read ${path}: ${presence.cause}` };
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (error) {
    const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "read failed";
    return { kind: "error", error: `cannot read ${path}: ${code}` };
  }
  try {
    const json = text.replace(/^\uFEFF/, "");
    return { kind: "parsed", value: JSON.parse(comments === "allowed" ? stripJsonComments(json) : json) };
  } catch {
    return { kind: "error", error: `cannot parse ${path}: it is not JSON` };
  }
}
