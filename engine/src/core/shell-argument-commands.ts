/**
 * The commands that `xargs` and `find -exec` run, which are among their own
 * words, and whether what `xargs` reads may be a program of the one it runs.
 *
 * Pure.
 */

import { commandAsSplit, withoutQuotes } from "./shell-command-head";
import { namesLongOption } from "./option-words";
import { READ_ONLY_STATE_COMMANDS } from "./tool-vocabulary";

/** The long options of GNU `xargs` that must have a value; `--replace`, `--max-lines` and `--eof` take one only after `=`. */
const XARGS_VALUE_OPTIONS: readonly string[] = ["arg-file", "delimiter", "max-args", "max-chars", "max-procs", "process-slot-var"];
/**
 * A bundle of short `xargs` options whose last letter needs a value it does not
 * hold (`-n`, `-0n`): the first letter that may take one is the last of all.
 * GNU's `-i`, `-l` and `-e` take only a value fused to them; `-J`, `-R` and
 * `-S` are BSD's.
 */
const XARGS_VALUE_BUNDLE = /^-[^adEILnPsJRSeil-]*[adEILnPsJRS]$/;

/** Does this option of `xargs` take the next word as its value? */
function takesNextWord(option: string): boolean {
  if (!option.startsWith("--")) return XARGS_VALUE_BUNDLE.test(option);
  return option !== "--" && !option.includes("=") && namesLongOption(option, XARGS_VALUE_OPTIONS);
}

/** The command `xargs` runs: its words after its own options and their values. */
function xargsCommand(args: readonly string[]): readonly string[] {
  for (let index = 0; index < args.length; index++) {
    const word = withoutQuotes(args[index]);
    if (!word.startsWith("-")) return args.slice(index);
    if (takesNextWord(word)) index++;
  }
  return [];
}

/** `find` actions that run the words after them as a command, up to `;`/`+`. */
const FIND_EXEC_ACTIONS: ReadonlySet<string> = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

/** The commands `xargs` or `find -exec` runs, each as its words; none for another program. */
export function argumentCommands(head: string, args: readonly string[]): readonly (readonly string[])[] {
  if (head === "xargs") {
    const command = xargsCommand(args);
    return command.length > 0 ? [command] : [];
  }
  if (head !== "find") return [];
  const commands: string[][] = [];
  for (let index = 0; index < args.length; index++) {
    if (!FIND_EXEC_ACTIONS.has(withoutQuotes(args[index]))) continue;
    const command: string[] = [];
    for (index++; index < args.length && !/^(?:;|\+)$/.test(withoutQuotes(args[index])); index++) command.push(args[index]);
    if (command.length > 0) commands.push(command);
  }
  return commands;
}

/** The commands `xargs` or `find -exec` runs, their words with the quotes the head judgment no longer sees:
 *  `xargs bash -c "echo \"it's\"; …"` hands on one program word. */
export function quotedCommands(segment: string): readonly string[] {
  const command = commandAsSplit(segment);
  return command === null ? [] : argumentCommands(command.head, command.args).map((words) => words.join(" "));
}

/** An option of `xargs` that gives, or may give, the text it replaces by what it reads. */
const XARGS_REPLACE_OPTION = /^(?:-[^-]*[IJi]|--r)/;

/**
 * Is this an `xargs` whose command runs nothing of what it is given, whatever
 * that is (`xargs grep -l x`)? Only a program that neither writes nor runs under
 * any use is one (`READ_ONLY_STATE_COMMANDS`), by its exact name, and `echo`,
 * which `xargs` runs by itself. The words that are read may be an option of the
 * command (`xargs bash` reads `-c`), a part of its program (`xargs -I{} sh -c 'wc
 * {}'`) or, where they replace a part of its name, the command.
 */
export function givesOnlyArguments(segment: string): boolean {
  const xargs = commandAsSplit(segment);
  if (xargs?.head !== "xargs") return false;
  const given = xargsCommand(xargs.args);
  if (given.length === 0) return true;
  const options = xargs.args.slice(0, xargs.args.length - given.length).map(withoutQuotes);
  const name = withoutQuotes(given[0]);
  return READ_ONLY_STATE_COMMANDS.has(name)
    && !(options.some((option) => XARGS_REPLACE_OPTION.test(option)) && options.some((option) => name.includes(option.at(-1) ?? "")));
}
