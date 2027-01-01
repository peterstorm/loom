/**
 * A JSONC text (a `tsconfig.json`, a `jsconfig.json`: comments and trailing
 * commas allowed) as a value, through the audited `jsonc-parser`: the one
 * adapter of the `ParseJsonc` port, shared by the owner-verification shell
 * (ADR-0035) and the File Reference rule (ADR-0143).
 *
 * Pure: text in, the parsed value or every parse error with its offset out.
 */

import { parse, printParseErrorCode, visit, type ParseError } from "jsonc-parser";
import { failure, success, type DomainResult } from "./orchestration-contract/identity";
import type { ParseJsonc } from "./owner-verification/tsconfig-paths";

export const parseJsoncText: ParseJsonc = (text) => {
  const errors: ParseError[] = [];
  const parsed: unknown = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  return errors.length === 0
    ? success(parsed)
    : failure(errors.map((error) => `${printParseErrorCode(error.error)} at ${error.offset}`).join(", "));
};

/**
 * Reject duplicate object keys anywhere in a strict JSON document.
 *
 * JavaScript's `JSON.parse` silently keeps the last value for duplicate keys,
 * whereas Go's standard JSON decoder merges repeated map fields (for example two
 * `"mcpServers"` keys). Failing closed on duplicates closes that parser
 * differential without echoing raw values.
 */
export function assertUniqueJsonKeys(text: string): DomainResult<true, string> {
  const objects: Set<string>[] = [];
  let problem: string | null = null;
  const visited = visit(text, {
    onObjectBegin: () => { objects.push(new Set()); },
    onObjectEnd: () => { objects.pop(); },
    onObjectProperty: (name) => {
      const names = objects.at(-1);
      if (names === undefined) {
        problem ??= "invalid JSON";
      } else if (names.has(name)) {
        problem ??= `duplicate JSON key "${name}"`;
      } else {
        names.add(name);
      }
    },
    onError: () => {
      problem ??= "invalid JSON";
    },
  }, { disallowComments: true, allowTrailingComma: false, allowEmptyContent: false });
  if (problem !== null) return failure(problem);
  return visited && objects.length === 0 ? success(true) : failure("invalid JSON");
}
