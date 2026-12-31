/**
 * The plain spelling of a command text (core/shell-line-lexer), one row per
 * rule. The rules themselves are held to real bash in
 * shell-line-lexer.differential.test.ts; these rows say which rule broke, and
 * pin what the walk refuses to read.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { WORDS_LEFT_OUT } from "../../src/core/shell-brace-expansion";
import { plainReading, readingSteps } from "../../src/core/shell-line-lexer";
import { markedLine } from "../fixtures/shell-line-grammar";

/** An operator where a line starts, which bash rejects but in the one condition of the grammar that has it. */
const LEADING_OPERATOR = /(?<!\\)\n(?! && b \]\])(?: ?[&|]| ;|;(?!;))/;

describe("the generated lines", () => {
  it("put no operator after a command that ends its own line (property)", () => {
    fc.assert(fc.property(markedLine, (line) => {
      expect(line).not.toMatch(LEADING_OPERATOR);
    }), { numRuns: 300 });
  });

  it("mark a command's end with the number at its start, and do mark some (property)", () => {
    fc.assert(fc.property(markedLine, (line) => {
      for (const { index, 1: number } of line.matchAll(/ T([0-9]+)_/g)) expect(line.slice(0, index)).toContain(`echo M${number}_`);
    }), { numRuns: 300 });
    expect(fc.sample(markedLine, 100).filter((line) => / T[0-9]+_/.test(line)).length).toBeGreaterThan(10);
  });
});

const spelled = (line: string): string => plainReading(line).text;
const readable = (line: string): boolean => plainReading(line).kind === "readable";

/** `line` as it is read: what a row marks `«…»` is a comment, all spaces; what
 *  it marks `‹…→…›` is spelled otherwise, as written and as kept. */
const marked = (line: string): Readonly<{ written: string; plain: string }> => ({
  written: line.replace(/‹([^→›]*)→[^›]*›/g, "$1").replace(/[«»]/g, ""),
  plain: line.replace(/«([^»]*)»/g, (_all, comment: string) => " ".repeat(comment.length))
    .replace(/‹[^→›]*→([^›]*)›/g, "$1"),
});

