/**
 * Command lines whose only commands are `echo` of a marker and `:`, wrapped in
 * whatever a reader of shell text may lose its place in: quoting, comments,
 * conditions, arithmetic, `case`, substitutions and here-documents, each with a
 * `#` that does and one that does not start a comment. Safe to hand to bash:
 * no redirect except a here-document, no other command word (`[[` or `case`
 * after an assignment is a name no command has).
 */
import fc from "fast-check";
import { COMMAND_BRACES } from "./modern-bash";

/** Words whose quoting or `#` a lexer may misread, each one argument (or a few). */
const WORDS = [
  "a#b", "$#", "${#x}", "${x#y}", "\\#", "'#'", "'it # s'", `"it's # x"`, `"$'x'"`, "$'\\''", "$'\\\\'", "$'a # \\' b'", `$"it's"`,
  "\\'", `\\"`, "\\ #x", "$$'x'", "\\$'x'", "${x:- #}", `"\${x:-'}'}"`, "${x:-$'\\'}'}", "$((16#ff))", "$((1 + 2))", "$[16#f + 1]", "a\\\nb", "{#",
];
/** Comment text: whatever would open or close something outside a comment. */
const COMMENTS = ["it's", `say "`, ")", "`", "$(", "${", "<<E", "\\", "$'", "'", "}", "))", "]]", "esac", "x # y", "\r"];
/** How a comment starts: after a blank, or at the start of a word a backslash-newline is no part of. */
const COMMENT_OPENERS = [" #", " # ", "\t#", " \\\n#", ";#", " &#", " |#"];
/** What may stand between two commands, or, last, end one. */
const SEPARATORS = [" ; ", "\n", " && ", " | ", " & ", ";", "\n\n", " ||\n", " && \\\n  ", " \\\n| ", " &\\\n& "];
const HEREDOCS = [["E", "it's # a \" body"], ["'E'", "$( ` '"], ["\\E", "# ' \""], ["$'E'", "\\"], ["-E", "\t# it's"]] as const;
/** What a condition holds: a `#` that starts a comment, and one that belongs to a pattern. */
const CONDITIONS = [
  "a =~ x|( #)", "a =~ ( #|a)", "a =~ (#)|a", "a =~ a|(b|( # ))", "a =~ (a|#b)", "a = a # it's\n","a =~ \\#|a", "a =~ x|'#'",
  "a == @(x| #)", "a == a#", "a == '#'", "a && # it's\n b", "( a && # it's )\n b )", "! a || # \"\n a", "a < b # `\n", "a =~ a # ' ]]\n && b",
];
/** Commands that run no `echo` of their own, with a `#` that starts no comment: arithmetic bash
 *  evaluates to an error or never reaches, and reserved words where a command's name is due. */
const SPANS = [
  "((1 #))", "((1 | 2 #))", "((1 << 2))", "((1 & (2 | 3) #))", "x=1 [[ || ((1 #))", "x=1 case || ((1 #))", "x=1 y=2 [[ | ((1 #))",
  ": || echo $[0 ; # ]", ": || echo $[1 | (2 #) ]", ": || echo $((1 #))", ": || a[0 ; # ]=1", ": || echo ${x: #}", ": ${x:-a | #}",
];
/** A `case` up to an arm that runs. */
const CASES = [
  "case a in b) echo M;; a) # it's )\n", "case a in (a|b) ", "case a in b|a) ", "case a in \\#|a) ", "case a in '#'|a) ", "case a # it's )\n in a) ",
  "case a in # it's )\n a) ", "case esac in (esac) ", "case a in a) echo M ;& # it's\n b) ", "case x in esac # it's\ncase a in a) ",
];

/** Commands as one text. One that ends its own line (a comment, a here-document) takes no separator. */
const joined = (commands: readonly (readonly [command: string, separator: string])[]): string =>
  commands.map(([command, separator], k) => {
    if (command.endsWith("\n")) return command;
    return command + (k === commands.length - 1 ? "\n" : separator);
  }).join("");

const { line } = fc.letrec<{ line: string; command: string; word: string }>((tie) => {
  const holding = (wrap: (line: string) => string) => ({ arbitrary: tie("line").map(wrap), weight: 1 });
  const after = (openings: readonly string[], wrap: (opening: string, line: string) => string) =>
    ({ arbitrary: fc.tuple(fc.constantFrom(...openings), tie("line")).map(([opening, held]) => wrap(opening, held)), weight: 1 });
  return {
    line: fc.array(fc.tuple(tie("command"), fc.constantFrom(...SEPARATORS)), { minLength: 1, maxLength: 4 }).map(joined),
    word: fc.oneof(
      { withCrossShrink: true, maxDepth: 3 },
      { arbitrary: fc.constantFrom(...WORDS), weight: 8 },
      holding((held) => `$(${held})`),
      holding((held) => `"$(${held})"`),
      ...(COMMAND_BRACES ? [holding((held) => `\${ ${held}}`)] : []),
      holding((held) => `\${x:-$(${held}) #}`),
      holding((held) => `$((1 + $(${held}) + 0))`),
      holding((held) => `$[1 + $(${held}) + 0]`),
      holding((held) => `\`${held.replace(/[\\`$]/g, "\\$&")}\``),
    ),
    command: fc.oneof(
      { withCrossShrink: true, maxDepth: 3 },
      { arbitrary: fc.array(tie("word"), { maxLength: 3 }).map((words) => ["echo M", ...words].join(" ")), weight: 6 },
      { arbitrary: fc.tuple(tie("word"), fc.constantFrom(...COMMENT_OPENERS), fc.constantFrom(...COMMENTS))
        .map(([word, opener, comment]) => `echo M ${word}${opener}${comment}\n${opener.endsWith("|#") ? "echo M\n" : ""}`), weight: 4 },
      { arbitrary: fc.constantFrom(...COMMENTS).map((comment) => `# ${comment}\necho M`), weight: 1 },
      holding((held) => `(${held})#it's\n`),
      holding((held) => `{ ${held}}`),
      after(CONDITIONS, (condition, held) => `[[ ${condition} ]]; ${held}`),
      after(CONDITIONS, (condition, held) => `if [[ ${condition} ]]; then echo M; else ${held}fi`),
      after(CONDITIONS, (condition, held) => `[[ -n $(${held}) && ${condition} ]] || echo M`),
      after(SPANS, (span, held) => `${span}; ${held}`),
      after(CASES, (opening, held) => `${opening}${held};; esac`),
      holding((held) => `a=(1 # it's )\n 2 #\n); ${held}`),
      { arbitrary: fc.tuple(fc.constantFrom(...HEREDOCS), tie("command"))
        .map(([[delimiter, body], command]) => `echo M <<${delimiter} # it's\n${body}\nE\n${command}`), weight: 1 },
    ),
  };
});

/** A line of the grammar, each `echo M` with a number of its own (`echo M3_`),
 *  so a hidden command is told from its neighbours. */
export const markedLine: fc.Arbitrary<string> = line.map((text) => {
  let next = 0;
  return text.replace(/echo M/g, () => `echo M${next++}_`);
});
