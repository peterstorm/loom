/**
 * A JSONC text (a `tsconfig.json`, a `jsconfig.json`: comments and trailing
 * commas allowed) as a value, through the audited `jsonc-parser`: the one
 * adapter of the `ParseJsonc` port, shared by the owner-verification shell
 * (ADR-0035) and the File Reference rule (ADR-0143).
 *
 * Pure: text in, the parsed value or every parse error with its offset out.
 */

import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { failure, success } from "./orchestration-contract/identity";
import type { ParseJsonc } from "./owner-verification/tsconfig-paths";

export const parseJsoncText: ParseJsonc = (text) => {
  const errors: ParseError[] = [];
  const parsed: unknown = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  return errors.length === 0
    ? success(parsed)
    : failure(errors.map((error) => `${printParseErrorCode(error.error)} at ${error.offset}`).join(", "));
};