const expectSpelled = (line: string): void => {
  const { written, plain } = marked(line);
  expect(plainReading(written)).toEqual({ kind: "readable", text: plain });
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
    ["the same in a redirect's own operand", ">a[0 «# it's»\nls >|a[0 «# it's»\n>&a[0 «# it's»\n‹<&→ 0>&›a[0 «# it's»"],
  ])("%s", (_name, line) => expectSpelled(line));

  it("after a backslash-newline that follows a blank", () => expect(spelled("a \\\n#x'")).toBe("a    "));
  it("there too when the comment ends in a backslash, which joins nothing", () => expect(spelled("a \\\n# b\\\nrm x")).toBe("a     \nrm x"));

  it.each([
    ["inside a word", "a#b $# ${#x} ${x#y} ${x:- ‹#→\\#›} $((16#ff)) {#"],
    ["escaped or quoted", "\\# '#' \"#\" ‹$'#'→'#'› ' #' \" # \""],
    ["after an escaped blank", "a\\ ‹#→\\#›b"],
    ["after a blank that is no shell blank", "a\r‹#→\\#›b \u00a0‹#→\\#›b \v‹#→\\#›b"],
    ["after the `)` of a substitution, which ends no word", "$(x)#y <(x)#y"],
    ["in arithmetic", "((1 + ‹#\n→\\# ›2)) $((1 + ‹#\n→\\# ›2)) $[1 + ‹#\n→\\# ›2]"],
    ["in an assignment's subscript", "a[k ‹#→\\#›]=1 b=([k ‹#→\\#›]=1)"],
    ["in a regular expression's group", "[[ x =~ ( ‹#→\\#›) ]]"],
    ["in a regular expression's group after a `|`, which ends no word of it", "[[ a =~ x‹|→\\|›( ‹#→\\#›) ]]; ls 'b'"],
    ["the same in a function's body", "function f { [[ a =~ x‹|→\\|›( ‹#→\\#›) ]]; ls 'b'; }"],
    ["in an extended glob", "ls @(a‹|→\\|› ‹#→\\#›b)"],
    ["in arithmetic after a command named `[[`: no word is reserved after an assignment", "x=1 [[ || ((1 ‹#→\\#›)); ls 'b'"],
    ["the same after a redirect", ">f [[ || ((1 ‹#→\\#›)); ls 'b'"],
    ["behind a regular expression's group", "[[ a =~ (x)#b ]]"],
    ["in arithmetic inside arithmetic", "((1 + $( ((2 ‹#→\\#›{‹\n→ ›)) )))"],
    ["in an assignment's subscript after two others", "c=1 b=1 a[k ‹#→\\#›]=2"],
    ["in one after a redirect with a descriptor", "2>f a[k ‹#→\\#›]=1; {fd}>f a[k ‹#→\\#›]=1"],
  ])("not %s", (_name, line) => expectSpelled(line));

  /** `[[ a =~ x|( #) ]]` is a condition only where a command starts; read as words it holds a comment. */
  const condition = "[[ a =~ x‹|→\\|›( ‹#→\\#›) ]]";
  it.each([
    ["the condition of an `if`, with no `;`", `if [[ a ]] ‹then→;then› ${condition}; fi`],
    ["a counting loop's header", `for ((i=0‹;→\\;›i<1‹;→\\;›i++)) ‹do→;do› ${condition}; done`],
    ["the pattern of a `case` arm", `case x in (x) ${condition};; esac`],
    ["a function's name, a blank before its `()`", `f () { ${condition}; }`],
    ["a redirect with no operand, which ends with its line", `ls >\n${condition}`],
  ])("a command starts after %s", (_name, line) => expectSpelled(line));

  it("not after a word a backslash-newline continues", () => expect(spelled("a\\\n#b'c'")).toBe("a#b'c'"));

  it.each([
    ["a substitution, whose `)` it does not close", "$(echo a «# )»\necho b)"],
    ["a substitution in double quotes", "\"$(echo a «# \")»\necho b)\""],
    ["a subshell", "(ls «# )»\n)«#x»"],
    ["a group, a loop and an `if`", "{ ls «# it's»\n}; while :; do «# }»\n:; done; if :; then «# fi»\n:; fi"],
  ])("inside %s", (_name, line) => expectSpelled(line));

  it("after a construct the walk is not certain in, once that has closed", () => {
    expectSpelled("[[ a ]] «# it's»\ncase a in (a) ls;; esac «# it's»\na=(1) «# it's»\ncase x in esac «# it's»\n");
  });

  /** Read as reserved words, those of a pattern would leave a `case` open or close one early. */
  it.each([
    ["a later word of a pattern", "case x in (a|case) :;; esac «# it's»"],
    ["a pattern after `;;`", "case x in (a) :;; (case) :;; esac «# it's»"],
    ["a pattern after `;&`", "case x in (a) :;& (case) :;; esac «# it's»"],
    ["a pattern after `;;&`", "case x in (a) :;;& (case) :;; esac «# it's»"],
    ["a pattern on a line of its own", "case x in\n(case) :;; esac «# it's»"],
    ["a pattern fused to the `;;` before it", "case x in (a) :;;(b) :;;esac «# it's»"],
    ["a pattern in parentheses", "case x in (esac) ‹# it's→# it s›\n:;; esac «# it's»"],
  ])("knows where a `case` ends past %s", (_name, line) => expectSpelled(line));

  it("is certain in a subshell that is a function's body", () => expectSpelled("function f() (ls «# it's»\n)"));
});

/** A comment wrongly seen hides commands, so where the walk may be wrong about
 *  one its words stay visible, and nothing in it reaches past its line. */
