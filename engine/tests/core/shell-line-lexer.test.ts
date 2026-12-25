/**
 * Where a comment, a continued line and a here-document start and end
 * (core/shell-line-lexer), one row per rule. The rules themselves are held to
 * real bash in shell-line-lexer.differential.test.ts; these rows say which rule
 * broke, and pin what the walk refuses to read.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { splitHeredocs } from "../../src/core/shell-heredoc";
import {
  blankComments,
  closingBrace,
  closingDoubleQuote,
  closingParen,
  isArithmeticExpansion,
  readShellText,
} from "../../src/core/shell-line-lexer";

/** `line` with its comments, which each row marks with `«` and `»`, as spaces. */
const marked = (line: string): Readonly<{ written: string; blanked: string }> => ({
  written: line.replace(/[«»]/g, ""),
  blanked: line.replace(/«([^»]*)»/g, (_all, comment: string) => " ".repeat(comment.length)),
});

const expectComments = (line: string): void => {
  const { written, blanked } = marked(line);
  expect(blankComments(written)).toBe(blanked);
};

describe("where a comment starts", () => {
  it.each([
    ["at the text's start", "«# it's»\nls"],
    ["after a blank", "ls «# it's»\nls\t«# x»"],
    ["after each metacharacter", "a;«#x»\na&«#x»\na|«#x»\n(«#x»\na)«#x»\ncat <«#x»\n"],
    ["after a backslash-newline that follows a blank", "a \\\n«#x»"],
    ["after an escaped backslash and a blank", "a \\\\ «#x»"],
  ])("%s", (_name, line) => expectComments(line));

  it.each([
    ["inside a word", "a#b $# ${#x} ${x#y} ${x:- #} $((16#ff)) {#"],
    ["escaped or quoted", "\\# '#' \"#\" $'#' ' #' \" # \""],
    ["after an escaped blank", "a\\ #b"],
    ["after a word a backslash-newline continues", "a\\\n#b"],
    ["after a blank that is no shell blank", "a\r#b \u00a0#b \v#b"],
    ["after the `)` of a substitution, which ends no word", "$(x)#y <(x)#y"],
    ["in arithmetic", "((1 + #\n2)) $((1 + #\n2)) $[1 + #\n2]"],
    ["in an assignment's subscript", "a[k #]=1 b=([k #]=1)"],
    ["in a regular expression's group", "[[ x =~ ( #) ]]"],
    ["in an extended glob", "ls @(a| #b)"],
  ])("not %s", (_name, line) => expectComments(line));

  it.each([
    ["an array", "a=(1 «# it's )»\n 2)"],
    ["a condition", "[[ a && «# it's ]]»\n b ]]"],
    ["a case body", "case a in a) «# it's»\n ls;; esac"],
    ["a substitution, whose `)` it does not close", "$(echo a «# )»\necho b)"],
    ["a substitution in double quotes", "\"$(echo a «# \")»\necho b)\""],
    ["a `${ …; }`, bash 5.3's substitution", "${ ls «# }»\n}"],
    ["a subshell", "(ls «# )»\n)«#x»"],
  ])("inside %s", (_name, line) => expectComments(line));
});

describe("where a comment ends", () => {
  it.each([
    ["at the newline, which still separates", "a «# b»\nc"],
    ["at the newline, whatever stands before it", "a «# b\\»\nc"],
    ["at the newline of a CRLF", "a «# b\r»\nc"],
    ["at the text's end", "a «# b»"],
  ])("%s", (_name, line) => expectComments(line));

  it("keeps every offset and every newline (property)", () => {
    const pieces = fc.constantFrom("a", " ", "#", "'", '"', "`", "$(", ")", "${", "}", "((", "))", "\\", "\n", ";", "<<E", "\nE\n", "a=(", "!(");
    fc.assert(fc.property(fc.array(pieces, { maxLength: 25 }).map((all) => all.join("")), (line) => {
      const blanked = blankComments(line);
      expect(blanked).toHaveLength(line.length);
      expect([...blanked].every((char, at) => char === line[at] || (char === " " && line[at] !== "\n"))).toBe(true);
      expect(blankComments(blanked)).toHaveLength(line.length);
    }));
  });
});

describe("a `!(` that may be a negated subshell or a pattern", () => {
  it("keeps the text after a `#` visible, without what quotes", () => {
    expect(blankComments("!( ls # it's rm\n)")).toBe("!( ls # it s rm\n)");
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
    expect(splitHeredocs("`echo 'a\\\nb'`").stripped).toBe("`echo 'a\\\nb'`");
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
