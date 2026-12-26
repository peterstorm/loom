/** Reading a printed command back as the argument words a shell would pass, so a test can hand them to the operation's own parser. */

/** The argument words a shell passes for `text`, whose only quoting is single quotes and backslashes. */
export const shellArguments = (text: string): readonly string[] =>
  (text.match(/(?:'[^']*'|\\.|[^\s'\\])+/gu) ?? []).map((word) =>
    word.replace(/'([^']*)'|\\(.)/gu, (_part, quoted?: string, escaped?: string) => quoted ?? escaped ?? ""));

/** The words after `helper orchestration <operation>` in `text`, to its end; it throws when `text` does not print that command. */
export function printedOperationArgs(text: string, operation: string): readonly string[] {
  const [, printed] = text.split(`helper orchestration ${operation} `);
  if (printed === undefined) throw new Error(`expected a printed ${operation} command, got: ${text}`);
  return shellArguments(printed);
}