describe("a comment the walk is not certain of", () => {
  it.each([
    ["in an array", "a=(1 ‹# it's )\n→  it s   ›2)"],
    ["in a condition", "[[ a && ‹# it's ]]→# it s   ›\n b ]]"],
    ["in a condition's group", "[[ ( a ‹# it's ]]→# it s   ›\n) ]]"],
    ["in a case body", "case a in (a) ‹# it's rm→# it s rm›\n ls;; esac"],
    ["in a substitution inside one", "case a in (a) $(ls ‹# it's rm→# it s rm›\n);; esac"],
    ["in a substitution inside an expansion", "${x:-$(ls ‹# it's rm→# it s rm›\n)}"],
    ["in a substitution inside arithmetic, which bash may run as commands", "$(‹→ ›(1 + $(ls ‹# it's rm→# it s rm›\n)))"],
    ["in a `${ …; }`, which bash before 5.3 rejects", "‹${ →$(  ›ls ‹# }'→#   ›\n‹}→)›"],
    ["in two subshells fused into `((`", "(‹→ ›(ls ‹# it's rm→# it s rm›\n) )"],
  ])("%s keeps its words", (_name, line) => expectSpelled(line));

  const inCase = (comment: string, kept = comment): string => `case a in (a) ‹${comment}→${kept}›\n ls;; esac`;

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
  ])("loses what opens %s", (_name, comment, kept) => expectSpelled(inCase(comment, kept)));

  it.each([
    ["plain words", "# see a.ts: 5 < 6 > 4 && x; y | z"],
    ["quotes that close", "# it 'is (' \"so {$x\" "],
    ["an escape", "# don\\'t \\("],
    ["an expansion of a name", "# $x ${y} $1 cost $"],
    ["brackets that close", "# f(a) {b} [c]"],
  ])("keeps %s as written", (_name, comment) => expectSpelled(inCase(comment)));

  it("is read the same a second time", () => {
    const once = spelled("case a in (a) # $(cat <<E `x` it's\nrm x\nE\n;; esac");
    expect(spelled(once)).toBe(once);
  });

  it("makes the text unclosed where bash may read it as text and run on", () => {
    expect(spelled("!( ls # it's rm\n)")).toBe("!( ls # it s rm\n)");
    expect(readable("!( # it's\n)")).toBe(false);
    expect(readable("!( $(ls # it's\n) )")).toBe(false);
    expect(readable("!( # its\n)")).toBe(true);
    expect(readable("${ ls # it's\n}; ((ls # it's\n) ); case a in (a) # it's\n;; esac; a=(1 # it's\n); [[ a # it's\n]]")).toBe(true);
  });
});

