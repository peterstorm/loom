/** The plain spelling of a line for tests that compare texts (core/shell-line-lexer). */
import { plainReading } from "../../src/core/shell-line-lexer";

/** How `line` is spelled plainly, or why some of its words are not known, which no spelling reads like. */
export function plainTextOf(line: string): string {
  const plain = plainReading(line);
  return plain.kind === "unspelled" ? `UNSPELLED: ${plain.reason}` : plain.text;
}

export const isUnspelled = (line: string): boolean => plainReading(line).kind === "unspelled";
