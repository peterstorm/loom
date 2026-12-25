/**
 * Where a comment, a continued line and a here-document start and end
 * (core/shell-line-lexer), one row per rule. The rules themselves are held to
 * real bash in shell-line-lexer.differential.test.ts; these rows say which rule
 * broke, and pin what the walk refuses to read.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { executedShellTexts, splitHeredocs } from "../../src/core/shell-heredoc";
import {
  closingBrace,
  closingDoubleQuote,
  closingParen,
  isArithmeticExpansion,
  readingSteps,
  readShellText,
} from "../../src/core/shell-line-lexer";
import { read } from "../fixtures/read-text";

/** `line` as it is read: what a row marks `«…»` is a comment, all spaces; what
 *  it marks `‹…›` is one where the walk is not certain, only its quoting gone. */
const marked = (line: string): Readonly<{ written: string; blanked: string }> => ({
  written: line.replace(/[«»‹›]/g, ""),
  blanked: line.replace(/«([^»]*)»/g, (_all, comment: string) => " ".repeat(comment.length))
    .replace(/‹([^›]*)›/g, (_all, comment: string) => comment.replace(/['"`\\]/g, " ")),
});

/** Holds for a row with no continued line. */
const expectComments = (line: string): void => {
  const { written, blanked } = marked(line);
  expect(read(written)).toBe(blanked);
};

describe("where a comment starts", () => {
  it.each([
    ["at the text's start", "«# it's»\nls"],
    ["after a blank", "ls «# it's»\nls\t«# x»"],
    ["after each metacharacter", "a;«#x»\na&«#x»\na|«#x»\n(«#x»\na)«#x»\ncat <«#x»\n"],
    ["after an escaped backslash and a blank", "a \\\\ «#x»"],
  ])("%s", (_name, line) => expectComments(line));

  it("after a backslash-newline that follows a blank", () => expect(read("a \\\n#x'")).toBe("a    "));

  it.each([
    ["inside a word", "a#b $# ${#x} ${x#y} ${x:- #} $((16#ff)) {#"],
    ["escaped or quoted", "\\# '#' \"#\" $'#' ' #' \" # \""],
    ["after an escaped blank", "a\\ #b"],
    ["after a blank that is no shell blank", "a\r#b \u00a0#b \v#b"],
    ["after the `)` of a substitution, which ends no word", "$(x)#y <(x)#y"],
    ["in arithmetic", "((1 + #\n2)) $((1 + #\n2)) $[1 + #\n2]"],
    ["in an assignment's subscript", "a[k #]=1 b=([k #]=1)"],
    ["in a regular expression's group", "[[ x =~ ( #) ]]"],
    ["in a regular expression's group after a `|`, which ends no word of it", "[[ a =~ x|( #) ]]; ls 'b'"],
    ["the same in a function's body", "function f { [[ a =~ x|( #) ]]; ls 'b'; }"],
    ["in an extended glob", "ls @(a| #b)"],
    ["in arithmetic after a command named `[[`: no word is reserved after an assignment", "x=1 [[ || ((1 #)); ls 'b'"],
    ["the same after a redirect", ">f [[ || ((1 #)); ls 'b'"],
  ])("not %s", (_name, line) => expectComments(line));

  it("not after a word a backslash-newline continues", () => expect(read("a\\\n#b'c'")).toBe("a#b'c'"));

  it.each([
    ["a substitution, whose `)` it does not close", "$(echo a «# )»\necho b)"],
    ["a substitution in double quotes", "\"$(echo a «# \")»\necho b)\""],
    ["a subshell", "(ls «# )»\n)«#x»"],
    ["a group, a loop and an `if`", "{ ls «# it's»\n}; while :; do «# }»\n:; done; if :; then «# fi»\n:; fi"],
  ])("inside %s", (_name, line) => expectComments(line));

  it("after a construct the walk is not certain in, once that has closed", () => {
    expectComments("[[ a ]] «# it's»\ncase a in a) ls;; esac «# it's»\na=(1) «# it's»\ncase x in esac «# it's»\n");
  });
});

/** A comment wrongly seen hides commands, so where the walk may be wrong about
 *  one, everything of it but its quoting stays visible. */
describe("a comment the walk is not certain of", () => {
  it.each([
    ["in an array", "a=(1 ‹# it's )›\n 2)"],
    ["in a condition", "[[ a && ‹# it's ]]›\n b ]]"],
    ["in a condition's group", "[[ ( a ‹# it's ]]›\n) ]]"],
    ["in a case body", "case a in a) ‹# it's rm›\n ls;; esac"],
    ["in a substitution inside one", "case a in a) $(ls ‹# it's rm›\n);; esac"],
    ["in a substitution inside an expansion", "${x:-$(ls ‹# it's rm›\n)}"],
    ["in a substitution inside arithmetic", "$((1 + $(ls ‹# it's rm›\n)))"],
    ["in a `${ …; }`, which bash before 5.3 rejects", "${ ls ‹# }'›\n}"],
    ["in a `!(`, a negated subshell or a pattern", "!( ls ‹# it's rm›\n)"],
    ["in two subshells fused into `((`", "((ls ‹# it's rm›\n) )"],
  ])("%s loses only what quotes", (_name, line) => expectComments(line));
});

describe("where a comment ends", () => {
  it.each([
    ["at the newline, which still separates", "a «# b»\nc"],
    ["at the newline, whatever stands before it", "a «# b\\»\nc"],
    ["at the newline of a CRLF", "a «# b\r»\nc"],
    ["at the text's end", "a «# b»"],
  ])("%s", (_name, line) => expectComments(line));

  it("keeps every offset and every newline (property)", () => {
    const pieces = fc.constantFrom(
      "a", " ", "#", "'", '"', "`", "$(", ")", "${", "}", "((", "))", "\\", "\n", ";", "<<E", "\nE\n", "a=(", "!(", "[[ ", " ]]", " =~ ", "|", "case x in ", "esac",
    );
    const text = fc.array(pieces, { maxLength: 25 }).map((all) => all.join("")).filter((line) => !line.includes("\\\n"));
    fc.assert(fc.property(text, (line) => {
      const blanked = read(line);
      expect(blanked).toHaveLength(line.length);
      expect([...blanked].every((char, at) => char === line[at] || (char === " " && line[at] !== "\n"))).toBe(true);
    }));
  });
});

/** Text that nests makes the walk decide spans inside spans. What that costs is counted, never timed. */
describe("what a reading may cost", () => {
  const STEPS_PER_CHARACTER = 64;

  it.each<[string, (depth: number) => string]>([
    ["`$((` in `$((`", (depth) => `${"$((".repeat(depth)}1${"))".repeat(depth)}`],
    ["`$((` that never closes", (depth) => "$((".repeat(depth)],
    ["`((` in `$((`", (depth) => `${"$(( ((".repeat(depth)}1${")) ))".repeat(depth)}`],
    ["`((` that never closes", (depth) => "((".repeat(depth)],
    ["a substitution in a here-document's delimiter, in another", (depth) => "<<$(".repeat(depth)],
    ["the same between double quotes", (depth) => '<<"$('.repeat(depth)],
    ["continued lines that open one another", (depth) => "$\\\n(".repeat(depth)],
    ["`$(` in `$(`", (depth) => `${"$(".repeat(depth)}ls${")".repeat(depth)}`],
  ])("is bounded by the text's length for %s, and past the bound the text is unclosed", (_name, nested) => {
    for (const depth of [30, 300, 3000]) {
      const line = nested(depth);
      expect(readingSteps(line)).toBeLessThanOrEqual(STEPS_PER_CHARACTER * (line.length + 1) + line.length);
    }
    expect(readShellText(nested(3000)).unclosed).toBe(true);
  });

  it("leaves what a person writes far inside the bound", () => {
    const arithmetic = "echo $((1 + $((2 * $((3 - $((4 / $((5))))))))))";
    const substitutions = `echo ${"$(echo ".repeat(12)}x${")".repeat(12)}`;
    const long = "echo $((x + 1)) \"$(ls | wc -l)\" # it's\n".repeat(500);
    for (const line of [arithmetic, substitutions, long]) {
      expect(readShellText(line).unclosed).toBe(false);
      expect(readingSteps(line) / line.length).toBeLessThan(STEPS_PER_CHARACTER / 2);
    }
  });
});

describe("a line continued by a backslash-newline", () => {
  it.each([
    ["before a command", "true && \\\n  rm x", "true &&   rm x"],
    ["at the text's start", "\\\nrm x", "rm x"],
    ["inside a word", "r\\\nm x", "rm x"],
    ["inside an operator", "a &\\\n& rm x", "a && rm x"],
    ["inside an opener", "$\\\n(rm x \\\ny)", "$(rm x y)"],
    ["in double quotes", "\"a\\\nb\"", "\"ab\""],
    ["in a parameter expansion", "${x:-a\\\nb}", "${x:-ab}"],
  ])("is joined %s", (_name, line, joined) => expect(readShellText(line).text).toBe(joined));

  it.each([
    ["in single quotes", "'a\\\nb'"],
    ["in an ANSI-C word, which decodes it", "$'a\\\nb'"],
    ["after an escaped backslash", "a\\\\\nb"],
    ["in a here-document's body", "cat <<'E'\na\\\nE\n"],
  ])("is left as it is %s", (_name, line) => expect(readShellText(line).text).toBe(line));

  it("between backticks joins lines even in quotes and in a comment, when their body is read", () => {
    expect(executedShellTexts("`echo 'a\\\nb'`")).toEqual(["$()", "echo 'ab'"]);
    expect(executedShellTexts("`ls # it's\\\n x`")).toEqual(["$()", `ls ${" ".repeat("# it's x".length)}`]);
  });
});

describe("here-documents beside comments and quotes", () => {
  it.each([
    ["a commented operator opens none", "ls # <<E\nrm x", "ls      \nrm x"],
    ["a shift in arithmetic opens none", "((1<<2))\nrm x", "((1<<2))\nrm x"],
    ["the body holds quotes and `#`", "cat <<E # it's\nit's # a \"\nE\nrm x", "cat        \nrm x"],
    ["the operator's word ends at a metacharacter", "cat <<E;ls\nx\nE\nrm x", "cat ;ls\nrm x"],
    ["the body follows the whole line, a multi-line substitution included", "cat <<E \"$(ls\nls)\"\nx\nE\nrm x", "cat  \"$(ls\nls)\"\nrm x"],
  ])("%s", (_name, line, stripped) => {
    expect(splitHeredocs(line)).toMatchObject({ stripped, unparseable: false });
  });
});

/** Whether `cat`'s here-document feeds the shell of the same line. */
describe("the pipe-chain a here-document belongs to", () => {
  const feeds = (line: string): boolean => splitHeredocs(`${line}\nls\nE`).bodies.length > 0;

  it.each([
    ["a pipe", "cat <<E | sh"],
    ["a group", "{ cat <<E; } | sh"],
    ["a subshell", "(cat <<E; ls) | sh"],
    ["an `if`", "if :; then cat <<E; fi | sh"],
    ["a loop", "while :; do cat <<E; done | sh"],
    ["a `for` loop", "for x in a b; do cat <<E; done | sh"],
    ["a `case`, whose `;;` stays inside it", "case x in a) cat <<E;; b) ls;; esac | sh"],
    ["an operator in `$[…]`, which cuts nothing", "echo $[0 ; # ] | sh <<E"],
    ["an operator in a subscript, which cuts nothing", "a[0 ; 1]=x sh <<E"],
    ["a blank in a subscript", "a[0 1]=x sh <<E"],
    ["an assignment that appends", "a+=x sh <<E"],
    ["an operator in `$((…))`", "echo $((1 & 2)) | sh <<E"],
    ["an operator in a condition", "[[ a && b ]] | sh <<E"],
    ["a reserved word that is an argument", "echo if; sh <<E"],
  ])("runs through %s", (_name, line) => expect(feeds(line)).toBe(true));

  it.each([
    ["`;`", "cat <<'E'; sh x"],
    ["`&&`", "cat <<'E' && sh"],
    ["`&` after an escaped `>`", "cat <<'E' \\>& sh"],
    ["the `;` after a closed group", "{ cat <<'E'; }; sh"],
    ["the `;` after an argument spelled `if`", "echo if <<'E'; sh"],
  ])("ends at %s", (_name, line) => expect(feeds(line)).toBe(false));
});

describe("text the walk calls unclosed, so a guard refuses it", () => {
  it.each([
    ["a substitution that never closes", "echo $(ls"],
    ["an expansion that never closes", "echo ${x"],
    ["backticks that never close", "echo `ls"],
    ["an operator in an array: bash drops the line and runs the next", "a=(& 'x\nrm x"],
    ["a here-document `$(…)` closes on its opener's line: bash versions differ", "echo $(cat <<A)\nx\nA"],
    ["a substitution single quotes do not stop in arithmetic", "(( '$(rm x)' ))"],
    ["the same in `$((…))`", "echo $((1 + '$(rm x)'))"],
    ["a `$((` whose commands end elsewhere than its parentheses", "echo $(((ls) # )\n)"],
    ["a condition that never closes", "[[ a # ]]"],
  ])("%s", (_name, line) => expect(readShellText(line).unclosed).toBe(true));

  it.each([
    ["a quote that never closes: one region to the end", "echo 'ls"],
    ["arithmetic", "echo $((x << 2 +\n 3)) $(( (1 + 2) * 3 )) $((1 + $(ls | wc -l)))"],
    ["two subshells fused into `$((`", "echo $((ls); (ls))"],
    ["an array", "a=(1 \"$(ls)\" <(ls) [3]=x)"],
    ["a `${ …; }` around a group", "echo ${ { ls; }; }"],
  ])("not %s", (_name, line) => expect(readShellText(line).unclosed).toBe(false));
});

describe("where a span closes", () => {
  it.each<[string, number]>([
    ["$(echo ')')x", 10],
    ["$(echo $'\\')')x", 13],
    ["$(case a in a) ls;; esac)x", 24],
    ["$((1 + (2)))x", 11],
  ])("the parenthesis of %s", (text, close) => expect(closingParen(text, 2)).toBe(close));

  it("a brace, past a quoted one", () => expect(closingBrace("${x:-'}'}y", 2)).toBe(8));
  it("a double quote, past those of a substitution", () => expect(closingDoubleQuote("\"$(echo \"a\")\"b", 1)).toBe(12));

  it.each<[string, boolean]>([
    ["$((1 + 2))", true],
    ["$((a); (b))", false],
    // Bash counts parentheses blind to backticks: this is a command after all.
    ["$((ls `)`))", false],
  ])("%s is arithmetic: %s", (text, arithmetic) => {
    expect(isArithmeticExpansion(text, 0, closingParen(text, 2))).toBe(arithmetic);
  });
});
