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
  closingBacktick,
  closingBrace,
  closingDoubleQuote,
  closingParen,
  isArithmeticExpansion,
  readingSteps,
  readShellText,
  startsArithmeticCommand,
} from "../../src/core/shell-line-lexer";
import { extractShellWriteTargets } from "../../src/core/shell-write-targets";
import { read } from "../fixtures/read-text";

/** `line` as it is read: what a row marks `«…»` is a comment, all spaces; what
 *  it marks `‹…→…›` is one where the walk is not certain, as written and as kept. */
const marked = (line: string): Readonly<{ written: string; blanked: string }> => ({
  written: line.replace(/‹([^→›]*)→[^›]*›/g, "$1").replace(/[«»]/g, ""),
  blanked: line.replace(/«([^»]*)»/g, (_all, comment: string) => " ".repeat(comment.length))
    .replace(/‹[^→›]*→([^›]*)›/g, "$1"),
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
    ["after a redirect, fused to the word before it or not", "ls&>«#x»\nls >«#x»\nls>|«#x»"],
    ["after the `)` of a function's name", "f()«# it's»\n{ ls; }"],
    ["after a stray `)`, which closes nothing", "a ) «# it's»"],
    ["after a quoted operator", "echo '> # x' «# it's»"],
    ["after a `[` that opens no subscript: an argument's", "ls a[0 «# it's»\nx=1 ls a[0 «# it's»"],
    ["the same behind a redirect", "ls>f a[0 «# it's»"],
    ["the same in a redirect's own operand", ">a[0 «# it's»\nls >|a[0 «# it's»\n>&a[0 «# it's»\n<&a[0 «# it's»"],
  ])("%s", (_name, line) => expectComments(line));

  it("after a backslash-newline that follows a blank", () => expect(read("a \\\n#x'")).toBe("a    "));
  it("there too when the comment ends in a backslash, which joins nothing", () => expect(read("a \\\n# b\\\nrm x")).toBe("a     \nrm x"));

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
    ["behind a regular expression's group", "[[ a =~ (x)#b ]]"],
    ["in arithmetic inside arithmetic", "((1 + $( ((2 #{\n)) )))"],
    ["in an assignment's subscript after two others", "c=1 b=1 a[k #]=2"],
    ["in one after a redirect with a descriptor", "2>f a[k #]=1; {fd}>f a[k #]=1"],
  ])("not %s", (_name, line) => expectComments(line));

  /** `[[ a =~ x|( #) ]]` is a condition only where a command starts; read as words it holds a comment. */
  const condition = "[[ a =~ x|( #) ]]";
  it.each([
    ["the condition of an `if`, with no `;`", `if [[ a ]] then ${condition}; fi`],
    ["a counting loop's header", `for ((i=0;i<1;i++)) do ${condition}; done`],
    ["the pattern of a `case` arm", `case x in x) ${condition};; esac`],
    ["a function's name, a blank before its `()`", `f () { ${condition}; }`],
    ["a redirect with no operand, which ends with its line", `ls >\n${condition}`],
  ])("a command starts after %s", (_name, line) => expectComments(line));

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

  /** Read as reserved words, those of a pattern would leave a `case` open or close one early. */
  it.each([
    ["a later word of a pattern", "case x in a|case) :;; esac «# it's»"],
    ["a pattern after `;;`", "case x in a) :;; case) :;; esac «# it's»"],
    ["a pattern after `;&`", "case x in a) :;& case) :;; esac «# it's»"],
    ["a pattern after `;;&`", "case x in a) :;;& case) :;; esac «# it's»"],
    ["a pattern on a line of its own", "case x in\ncase) :;; esac «# it's»"],
    ["a pattern fused to the `;;` before it", "case x in a) :;;b) :;;esac «# it's»"],
    ["a pattern in parentheses", "case x in (esac) ‹# it's→# it s›\n:;; esac «# it's»"],
  ])("knows where a `case` ends past %s", (_name, line) => expectComments(line));

  it("is certain in a subshell that is a function's body", () => expectComments("function f() (ls «# it's»\n)"));
});

