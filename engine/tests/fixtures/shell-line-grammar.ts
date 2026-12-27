/**
 * Command lines whose only commands are `echo` of a marker and `:`, wrapped in
 * whatever a reader of shell text may lose its place in: quoting, comments,
 * conditions, arithmetic, `case`, substitutions and here-documents, each with a
 * `#` that does and one that does not start a comment; with comments that open
 * something where the walk is not sure of one, and with arithmetic that runs what
 * single quotes hold. Safe to hand to bash:
 * no redirect except a here-document, no other command word (`[[` or `case`
 * after an assignment is a name no command has).
 */
import fc from "fast-check";
import { COMMAND_BRACES } from "./modern-bash";

/** Words whose quoting or `#` a lexer may misread, each one argument (or a few). */
const WORDS = [
  "a#b", "$#", "${#x}", "${x#y}", "\\#", "'#'", "'it # s'", `"it's # x"`, `"$'x'"`, "$'\\''", "$'\\\\'", "$'a # \\' b'", `$"it's"`,
  "\\'", `\\"`, "\\ #x", "$$'x'", "\\$'x'", "${x:- #}", `"\${x:-'}'}"`, "${x:-$'\\'}'}", "$((16#ff))", "$((1 + 2))", "$[16#f + 1]", "a\\\nb", "{#",
  "${x:-;: }", "${x:-a\n: }", "${x%; : }", "${x:-a & : }", "$[1 && 2]", `"\${x:-"a; : "}"`, `"\${x:-"a #"}"`, "a\r#b", "\\ # x",
  // Words that close and open a compound, as arguments: cut there, what follows would be a command that only reads.
  "fi then cat", "done do cat", "} { cat", "esac elif cat", "]] else cat",
];
/** Comment text: whatever would open or close something outside a comment. */
const COMMENTS = ["it's", `say "`, ")", "`", "$(", "${", "<<E", "\\", "$'", "'", "}", "))", "]]", "esac", "x # y", "\r"];
/** How a comment starts: after a blank, or at the start of a word a backslash-newline is no part of. */
const COMMENT_OPENERS = [" #", " # ", "\t#", " \\\n#", ";#", " &#", " |#", " 2>&-#", " <&-#"];
/** What may stand between two commands, or, last, end one. */
const SEPARATORS = [" ; ", "\n", " && ", " | ", " & ", ";", "\n\n", " ||\n", " && \\\n  ", " \\\n| ", " &\\\n& "];
/** A here-document's delimiter word, its body, and the line that ends it. */
const HEREDOCS = [
  ["E", "it's # a \" body", "E"], ["'E'", "$( ` '", "E"], ["\\E", "# ' \"", "E"], ["$'E'", "\\", "E"],
  ["-E", "\t# it's", "E"], ["-E", "x '", "\t\tE"], ["-'E'", "\t$( '", "\tE"], ["E", "x '", "E\\\n"], ["EE", "it's", "E\\\nE"],
  ['"E\\\nF"', "it's", "EF"], ['E"\\\n"', "' x", "E"],
] as const;
/** What a comment may hold that a reader who takes it for text runs on from, over the lines below. */
const RUNS_ON = ["$(: <<E", "$(: <<'E'", "<(: <<E", "x $((", "${x/a/", "${x:+", "$[", "\"$(: <<E", "`: <<E", "( : <<E", "{ $(: <<E", "$(: # <<E"];
/** Where bash reads a comment and the walk is not sure of one, up to it and from its end to the commands after. */
const UNSURE = [
  ["case x in x) : ", ""], ["case x in # y\n x) ", ""], ["[[ a && ", "b ]]; "], ["[[ ( a ", ") ]]; "], ["a=(1 ", "2); "],
  ["if [[ a ", "]]; then :; fi; "], ["case x in x) a=( ", "); "],
].map(([before = "", after = ""]) => ({ before, after, arm: before.startsWith("case") }));
/** Arithmetic that runs a substitution although single quotes stand around it, or a quoted name holds it. */
const QUOTED = [
  "echo $(('$(echo M)'))", "(('$(echo M)'))", "echo $['$(echo M)']", "echo \"$['$(echo M)']\"", "a['$(echo M)']=1", "x=1 a['$(echo M)']=1",
  "a=(['$(echo M)']=1)", "a+=(['$(echo M)']=1)", ": ${a['$(echo M)']}", ": \"${a['$(echo M)']}\"", ": ${!a['$(echo M)']}", "a=1; : ${a:'$(echo M)'}",
  "a=1; : ${a:0:'$(echo M)'}", "a=1; : \"${a: ('$(echo M)')}\"", "a=(1); : ${a[@]:'$(echo M)'}", "a['`echo M`']=1", "for (('$(echo M)';0;)); do :; done",
  "let 'a[$(echo M)]=1'", "let a['$(echo M)']=1", "[[ 'a[$(echo M)]' -eq 1 ]]", "[[ -v 'a[$(echo M)]' ]]",
];
/** What a condition holds: a `#` that starts a comment, and one that belongs to a pattern. */
const CONDITIONS = [
  "a =~ x|( #)", "a =~ ( #|a)", "a =~ (#)|a", "a =~ a|(b|( # ))", "a =~ (a|#b)", "a = a # it's\n","a =~ \\#|a", "a =~ x|'#'",
  "a == @(x| #)", "a == a#", "a == '#'", "a && # it's\n b", "( a && # it's )\n b )", "! a || # \"\n a", "a < b # `\n", "a =~ a # ' ]]\n && b",
];
/** Commands that run no `echo` of their own, with a `#` that starts no comment: arithmetic bash
 *  evaluates to an error or never reaches, and reserved words where a command's name is due. */