describe("where a comment ends", () => {
  it.each([
    ["at the newline, which still separates", "a «# b»\nc"],
    ["at the newline, whatever stands before it", "a «# b\\»\nc"],
    ["at the newline of a CRLF", "a «# b\r»\nc"],
    ["at the text's end", "a «# b»"],
  ])("%s", (_name, line) => expectSpelled(line));

  it("is as long as the comment, so that nothing around it moves (property)", () => {
    const words = fc.array(fc.constantFrom("a", " ", "#", "'", '"', "`", "$(", ")", "${", "\\", "<<E", "((", ";"), { maxLength: 12 }).map((all) => all.join(""));
    fc.assert(fc.property(words, (comment) => {
      expect(spelled(`ls # ${comment}\nls`)).toBe(`ls ${" ".repeat(comment.length + 2)}\nls`);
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
    expect(readable(nested(3000))).toBe(false);
  });

  it("spells braces out to one room for the whole text, those whose words stay as they are written too", () => {
    const group = (options: number): string => `{${"abcdefgh,".repeat(options)}i}`;
    const manyWords = group(40).repeat(2);
    // A cut leaves room for a few words more, so what is asked for behind it is a quarter of the whole room.
    const isCut = (line: string): boolean => spelled(`${line}; echo x/${group(40)}${group(20)}`).endsWith(WORDS_LEFT_OUT);
    // A redirect takes one word, and a path behind a variable stays one: neither is written out, and both were spelled.
    for (const kept of [`ls > ${manyWords}`, `ls $dir/${manyWords}`]) {
      expect(spelled(kept), kept).toBe(kept);
      expect([isCut(kept), isCut(Array.from({ length: 4 }, () => kept).join("; "))], kept).toEqual([false, true]);
    }
    // One of which words were left out stays only where each of them begins with a path: `-c` may be among them.
    const long = `ls $dir/${group(100).repeat(3)}`;
    expect(spelled(long)).toBe(long);
    expect(spelled(`ls {$dir/a,-c}${group(100).repeat(3)}`).endsWith(WORDS_LEFT_OUT)).toBe(true);
  });

  it("counts a step for each character it reads", () => expect(["", "ls", "ls -l"].map(readingSteps)).toEqual([0, 2, 5]));

  const documents = (depth: number): string => (depth === 0 ? "x" : `$((cat <<E\n${documents(depth - 1)}\nE\n) )`);
  it.each([
    ["a here-document", documents(12)],
    ["backticks", `${"$((".repeat(12)}\`echo ${"x".repeat(50)}\`${"))".repeat(12)}`],
  ])("does not read %s again for each walk that passes over it", (_name, line) => {
    expect(readingSteps(line) / line.length).toBeLessThan(STEPS_PER_CHARACTER / 4);
  });

  it("leaves what a person writes far inside the bound", () => {
    const arithmetic = "echo $((1 + $((2 * $((3 - $((4 / $((5))))))))))";
    const substitutions = `echo ${"$(echo ".repeat(12)}x${")".repeat(12)}`;
    const long = "echo $((x + 1)) \"$(ls | wc -l)\" # it's\n".repeat(500);
    const arithmeticCommands = `${"((1 + $( ".repeat(12)}:${" )))".repeat(12)}`;
    const word = `let ${"a".repeat(500)}`;
    for (const line of [arithmetic, substitutions, long, arithmeticCommands, word]) {
      expect(readable(line)).toBe(true);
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
  ])("is joined %s", (_name, line, joined) => expect(spelled(line)).toBe(joined));

  it.each([
    ["in single quotes", "'a\\\nb'"],
    ["in an ANSI-C word, which decodes it", "$'a\\\nb'"],
    ["after an escaped backslash", "a\\\\\nb"],
    ["in a here-document's body", "cat <<'E'\na\\\nE\n"],
  ])("is left as it is %s", (_name, line) => expect(spelled(line)).toBe(line));

  it.each([
    ["in quotes", "`echo 'a\\\nb'`", "$( echo 'ab' )"],
    ["in a comment", "`ls # it's\\\n x`", `$( ls ${" ".repeat("# it's x".length)} )`],
  ])("between backticks is joined even %s", (_name, line, plain) => expect(spelled(line)).toBe(plain));
});

/** The guards' grammar ends a delimiter at a blank only, and a body at the first line that is the delimiter as written. */
describe("a here-document", () => {
  it.each([
    ["a plain delimiter", "cat <<E x\na\nE\nls"],
    ["a quoted one", "cat <<'E'\nit's (\nE\nls"],
    ["a tabbed terminator", "cat <<-E\n\tx\n\tE\nls"],
    ["two of them", "cat <<A <<B\na\nA\nb\nB\nls"],
    ["one that ends with the text", "cat <<E\nx\nE"],
    ["one that its body never ends", "cat <<E\nx\nls"],
    ["a here-string", "cat <<<E\nls\nE"],
    ["one behind a comment that names another", "cat <<E «# <<F it's»\nx\nE\nls"],
  ])("keeps %s", (_name, line) => expectSpelled(line));

  it.each([
    ["a delimiter fused to an operator", "cat <<E;ls\nx\nE\nls", "cat <<E0 ;ls\nx\nE0\nls"],
    ["one that a quote cuts", "cat <<a'b'c\nx\nabc\nls", "cat <<'E0' \nx\nE0\nls"],
    ["one written as an escape", "cat <<\\E\nx\nE\nls", "cat <<'E0' \nx\nE0\nls"],
    ["one written in ANSI-C", "cat <<$'\\x45'\nx\nE\nls", "cat <<'E0' \nx\nE0\nls"],
    ["one with escapes in double quotes", "cat <<\"a\\\"b\\c\"\nx\na\"b\\c\nls", "cat <<'E0' \nx\nE0\nls"],
    ["one in a translated string", "cat <<$\"F\"\nx\nF\nls", "cat <<'E0' \nx\nE0\nls"],
    ["one that holds a parameter", "cat <<$x\nx\n$x\nls", "cat <<E0 \nx\nE0\nls"],
    ["one that holds backticks", "cat <<`a b`c\nx\n`a b`c\nls", "cat <<E0 \nx\nE0\nls"],
    ["one that holds a substitution", "cat <<$(a b)c\nx\n$(a b)c\nls", "cat <<E0 \nx\nE0\nls"],
    ["one that holds a process substitution", "cat <<a<(b c)\nx\na<(b c)\nls", "cat <<E0 \nx\nE0\nls"],
    ["one that holds an expansion", "cat <<${a:-b c}d\nx\n${a:-b c}d\nls", "cat <<E0 \nx\nE0\nls"],
    ["one that holds arithmetic", "cat <<$[a b]\nx\n$[a b]\nls", "cat <<E0 \nx\nE0\nls"],
    ["an empty one", "cat <<''\nx\n\nls", "cat <<'E0' \nx\nE0\nls"],
    ["one of two words", "cat <<'E x'\nx\nE x\nls", "cat <<'E0' \nx\nE0\nls"],
    ["blanks and a continued line before it", "cat << \\\n E\nx\nE\nls", "cat <<E0 \nx\nE0\nls"],
    ["a terminator that a continued line joins", "cat <<E\nx\nE\\\n\nls", "cat <<E0 \nx\nE0\nls"],
    ["a line that a continued one makes no terminator", "cat <<E\nx\\\nE\nE\nls", "cat <<E\nxE\nE\nls"],
    ["a terminator that a `)` is fused to", "x=$(cat <<E\nx\nE); ls", "x=$(cat <<E0 \nx\nE0\n); ls"],
    ["one that its body never ends", "cat <<E;ls\nx", "cat <<E0 ;ls\nx"],
    ["the same where quotes hide the continued line that makes it so", "cat <<E\n$(echo 'a\\\nE\n')\nls", "cat <<E0 \n$(echo 'a\\\nE\n')\nls"],
    ["one in what looks like arithmetic, which is walked more than once", "x=$((cat <<E;ls\nx\nE\n) )", "x=$( (cat <<E0 ;ls\nx\nE0\n) )"],
    ["a delimiter whose first spellings the text holds", "cat <<E;ls\nE0 E1\nE\nls", "cat <<E2 ;ls\nE0 E1\nE2\nls"],
    ["the tabs of its terminator", "cat <<-E;ls\n\tx\n\tE\nls", "cat <<-E0 ;ls\n\tx\nE0\nls"],
  ])("spells %s plainly", (_name, line, plain) => expect(plainReading(line)).toEqual({ kind: "readable", text: plain }));

  it.each(["", ";ls", "'E", "\"E", "`E", "$(E", "${E", "$[E"])("is unreadable with no word: `<<%s`", (written) => {
    expect(readable(`cat <<${written}\nx`)).toBe(false);
  });

  it.each<[string, boolean]>([
    ["$(a;b)", false], ["$(a|b)", false], ["x<(a&&b)", false], [">(a >b)", false], ["$( a)", false], ["$(a  b)", false],
    ["$(a)", true], ["$(a b)", true], ["x<(./a-b.c d)", true], ["$((1;2))", true],
  ])("reads a delimiter only where bash looks for it as it is written: %s", (delimiter, isKnown) => {
    expect(readable(`cat <<${delimiter}\nx\n${delimiter}\nls`)).toBe(isKnown);
  });

  it.each([
    ["backticks", "cat <<E\n`ls`\nE", "cat <<E\n$( ls )\nE"],
    ["a comment in a substitution, not one beside it", "cat <<E\n# it's \"$(ls # it's\n)\nE", `cat <<E\n# it's "$(ls ${" ".repeat(6)}\n)\nE`],
    ["a here-document in a substitution", "cat <<E\n$(cat <<F;ls\nx\nF\n)\nE", "cat <<E\n$(cat <<E0 ;ls\nx\nE0\n)\nE"],
    ["a continued line in a substitution", "cat <<E\n$(l\\\ns)\nE", "cat <<E\n$(ls)\nE"],
  ])("has what bash expands in its body read: %s", (_name, line, plain) => expect(spelled(line)).toBe(plain));

  it("has nothing in its body read under a quoted delimiter", () => expectSpelled("cat <<'E'\n`ls` $(ls # it's\n$(\nE\nls"));
  it("is unreadable when a substitution in its body never closes", () => expect(readable("cat <<E\n$(ls\nE")).toBe(false));

  it.each([
    ["an apostrophe", "it's\n", "", "'\n"],
    ["a double quote", "a \" b\n", "", "\"\n"],
    ["a backtick", "a ` b\n", "", "`\n"],
    ["quotes that pair up only outside double quotes", "' \" '\n", "", "\"'\"\n"],
    ["a parenthesis that closes", "1) a\n2) b\n", "((\n", ""],
    ["one that opens", "(a (b\n", "", "))\n"],
    ["both, the wrong way round", ") (\n", "(\n", ")\n"],
    ["nothing odd", "it 'is' (ok) \"so\"\n", "", ""],
    ["an escaped quote", "\\' \\( a\n", "", ""],
  ])("inside a substitution pairs up %s", (_name, body, before, after) => {
    expect(spelled(`x=$(cat <<'E'\n${body}E\n)`)).toBe(`x=$(cat <<'E'\n${before}${body}${after}E\n)`);
    expect(spelled(`cat <<'E'\n${body}E\n`)).toBe(`cat <<'E'\n${body}E\n`);
  });
});

/** The guards' grammar takes the text's nearest newline for the end, and the start, of a line that opens a here-document. */
describe("a line that opens a here-document holds no other newline", () => {
  it.each([
    ["in single quotes", "sh -s 'a\nb' <<E\nx\nE", "sh -s 'a'$'\\n''b' <<E\nx\nE"],
    ["in double quotes, after it", "sh <<E -s \"a\nb\"\nx\nE", "sh <<E -s \"a\"$'\\n'\"b\"\nx\nE"],
    ["in an ANSI-C word", "sh $'a\nb' <<E\nx\nE", "sh $'a\\nb' <<E\nx\nE"],
    ["in an expansion", "sh ${x:-a\nb} <<E\nx\nE", "sh ${x:-a b} <<E\nx\nE"],
    ["in arithmetic", "sh $((1 +\n2)) <<E\nx\nE", "sh $((1 + 2)) <<E\nx\nE"],
    ["in a substitution", "sh \"$(\nls\n)\" <<E\nx\nE", ": $(\nls\n)\nsh \"$(:)\" <<E\nx\nE"],
    ["in two", "sh <(\nls\n) `a\nb` <<E\nx\nE", ": <(\nls\n) $( a\nb )\nsh $(:) $(:) <<E\nx\nE"],
    ["in a `${ …; }`", "sh ${ ls\n} <<E\nx\nE", ": $(  ls\n)\nsh $(:) <<E\nx\nE"],
    ["in a substitution's own here-document", "sh \"$(cat <<'F'\ny\nF\n)\" <<E\nx\nE", ": $(cat <<'F'\ny\nF\n)\nsh \"$(:)\" <<E\nx\nE"],
    ["on its own line only", "a 'b\nc'\nsh \"$(\nls)\" <<E\nx\nE\nd 'e\nf'", "a 'b\nc'\n: $(\nls)\nsh \"$(:)\" <<E\nx\nE\nd 'e\nf'"],
    ["in a substitution around it", "x=$(sh \"$(\nls)\" <<E\nx\nE\n)", "x=$(: $(\nls)\nsh \"$(:)\" <<E\nx\nE\n)"],
    ["in the body of another", "cat <<E\n$(sh \"$(\nls)\" <<F\nx\nF\n)\nE", "cat <<E\n$(: $(\nls)\nsh \"$(:)\" <<F\nx\nF\n)\nE"],
  ])("%s", (_name, line, plain) => expect(plainReading(line)).toEqual({ kind: "readable", text: plain }));

  it("and other lines keep theirs", () => expectSpelled("a 'b\nc' \"d\ne\" $(\nls) \"${x:-a\nb}\""));
});

describe("what the guards' grammar reads otherwise", () => {
  it.each([
    ["backticks", "a `ls` b", "a $( ls ) b"],
    ["backticks in backticks", "`a \\`b \\\\\\`c\\\\\\`\\``", "$( a $( b $( c ) ) )"],
    ["escapes between backticks", "`echo \\$x \\\\ \\a \\\"`", "$( echo $x \\ \\a \\\" )"],
    ["the same in double quotes, where a quote loses its backslash too", "\"`echo \\\"a\\\"`\"", "\"$( echo \"a\" )\""],
    ["backticks in a substitution in double quotes, which no longer stand in them", "\"$(`echo \\\"`)\"", "\"$($( echo \\\" ))\""],
    ["a here-document between backticks", "`cat <<E\nx\nE`", "$( cat <<E\nx\nE\n)"],
    ["a comment between backticks", "`ls # it's`", `$( ls ${" ".repeat(6)} )`],
    ["a `${ …; }`", "a${ ls; }b", "a$(  ls; )b"],
    ["one that keeps its value", "${| ls; }", "$(  ls; )"],
    ["a `$((` that is no arithmetic", "echo $((ls); ls)", "echo $( (ls); ls)"],
    ["a `((` that is none", "((ls); ls)", "( (ls); ls)"],
    ["an ANSI-C word", "a $'b\\'c' $'\\x41'", "a 'b'\\''c' 'A'"],
    ["one of several lines", "a $'b\\n\\'c'", "a $'b\\n\\047c'"],
    ["the pattern of a `case` arm", "case x in a|b) ls;; (c) ls;; d) ls;; esac", "case x in (a|b) ls;; (c) ls;; (d) ls;; esac"],
    ["a shift", "a[1<<2]=1 echo $((1<<2)) $[1<<2] ${x:1<<2} ${x#<<}; ((1<<2))", "a[1\\<\\<2]=1 echo $((1\\<\\<2)) $[1\\<\\<2] ${x:1\\<\\<2} ${x#\\<\\<}; ((1\\<\\<2))"],
    ["a quoted apostrophe in quotes in quotes", "\"$(echo \"it's\" 'a\"b\\c')\"", "\"$(echo \"it\"\\'\"s\" 'a'\\\"'b'\\\\'c')\""],
    ["the same between backticks in double quotes", "\"`echo \"it's\"`\"", "\"$( echo \"it\"\\'\"s\" )\""],
    ["a here-document's odd quote between backticks", "`cat <<'E'\nit's\nE`", "$( cat <<'E'\nit's\n'\nE\n)"],
    ["here-documents in one another, each under a delimiter of its own", "cat <<A;x\n$(cat <<B;y\nb\nB\n)\nA", "cat <<E1 ;x\n$(cat <<E0 ;y\nb\nE0\n)\nE1\n"],
    ["parentheses there", "\"${x:-\"a(b)\"}\"", "\"${x:-\"a\"\\(\"b\"\\)\"\"}\""],
  ])("%s", (_name, line, plain) => expect(plainReading(line)).toEqual({ kind: "readable", text: plain }));

  it("leaves the same alone where nothing misreads it", () => {
    expectSpelled("a \"it's (b) \\\" $(echo x)\" $(echo \"it's\") 'a\"b\\' $((1 + 2)) ((1)) \"$'x'\" $(echo 'a\"b' \"(\") \\` '`'");
  });

  /** Text of a word to bash, and the end of a command or a comment to a scanner that knows quotes alone. */
  it.each([
    ["an expansion", "${x:-a‹;→\\;› b ‹&→\\&›‹&→\\&› c ‹|→\\|› d‹\n→ ›e}"],
    ["arithmetic", "((a ‹&→\\&›‹&→\\&› b ‹|→\\|› c)) $[1 ‹|→\\|› 2]"],
    ["a subscript", "a[1 ‹&→\\&›‹&→\\&› b]=1"],
    ["an extended glob", "ls @(a‹;→\\;› b)"],
    ["quotes within the quotes of an expansion", "\"${x:-\"a‹;→\"\\;\"› b‹\n→\"$'\\n'\"›c‹#→\"\\#\"›\"}\""],
    ["an array, whose lines are one command", "a=(1‹\n→ ›2)"],
  ])("escapes what ends a command in %s", (_name, line) => expectSpelled(line));

  it("leaves what double quotes hold already, and what a substitution there does too", () => {
    expectSpelled("\"${x:-a; b | c #}\" \"$(echo \"a; b #\")\"");
  });

  it.each([
    ["closing a descriptor, which is whole", "a 2>&-« »« #x»", "a 2>&-   #x"],
  ])("knows a redirect %s", () => {
    expect(spelled("a 2>&-#x'\nb")).toBe("a 2>&-    \nb");
    expect(spelled(">&-ls <&-")).toBe(">&- ls  0>&- ");
    expect(spelled("ls 3<&4 <&5")).toBe("ls 3>&4  0>&5");
    expect(spelled("ls <&3- a <&3-a")).toBe("ls  0>&3  a  0>&3-a");
    expect(spelled("ls &># it's\nls")).toBe("ls &>      \nls");
  });

  it("refuses the here-document of what looks like arithmetic, whose body bash runs", () => {
    expect(readable("((: <<'E'\nls\nE\n) )")).toBe(false);
    expect(readable("((: <<< x) )")).toBe(true);
    expect(readable("( (: <<'E'\nls\nE\n) )")).toBe(true);
  });

  it("refuses a process substitution in an expansion between double quotes, which bash may run", () => {
    expect(readable("echo \"${x-<(ls)}\"")).toBe(false);
    expect(readable("echo ${x-<(ls)}")).toBe(true);
  });

  it("joins the lines of a double-quoted delimiter, and refuses another that spans them", () => {
    expect(spelled("cat <<\"A\\\nB\"\nx\nAB\nls")).toBe("cat <<'E0' \nx\nE0\nls");
    expect(readable("cat <<'A\nB'\nx\nAB\nls")).toBe(false);
  });

  it("spells a readable text as a readable one (property)", () => {
    fc.assert(fc.property(markedLine, (line) => {
      if (readable(line)) expect(readable(spelled(line))).toBe(true);
    }), { numRuns: 300 });
  }, 60_000);
});

/** What a guard searches for its names when no reading can be trusted. */
describe("the spellings of an unreadable text", () => {
  const spellings = (line: string): readonly string[] => {
    const reading = plainReading(line);
    return reading.kind === "unreadable" ? reading.spellings : [];
  };

  it("are the text as written, with its quotes gone and with them blanks", () => {
    expect(spellings("a=(& 'x\nrm /aud\"\"its # y")).toEqual(["a=(& 'x\nrm /aud\"\"its # y", "a=   x\nrm /audits   y", "a=    x\nrm /aud  its   y"]);
  });

  it("group no word, and hold no comment that would end the search", () => {
    for (const spelling of spellings("$(a`b${c}[d]<e>f;g&h|i#j\\").slice(1)) expect(spelling).toMatch(/^[a-j ]+$/);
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
    ["the same in `$[…]`", "echo $['$(rm x)']"],
    ["the same between backticks", "echo $[ '`rm x`' ]"],
    ["the same written in an ANSI-C word", "echo $(( $'\\x24(rm x)' ))"],
    ["the same in an assignment's subscript", "a['$(rm x)']=1"],
    ["the same in an array's", "a=(['$(rm x)']=1)"],
    ["a here-document whose line ends in an array: bash loses its delimiter", "cat <<E; a=(1\nx\nE\n2)\nrm x"],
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
    ["an array behind a command that declares none", "echo b=(x)"],
  ])("%s", (_name, line) => expect(readable(line)).toBe(false));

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
  ])("not %s", (_name, line) => expect(readable(line)).toBe(true));
});