/** A comment wrongly seen hides commands, so where the walk may be wrong about
 *  one its words stay visible, and nothing in it reaches past its line. */
describe("a comment the walk is not certain of", () => {
  it.each([
    ["in an array", "a=(1 ‹# it's )→# it s ;›\n 2)"],
    ["in a condition", "[[ a && ‹# it's ]]→# it s   ›\n b ]]"],
    ["in a condition's group", "[[ ( a ‹# it's ]]→# it s   ›\n) ]]"],
    ["in a case body", "case a in a) ‹# it's rm→# it s rm›\n ls;; esac"],
    ["in a substitution inside one", "case a in a) $(ls ‹# it's rm→# it s rm›\n);; esac"],
    ["in a substitution inside an expansion", "${x:-$(ls ‹# it's rm→# it s rm›\n)}"],
    ["in a substitution inside arithmetic", "$((1 + $(ls ‹# it's rm→# it s rm›\n)))"],
    ["in a `${ …; }`, which bash before 5.3 rejects", "${ ls ‹# }'→#   ›\n}"],
    ["in a `!(`, a negated subshell or a pattern", "!( ls ‹# it's rm→# it s rm›\n)"],
    ["in two subshells fused into `((`", "((ls ‹# it's rm→# it s rm›\n) )"],
  ])("%s keeps its words", (_name, line) => expectComments(line));

  const inCase = (comment: string, kept = comment): string => `case a in a) ‹${comment}→${kept}›\n ls;; esac`;

  it.each([
    ["a substitution", "# $(rm x", "#  ;rm x"],
    ["one that closes, whose command is still one", "# $(rm x)", "#  ;rm x;"],
    ["a process substitution", "# <(rm x >(y", "#  ;rm x  ;y"],
    ["backticks", "# `rm x`", "# ;rm x;"],
    ["arithmetic", "# $((1", "#  ;;1"],
    ["a subshell", "# (rm x", "# ;rm x"],
    ["the end of one", "# 1) rm x", "# 1; rm x"],
    ["an expansion", "# ${x/a/ $[1", "#   x/a/   1"],
    ["a here-document", "# cat <<E", "# cat   E"],
    ["a here-string", "# cat <<<E", "# cat   <E"],
    ["a group", "# { rm x", "#   rm x"],
    ["a subscript", "# a[0", "# a 0"],
    ["each quote", "# ' $' $\"", `#${" ".repeat(8)}`],
    ["a last backslash, which would continue the line", "# a\\", "# a "],
  ])("loses what opens %s", (_name, comment, kept) => expectComments(inCase(comment, kept)));

  it.each([
    ["plain words", "# see a.ts: 5 < 6 > 4 && x; y | z"],
    ["quotes that close", "# it 'is (' \"so {$x\" "],
    ["an escape", "# don\\'t \\("],
    ["an expansion of a name", "# $x ${y} $1 cost $"],
    ["brackets that close", "# f(a) {b} [c]"],
  ])("keeps %s as written", (_name, comment) => expectComments(inCase(comment)));

  it("is read the same a second time", () => {
    const once = read("case a in a) # $(cat <<E `x` it's\nrm x\nE\n;; esac");
    expect(read(once)).toBe(once);
  });

  it("makes the text unclosed where bash may read it as text and run on", () => {
    expect(readShellText("!( # it's\n)").unclosed).toBe(true);
    expect(readShellText("!( $(ls # it's\n) )").unclosed).toBe(true);
    expect(readShellText("!( # its\n)").unclosed).toBe(false);
    expect(readShellText("${ ls # it's\n}; ((ls # it's\n) ); case a in a) # it's\n;; esac; a=(1 # it's\n); [[ a # it's\n]]").unclosed).toBe(false);
  });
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
      expect([...blanked].every((char, at) =>
        char === line[at] || (char === " " && line[at] !== "\n") || (char === ";" && /[()`]/.test(line.charAt(at))))).toBe(true);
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
    ["quoted pieces of one word `let` evaluates", (depth) => `let ${"'a'".repeat(depth)}`],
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
    const arithmeticCommands = `${"((1 + $( ".repeat(12)}:${" )))".repeat(12)}`;
    const word = `let ${"a".repeat(500)}`;
    for (const line of [arithmetic, substitutions, long, arithmeticCommands, word]) {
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
    ["a terminator joined by a backslash-newline ends the body", "cat <<E\nx\nE\\\n\nrm x", "cat \nrm x"],
    ["a tabbed terminator ends the body of `<<-`", "cat <<-E\n\tx\n\tE\nrm x", "cat \nrm x"],
    ["two bodies follow in the order of their operators", "cat <<A <<B\na\nA\nb\nB\nrm x", "cat  \nrm x"],
    ["a comment's operator opens none where the walk is not certain of it", "case x in x) : # <<E\nrm x\nE\nesac", "case x in x) : #   E\nrm x\nE\nesac"],
    ["a here-string opens none", "cat <<<E\nrm x\nE", "cat <<<E\nrm x\nE"],
    ["one with no body ends with the text", "cat <<E", "cat "],
    ["a backslash joins nothing under a quoted delimiter", "cat <<'E'\nx\\\nE\nrm x", "cat \nrm x"],
    ["blanks and a continued line may stand before the word", "cat << \\\n E\nx\nE\nrm x", "cat \nrm x"],
  ])("%s", (_name, line, stripped) => {
    expect(splitHeredocs(line)).toMatchObject({ stripped, unparseable: false });
  });

  it.each<[string, string, boolean]>([
    ["E", "E", false],
    ["'E x'", "E x", true],
    ["a'b'c", "abc", true],
    ["\\E", "E", true],
    ["E\\\nF", "EF", false],
    ["$'\\x45'", "E", true],
    ["\"a\\\"b\\c\"", "a\"b\\c", true],
    ["a\"b\"c", "abc", true],
    ["$\"E\"", "E", true],
    ["$x", "$x", false],
    ["`a b`c", "`a b`c", false],
    ["$(a b)c", "$(a b)c", false],
    ["${a:-b c}d", "${a:-b c}d", false],
    ["''", "", true],
  ])("the word `%s` is the delimiter %j, quoted: %s", (written, delimiter, quoted) => {
    expect(wordOf(`cat <<${written}`)).toEqual({ delimiter, quoted });
  });

  it.each(["", ";ls", "'E", "\"E", "`E", "$(E", "${E"])("`<<%s` has no word", (written) => {
    expect(wordOf(`cat <<${written}`)).toBeNull();
  });

  /** The delimiter word of the one here-document `line` opens. */
  function wordOf(line: string) {
    const heredocs = readShellText(line).heredocLines.flatMap((opened) => opened.heredocs);
    expect(heredocs).toHaveLength(1);
    return heredocs[0]?.word;
  }

  it("says where in the text left each operator stood", () => {
    const { stripped, feeds } = splitHeredocs("a <<A | b <<B c\nx\nA\ny\nB\nd <<D\nD\ne");
    expect(stripped).toBe("a  | b  c\nd \ne");
    expect(feeds).toEqual([2, 7, 12]);
  });

  it("a terminator the `)` of its substitution is fused to ends the body there, and the line goes on", () => {
    const line = "x=$(cat <<E\nbody\nE); echo x > a.ts";
    expect(splitHeredocs(line).unparseable).toBe(false);
    expect(extractShellWriteTargets(line)).toEqual(["a.ts"]);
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
    ["a pipe that carries both streams", "cat <<E |& sh"],
    ["a redirect of both streams", "cat <<E &>f | sh"],
    ["one that appends", "cat <<E &>>f | sh"],
  ])("runs through %s", (_name, line) => expect(feeds(line)).toBe(true));

  it.each([
    ["`;`", "cat <<'E'; sh x"],
    ["`&&`", "cat <<'E' && sh"],
    ["`&` after an escaped `>`", "cat <<'E' \\>& sh"],
    ["the `;` after a closed group", "{ cat <<'E'; }; sh"],
    ["the `;` after a group closed in a group", "{ { :; } }; cat <<'E'; sh"],
    ["the `;` after a `case` whose last arm is a group", "case a in a) { :; } esac; cat <<'E'; sh"],
    ["the `;` after an argument spelled `if`", "echo if <<'E'; sh"],
    ["the `;` after a loop", "while :; do :; done; cat <<'E'; sh"],
    ["the `;;` of an arm on a line of its own", "case x in a)\ncat <<'E';; b) sh"],
  ])("ends at %s", (_name, line) => expect(feeds(line)).toBe(false));

  /** The text of each pipe-chain of the one line of `text` that opens a here-document. */
  const chains = (text: string): readonly string[] =>
    readShellText(text).heredocLines.flatMap(({ groups }) => groups.map(({ start, end }) => text.slice(start, end)));

  it.each<[string, string, readonly string[]]>([
    ["at each operator", "a && b || c <<E & d\nE", ["a ", " b ", " c <<E ", " d"]],
    ["at none of the lines before it", "a; b\nc <<E; d\nE", ["c <<E", " d"]],
    ["at the operators of the compound its line starts in", "{ :\na <<E; b\nE\n}", ["a <<E", " b"]],
    ["at none of a compound opened after one closed", "{ :\n}; { a <<E; b; } | c\nE", ["}", " { a <<E; b; } | c"]],
    ["at none of a substitution's, when the line closes a compound", "{ :\n} >$(a; b) <<E\nE", ["} >$(a; b) <<E"]],
    ["at none of a substitution's over two lines", "a $(b\nc) <<E\nE", ["a $(b\nc) <<E"]],
  ])("a line is cut %s", (_name, text, cut) => expect(chains(text)).toEqual(cut));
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
    ["the same in `$[…]`", "echo $['$(rm x)']"],
    ["the same between backticks", "echo $[ '`rm x`' ]"],
    ["the same written in an ANSI-C word", "echo $(( $'\\x24(rm x)' ))"],
    ["the same in an assignment's subscript", "a['$(rm x)']=1"],
    ["the same in an array's", "a=(['$(rm x)']=1)"],
    ["the same in an expansion's subscript", "echo ${a['$(rm x)']}"],
    ["the same in that of an indirection, and past it", "echo ${!a['$(rm x)']}"],
    ["the same in an offset", "echo ${a:'$(rm x)'}"],
    ["the same in a length", "echo ${a:0:'$(rm x)'}"],
    ["the same in an element's offset", "echo ${a[0]:'$(rm x)'}"],
    ["the same in a special parameter's offset", "echo ${@:'$(rm x)'} "],
    ["a quoted subscript of `let`", "let 'a[$(rm x)]=1'"],
    ["the same behind `builtin`, half quoted", "builtin let a'[$(rm x)]=1'"],
    ["a subscript `let` opens unquoted", "let b[0]+a['$(rm x)']=1"],
    ["a quoted subscript in a condition's arithmetic", "[[ 'a[$(rm x)]' -eq 1 ]]"],
    ["the same after `-v`", "[[ -v 'a[$(rm x)]' ]]"],
    ["a `$((` whose commands end elsewhere than its parentheses", "echo $(((ls) # )\n)"],
    ["arithmetic that a comment ends elsewhere, read as commands", "echo $((1 #(\n)))"],
    ["a condition that never closes", "[[ a # ]]"],
    ["the same behind a pipe", "ls | [[ a"],
    ["a `${ …; }` that never closes", "echo ${ ls"],
    ["a substitution behind `$$` in double quotes", "echo \"$$(ls\""],
    ["a `let` behind a redirect", ">f let 'a[$(rm x)]=1'"],
    ["a separator in an array", "a=(1; 2)"],
    ["a redirect in an array", "a=(1 <f)"],
  ])("%s", (_name, line) => expect(readShellText(line).unclosed).toBe(true));

  it.each([
    ["a quote that never closes: one region to the end", "echo 'ls"],
    ["arithmetic", "echo $((x << 2 +\n 3)) $(( (1 + 2) * 3 )) $((1 + $(ls | wc -l)))"],
    ["two subshells fused into `$((`", "echo $((ls); (ls))"],
    ["an array", "a=(1 \"$(ls)\" <(ls) [3]=x)"],
    ["a `${ …; }` around a group", "echo ${ { ls; }; }"],
    ["a quoted `$(` in a regular expression's group", "[[ x =~ ('$('|a) ]]"],
    ["the same in an extended glob", "ls @('$(x)'|b)"],
    ["the same in a text comparison", "[[ x == 'a[$(x)]' ]]"],
    ["the same in a default value", "echo ${x:-'$(x)'} ${x-'$(x)'} ${x:='$(x)'} ${x:?'$(x)'} ${x:+'$(x)'}"],
    ["the same in a pattern", "echo ${x#'$(x)'} ${x/a/'$(x)'} ${x[0]%'$(x)'}"],
    ["the same in a word", "echo '$(x)' a'[$(x)]'"],
    ["the same after `let`'s command", "let a=1; echo 'a[$(x)]'"],
    ["a quoted text of `let` outside a subscript", "let '$(x)'"],
    ["the same in an array's element", "a=('x[$(y)]')"],
    ["an offset", "echo ${a:1} ${a: -1:2}"],
    ["the pid before a brace", "echo $${ x"],
    ["a condition a redirect is fused to", "[[ a ]]&>f"],
    ["a quoted name in a subscript", "a['b c']=1; echo ${a[\"$(ls)\"]} $((a['x']))"],
  ])("not %s", (_name, line) => expect(readShellText(line).unclosed).toBe(false));
});

describe("where a span closes", () => {
  it.each<[string, number]>([
    ["$(echo ')')x", 10],
    ["$(echo $'\\')')x", 13],
    ["$(case a in a) ls;; esac)x", 24],
    ["$((1 + (2)))x", 11],
    // `<((` is no arithmetic, so it holds comments.
    ["<((ls # )\n))x", 11],
  ])("the parenthesis of %s", (text, close) => expect(closingParen(text, 2)).toBe(close));

  it("a brace, past a quoted one", () => expect(closingBrace("${x:-'}'}y", 2)).toBe(8));
  it("a brace of commands, past one that is an argument", () => expect(closingBrace("${ ls } ; }x", 2)).toBe(10));
  it("a backtick, past an escaped one", () => expect(closingBacktick("`a \\` b`c", 1)).toBe(7));
  it("a double quote, past those of a substitution", () => expect(closingDoubleQuote("\"$(echo \"a\")\"b", 1)).toBe(12));

  it.each<[string, boolean]>([
    ["$((1 + 2))", true],
    ["$((a); (b))", false],
    // Bash counts parentheses blind to backticks: this is a command after all.
    ["$((ls `)`))", false],
    ["$((`(`) b)", false],
    ["$(((1) + 2))", true],
    ["$((1 + \\)))", true],
    ["$((\"(\" + 1))", true],
    ["$(\\))", false],
    ["$((1 + 2)", false],
  ])("%s is arithmetic: %s", (text, arithmetic) => {
    expect(isArithmeticExpansion(text, 0, closingParen(text, 2))).toBe(arithmetic);
  });

  it.each<[string, boolean]>([
    ["((1 + 2)) x", true],
    ["((a); (b))", false],
    ["(a)", false],
    ["f((1)))", false],
  ])("%s starts an arithmetic command: %s", (text, arithmetic) => expect(startsArithmeticCommand(text)).toBe(arithmetic));
});