const SPANS = [
  "for ((;0; #)); do :; done", "a[1 && 2]=1", "((1 #))", "((1 | 2 #))", "((1 << 2))", "((1 & (2 | 3) #))", "x=1 [[ || ((1 #))", "x=1 case || ((1 #))", "x=1 y=2 [[ | ((1 #))",
  ": || echo $[0 ; # ]", ": || echo $[1 | (2 #) ]", ": || echo $((1 #))", ": || a[0 ; # ]=1", ": || echo ${x: #}", ": ${x:-a | #}",
];
/** A `case` up to an arm that runs. */
const CASES = [
  "case a in b) echo M;; a) # it's )\n", "case a in (a|b) ", "case a in b|a) ", "case a in \\#|a) ", "case a in '#'|a) ", "case a # it's )\n in a) ",
  "case a in # it's )\n a) ", "case esac in (esac) ", "case a in a) echo M ;& # it's\n b) ", "case x in esac # it's\ncase a in a) ",
];

/** How often a line ends in one of `QUOTED`: the walk refuses such a line whole, and the rest of it proves nothing. */
const QUOTED_SHARE = 20;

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
    line: fc.array(fc.tuple(tie("command"), fc.constantFrom(...SEPARATORS)), { minLength: 1, maxLength: 3 }).map(joined),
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
      { arbitrary: fc.array(tie("word"), { maxLength: 2 }).map((words) => ["echo MT", ...words, "T"].join(" ")), weight: 6 },
      { arbitrary: fc.tuple(tie("word"), fc.constantFrom(...COMMENT_OPENERS), fc.constantFrom(...COMMENTS))
        .map(([word, opener, comment]) => `echo M ${word}${opener}${comment}\n${opener.endsWith("|#") ? "echo M\n" : ""}`), weight: 4 },
      { arbitrary: fc.constantFrom(...COMMENTS).map((comment) => `# ${comment}\necho M`), weight: 1 },
      holding((held) => `(${held})#it's\n`),
      holding((held) => `{ ${held}}`),
      after(CONDITIONS, (condition, held) => `[[ ${condition} ]]; ${held}`),
      after(CONDITIONS, (condition, held) => `if [[ ${condition} ]]; then echo M; else ${held}fi`),
      after(CONDITIONS, (condition, held) => `[[ -n $(${held}) && ${condition} ]] || echo M`),
      holding((held) => `if (:) then ${held}fi`),
      holding((held) => `if if :; then :; fi then ${held}fi`),
      after(SPANS, (span, held) => `${span}; ${held}`),
      after(CASES, (opening, held) => `${opening}${held};; esac`),
      holding((held) => `a=(1 # it's )\n 2 #\n); ${held}`),
      { arbitrary: fc.tuple(fc.constantFrom(...HEREDOCS), tie("command"))
        .map(([[delimiter, body, end], command]) => `echo M <<${delimiter} # it's\n${body}\n${end}\n${command}`), weight: 1 },
      { arbitrary: fc.tuple(fc.constantFrom(...UNSURE), fc.constantFrom(...RUNS_ON), tie("line"))
        .map(([{ before, after, arm }, comment, held]) => `${before}# ${comment}\n${after}${held}E\n${arm ? ";; y) :;; esac" : "(:)"}`), weight: 2 },
    ),
  };
});

/** `text` with each `echo M` numbered (`echo M3_`), and the last word of one that has it alike (`T3_`): commands nest, so
 *  an open one's last word is the next to come. */
function numbered(text: string): string {
  const open: number[] = [];
  let next = 0;
  return text.replace(/echo MT?| T(?![0-9_])/g, (found) => {
    if (found === " T") return ` T${open.pop() ?? ""}_`;
    if (found === "echo MT") open.push(next);
    return `echo M${next++}_`;
  });
}

/** A line of the grammar, each `echo M` with a number of its own, so a hidden
 *  command is told from its neighbours. The end of a command may be marked too
 *  (`echo M3_ ${x:- #} T3_`): a reader may lose its place inside one. */
export const markedLine: fc.Arbitrary<string> = fc.oneof(
  { withCrossShrink: true },
  { arbitrary: line, weight: QUOTED_SHARE - 1 },
  { arbitrary: fc.tuple(line, fc.constantFrom(...QUOTED)).map(([before, quoted]) => before + quoted), weight: 1 },
).map(numbered);
