/**
 * Ways a line gives a text to a shell on its stdin, as a product: who prints
 * the text × how it gets there × what stands round the shell. The suites of the
 * Bash guards judge one text on each of them.
 */
import { quoteShellArgument as single } from "../../src/core/shell-quoting";

/** `text` as one double-quoted word. */
export const double = (text: string): string => `"${text.replace(/[\\$`"]/g, "\\$&")}"`;

/** A command that prints `text`: what stands on its line, and what comes after that line. */
type Producer = Readonly<{ command: string; after: string }>;
const oneLine = (command: string): Producer => ({ command, after: "" });
/** The words of a format that prints `text` whole. */
const asFormat = (text: string): string => single(text.replace(/\\/g, "\\\\").replace(/%/g, "%%"));

const PRODUCERS: readonly (readonly [name: string, prints: (text: string) => Producer])[] = [
  ["echo", (text) => oneLine(`echo ${double(text)}`)],
  ["echo -e, a character of it escaped", (text) => oneLine(`echo -e ${single(`\\0${text.charCodeAt(0).toString(8)}${text.slice(1).replace(/\\/g, "\\\\")}`)}`)],
  ["printf, a line", (text) => oneLine(`printf '%s\\n' ${single(text)}`)],
  ["printf, the last line of several", (text) => oneLine(`printf '%s\\n' true ${single(text)}`)],
  ["printf, words around", (text) => oneLine(`printf 'true; %s; %s\\n' ${single(text)} true ls`)],
  ["printf, its format", (text) => oneLine(`printf ${asFormat(text)}`)],
  ["echo of what echo prints", (text) => oneLine(`echo "$(echo ${single(text)})"`)],
  ["cat of a here-string", (text) => oneLine(`cat <<<${single(text)}`)],
  ["cat of what echo prints", (text) => oneLine(`cat <(echo ${single(text)})`)],
  ["cat of a here-document", (text) => ({ command: "cat <<'E'", after: `\n${text}\nE\n` })],
];

/** A command that runs its stdin as a shell: what stands before the whole line, and the command that a redirect follows. */
type Consumer = Readonly<{ before: string; command: string }>;
const CONSUMERS: readonly (readonly [name: string, consumer: Consumer])[] = [
  ...["bash", "bash -s", "env A=1 bash", ". /dev/stdin", "{ true; bash; }", "(bash; true)", "while true; do bash; done", "if true; then bash; fi",
    "case a in a) bash;; esac", "{ ls; { bash; }; }", "bash -c 'bash'", "eval bash", "while read -r l; do eval \"$l\"; done", "{ eval \"$(cat)\"; }",
    "bash -c 'eval \"$(cat)\"'"].map((command) => [command, { before: "", command }] as const),
  ["a function", { before: "f() { bash; }; ", command: "f" }],
  ["a function in a group", { before: "function f { true; sh; }; ", command: "{ f; }" }],
  ["a function that runs its words", { before: "f() { \"$@\"; }; ", command: "f sh" }],
  ["a function that evaluates what it reads", { before: "f() { eval \"$(cat)\"; }; ", command: "f" }],
];

/** How the output of the one gets to the stdin of the other. */
const JOINTS: readonly (readonly [name: string, line: (producer: Producer, consumer: string) => string])[] = [
  ["a pipe", ({ command, after }, consumer) => `${command} | ${consumer}${after}`],
  ["a pipe through cat", ({ command, after }, consumer) => `${command} | cat | ${consumer}${after}`],
  ["a pipe out of a group", ({ command, after }, consumer) => `{ true; ${command}${after || "; "}} | ${consumer}`],
  ["a pipe out of a subshell", ({ command, after }, consumer) => `(${command}${after}) | ${consumer}`],
  ["a here-string", ({ command, after }, consumer) => `${consumer} <<<"$(${command}${after})"`],
  ["a process substitution", ({ command, after }, consumer) => `${consumer} < <(${command}${after})`],
  ["a redirect glued to what stands before it", ({ command, after }, consumer) => `${consumer}< <(${command}${after})`],
  ["one opened to read and write", ({ command, after }, consumer) => `${consumer} <> <(${command}${after})`],
  ["the stdin of the whole line", ({ command, after }, consumer) => `exec < <(${command}${after}); ${consumer}`],
];

/** A way to hand a text to a shell: its name, and the line that hands `text` on. */
export type Route = readonly [name: string, line: (text: string) => string];

const routeOf = ([printed, prints]: (typeof PRODUCERS)[number], [joint, join]: (typeof JOINTS)[number], [reader, { before, command }]: (typeof CONSUMERS)[number]): Route =>
  [`${printed}, ${joint}, to ${reader}`, (text) => `${before}${join(prints(text), command)}`];

/** Each producer × joint × consumer. They take a while: `guard-stdin-routes.test.ts` asks them all. */
export const STDIN_ROUTES: readonly Route[] =
  PRODUCERS.flatMap((producer) => JOINTS.flatMap((joint) => CONSUMERS.map((consumer) => routeOf(producer, joint, consumer))));

/** A ninth of them, in which each two of a producer, a joint and a consumer still meet: for a suite that has to be quick. */
export const STDIN_ROUTE_PAIRS: readonly Route[] =
  PRODUCERS.flatMap((producer, row) => CONSUMERS.map((consumer, column) => routeOf(producer, JOINTS[(row + column) % JOINTS.length], consumer)));

/** Each of `texts`, as it is typed and on every one of `routes`, for which `isRight` does not hold. */
export const wrongOn = (routes: readonly Route[], texts: readonly string[], isRight: (command: string) => boolean): readonly string[] =>
  [...texts, ...routes.flatMap(([, line]) => texts.map(line))].filter((command) => !isRight(command));

/** Texts that a guard refuses when they are typed. Quotes stand inside the paths, which only the shell that gets the text
 *  takes off; those of the authority guard are paths of `PROTECTED_DIR_CONTEXT` seen from /protected. */
export const REFUSED_BY_STATE: readonly string[] = [`rm -rf ".claude"/state`, `echo x > .cl"aude"/state/active_task_graph.json`];
export const REFUSED_BY_AUTHORITY: readonly string[] = [`rm d"i"r/x`, "loom helper security-audit finalize"];
/** Texts that both allow. */
export const HARMLESS: readonly string[] = [`npm test && echo "it's 100% done"`, `rm -rf "$tmp"`, `git log --format='%h %s' -3`];
