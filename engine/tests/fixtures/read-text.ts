/**
 * One command line as the guards hand it to the scans under test: read by the
 * grammar's entry, its comments blanked and its continued lines joined.
 */
import { readShellText, type ReadText } from "../../src/core/shell-line-lexer";

export const read = (line: string): ReadText => readShellText(line).text;
