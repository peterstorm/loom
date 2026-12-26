/**
 * The patterns a program's code expands itself (ADR-0147, loom#418). The shell
 * globs no text inside a program, but a call such as `glob.glob("/t*")` does:
 * it returns `/tmp`, so the code may delete the directory a protected one lies
 * in. Any other `*` in code is text (a Javadoc opener, a regex), so only what a
 * KNOWN expanding call takes is a pattern here.
 *
 * One table names those calls, for every language at once: the guard does not
 * say which interpreter reads the code, and one language's spelling is
 * harmless text in another. A call is found wherever its text stands, a
 * comment or a string included, because telling those apart needs each
 * language's own lexer, and a mistake there would hide a real call.
 *
 * What a pattern reaches is the subagent guard's judgment
 * (core/subagent-authority `codeTouches`). Known gaps, all allowed: a pattern
 * or directory put together at runtime (concatenation, an escape, a leading
 * `$name`), an extended group (`/@(tmp|var)`), options held in a name
 * (`globSync("*", options)`), a renamed import, and an expander the table does
 * not name (Bun's `new Glob("t*").scanSync("/")`).
 *
 * Pure, and bounded on hostile code (`MAX_ARGUMENT_TEXT`, `MAX_DIRECTORIES`,
 * `MAX_DEPTHS`).
 */
import type { LeadingDotPolicy } from "./shell-match-views";

/** One word a call may expand, and whether its wildcards match a leading dot. */
export type ExpandedPattern = Readonly<{ word: string; leadingDot: LeadingDotPolicy }>;

/** An expanding call up to its first argument: a bracketed one (`glob.glob(`,
 *  `globSync(`, `fg.sync(`, Ruby's `Dir[`), or one Ruby or Perl writes with no
 *  bracket (`Dir.glob pat`, `glob "…"`), whose arguments end with the statement. */
const EXPANDING_CALL =
  /(?<![\w$])(?:(?:(?:glob|fg|fastGlob|globby)\s*\.\s*sync|bsd_glob|globSync|globbySync|[ir]?glob|fg|fastGlob|globby)\s*\(|Dir\s*\[|Dir\s*(?:\.|::)\s*glob[ \t]+(?=[\w"'$@%:[])|glob[ \t]+(?=["'$@]|q[qw]?[([{<]))/g;

/** Perl's `<…>` file glob where an expression may start. A generic (`List<?>`),
 *  a comparison and a regex literal open their `<` elsewhere. */
const ANGLE_GLOB = /(?<=(?:^|[(=,;})&|]|\w\s)\s*)<(?![\s\\])([^<>\n"'`=]+)>/gm;

/** A literal directory the code works from: a path object, or a change of directory. */
const NAMED_DIRECTORY =
  /(?<![\w$])(?:(?:Posix|Pure)?Path|Pathname(?:\s*\.\s*new)?|chdir)\s*(?:\(\s*)?[A-Za-z]{0,2}(["'`])([^"'`\n]*)\1/g;

/** The working directory taken as a path object. */
const WORKING_DIRECTORY_OBJECT = /\bPath\s*\(\s*\)|\bcwd\s*\(/;

/** A literal path object right before the method called on it (`Path("/").glob(`). */
const LITERAL_RECEIVER =
  /(?<![\w$])(?:(?:Posix|Pure)?Path|Pathname(?:\s*\.\s*new)?)\s*\(\s*[A-Za-z]{0,2}(["'])([^"'\n]*)\1\s*\)\s*\.\s*$/;
const MAX_RECEIVER_TEXT = 256;

/** A `glob` called as a method (`root.glob(`; a spread `...glob(` is none), and
 *  the objects whose method is a library's. On any other, it may be pathlib's. */
const METHOD_CALL = /(?<!\.)\.\s*$/;
const LIBRARY_OBJECT = /(?<![\w$])(?:glob|fs|promises|fsPromises|Dir)\s*\.\s*$/;

/** The options that make a library's wildcards match a leading dot. One that turns it off counts too. */
const ASKS_FOR_DOTS = /include_hidden|\bdot["']?\s*[:=]|FNM_DOTMATCH/;

/** The argument text read over all calls. A call past it is judged as one whose pattern is computed. */
const MAX_ARGUMENT_TEXT = 1_000_000;

/** More directories than one real program names: its patterns are then judged from `/`, above them all. */
const MAX_DIRECTORIES = 16;

/** More `**` than one real pattern holds: it is then judged from the first, dot names included. */
const MAX_DEPTHS = 8;

/** Where a relative pattern is judged when the code names no other directory. */
const WORKING_DIRECTORY = ".";

const CLOSING: ReadonlyMap<string, string> = new Map([["(", ")"], ["[", "]"], ["{", "}"], ["<", ">"]]);
const OPENING_BRACKETS: ReadonlySet<string> = new Set(["(", "[", "{"]);
const CLOSING_BRACKETS: ReadonlySet<string> = new Set([")", "]", "}"]);
const QUOTES: ReadonlySet<string> = new Set(["'", '"', "`"]);

/** Perl's and Ruby's quoting words: `q{…}`, `qw(…)`, `%w[…]`. */
const QUOTING_WORD = /(?:\bq[qw]?|%[wWqQ])([([{<])/y;
const NAME = /[\w$@]+/y;

/** One string literal: its text as written, and the index after its close. */
type Literal = Readonly<{ text: string; end: number }>;

/** The literal a quoting word opens at `index`, or null. */
function quotingWordAt(code: string, index: number): Literal | null {
  QUOTING_WORD.lastIndex = index;
  const opener = QUOTING_WORD.exec(code);
  if (opener === null) return null;
  const start = index + opener[0].length;
  const close = code.indexOf(CLOSING.get(opener[1]) ?? opener[1], start);
  return close === -1 ? null : { text: code.slice(start, close), end: close + 1 };
}

/** The string literal that opens at `index`, or null. Only a backtick literal
 *  spans lines, so an apostrophe in a comment opens nothing past its own line. */
function literalAt(code: string, index: number): Literal | null {
  const quote = code[index];
  if (!QUOTES.has(quote)) return quotingWordAt(code, index);
  if (code[index - 1] === "\\") return null;
  for (let at = index + 1; at < code.length; at++) {
    if (code[at] === "\\") at++;
    else if (code[at] === quote) return { text: code.slice(index + 1, at), end: at + 1 };
    else if (code[at] === "\n" && quote !== "`") return null;
  }
  return null;
}

/** What one call's argument list spells. */
type CallArguments = Readonly<{
  /** Its string literals; a `continued` one follows a `+` or `.`, so what its text continues is not known. */
  literals: readonly Readonly<{ text: string; continued: boolean }>[];
  /** Its first argument reads a name, or the list was not read to its end. */
  computed: boolean;
  /** How much text was read. */
  length: number;
}>;

const UNREAD: CallArguments = { literals: [], computed: true, length: 0 };

/** The arguments from `start` to the bracket that closes the call, or, for a
 *  call written without one, to the end of its statement. */
function readArguments(code: string, start: number, bracketed: boolean): CallArguments {
  const literals: { text: string; continued: boolean }[] = [];
  let depth = 0;
  let first = true;
  let computed = false;
  let previous = "";
  let index = start;
  while (index < code.length) {
    const literal = literalAt(code, index);
    if (literal !== null) {
      literals.push({ text: literal.text, continued: previous === "+" || previous === "." });
      previous = '"';
      index = literal.end;
      continue;
    }
    NAME.lastIndex = index;
    const name = NAME.exec(code)?.[0];
    if (name !== undefined) {
      index += name.length;
      // `r"…"`, `f"…"`: the letters belong to the literal after them.
      if (name.length <= 2 && QUOTES.has(code[index])) continue;
      computed ||= first;
      previous = name;
      continue;
    }
    const char = code[index];
    const ends = CLOSING_BRACKETS.has(char) || (!bracketed && /[\n;{]/.test(char));
    if (depth === 0 && ends) return { literals, computed, length: index - start };
    if (OPENING_BRACKETS.has(char)) depth++;
    else if (CLOSING_BRACKETS.has(char)) depth--;
    else if (char === "," && depth === 0) first = false;
    if (!/\s/.test(char)) previous = char;
    index++;
  }
  return { literals, computed: computed || bracketed, length: index - start };
}

/** Does the text hold a wildcard, or braces that expand (`{a,b}`, `{a..c}`)?
 *  A lone `{name}` is a value put in. */
const holdsPattern = (text: string): boolean => /[*?[]|\{[^{}]*(?:,|\.\.)/.test(text);

/** The patterns one literal argument may be: itself, and each word of it,
 *  since Perl's `glob` splits its argument at whitespace. */
const argumentPatterns = (text: string): readonly string[] => [text, ...text.split(/\s+/)].filter(holdsPattern);

/**
 * Every pattern-shaped string literal of the code: what a call may expand when
 * its argument is a name (`pat = "/t*"; glob.glob(pat)`). Every quote is tried
 * as an opening one, so an apostrophe in a comment hides no literal after it. A
 * literal holding whitespace or a quote is prose or data, not a path.
 */
function patternLiterals(code: string): readonly string[] {
  const found = new Set<string>();
  for (let index = 0; index < code.length; index++) {
    const text = literalAt(code, index)?.text ?? "";
    if (/[*?[]/.test(text) && !/[\s"'`]/.test(text)) found.add(text);
  }
  return [...found];
}

/**
 * `pattern` with each `**` read as what it reaches. Matching some directories,
 * it goes through one `*` matches there, and everything below that is reached.
 * Matching none, it is `.`, and the rest applies right there: so `**` enters a
 * dot directory only where the next segment names it (`**\/.claude/*`). A `**`
 * inside an open brace group is cut where the group opens.
 */
function withDepth({ word, leadingDot }: ExpandedPattern): readonly ExpandedPattern[] {
  const depths = [...word.matchAll(/\*\*+/g)];
  const cut = (index: number): string => {
    const group = word.lastIndexOf("{", index);
    const inGroup = group !== -1 && word.lastIndexOf("}", index) < group;
    return `${word.slice(0, inGroup ? group : index).replace(/\*\*+/g, ".")}*`;
  };
  if (depths.length > MAX_DEPTHS) return [{ word: cut(depths[0].index), leadingDot: "wildcards-match" }];
  return [...depths.map(({ index }) => cut(index)), word.replace(/\*\*+/g, ".")].map((reached) => ({ word: reached, leadingDot }));
}

/** The distinct directories, or `/` for more than `MAX_DIRECTORIES`. */
function bounded(directories: readonly string[]): readonly string[] {
  const distinct = [...new Set(directories)];
  return distinct.length > MAX_DIRECTORIES ? ["/"] : distinct;
}

/** Patterns, the directories their calls expand a relative one in, and whether
 *  those calls match a leading dot. */
type Expansion = Readonly<{ patterns: readonly string[]; directories: readonly string[]; leadingDot: LeadingDotPolicy }>;

/** `pattern` as it is expanded in `directory` (an empty one is where the code
 *  runs); a rooted pattern is the same everywhere. */
function patternIn(directory: string, pattern: string): string {
  if (directory === WORKING_DIRECTORY || directory === "" || /^[/~$]/.test(pattern)) return pattern;
  return directory.endsWith("/") ? `${directory}${pattern}` : `${directory}/${pattern}`;
}

/** Each pattern of an expansion in each of its directories. One that starts
 *  with a value the code completes at runtime (`$dir/*`) names no known place. */
function expandedWords({ patterns, directories, leadingDot }: Expansion): readonly ExpandedPattern[] {
  const places = bounded(directories);
  return patterns.flatMap((pattern) => places.map((place) => patternIn(place, pattern)))
    .filter((word) => !word.startsWith("$"))
    .flatMap((word) => withDepth({ word, leadingDot }));
}

/** The literal directories of a program: where any call may expand a relative
 *  pattern, and where a method of a path object may. */
type Places = Readonly<{ working: readonly string[]; objects: readonly string[] }>;

function placesOf(code: string): Places {
  const named = bounded([...code.matchAll(NAMED_DIRECTORY)].map((found) => found[2]));
  const working = [WORKING_DIRECTORY, ...named];
  return { working, objects: named.length === 0 || WORKING_DIRECTORY_OBJECT.test(code) ? working : named };
}

/** One call read: what it expands, whether its pattern is computed (any pattern
 *  literal of the code may then be it), and how much argument text it took. */
type ReadCall = Readonly<{ expansion: Expansion; computed: boolean; length: number }>;

/** Do the wildcards of this call match a leading dot? pathlib's do; a library's where the call asks. */
function leadingDotOf(call: string, before: string, args: string): LeadingDotPolicy {
  const pathlib = /^glob\s*(?:\(|$)/.test(call) && METHOD_CALL.test(before) && !LIBRARY_OBJECT.test(before);
  return pathlib || ASKS_FOR_DOTS.test(args) ? "wildcards-match" : "explicit-only";
}

function readCall(code: string, call: RegExpExecArray, places: Places, unread: number): ReadCall {
  const before = code.slice(Math.max(0, call.index - MAX_RECEIVER_TEXT), call.index);
  const receiver = LITERAL_RECEIVER.exec(before)?.[2];
  if (call[0].startsWith("rglob")) {
    // Whatever it is given, `rglob` walks everything below its directory.
    const directories = receiver === undefined ? places.objects : [receiver];
    return { expansion: { patterns: ["*"], directories, leadingDot: "wildcards-match" }, computed: false, length: 0 };
  }
  const start = call.index + call[0].length;
  const { literals, computed, length } = unread > 0 ? readArguments(code, start, /[([]$/.test(call[0])) : UNREAD;
  const known = literals.filter(({ continued }) => !continued).map(({ text }) => text);
  const named = known.filter((text) => !holdsPattern(text));
  return {
    expansion: {
      patterns: known.flatMap(argumentPatterns),
      directories: receiver === undefined ? bounded([...places.working, ...named]) : [receiver],
      // Arguments that were not read may ask for dot names.
      leadingDot: unread > 0 ? leadingDotOf(call[0], before, code.slice(start, start + length)) : "wildcards-match",
    },
    computed: computed && !literals.some(({ text }) => holdsPattern(text)),
    length,
  };
}

/** What the calls whose pattern is computed may expand: any pattern literal of
 *  the code, in their directories, under each call's own leading-dot policy. */
function computedExpansions(code: string, calls: readonly Expansion[]): readonly Expansion[] {
  if (calls.length === 0) return [];
  const patterns = patternLiterals(code);
  return (["explicit-only", "wildcards-match"] as const).map((leadingDot) => {
    const directories = new Set(calls.filter((call) => call.leadingDot === leadingDot).flatMap((call) => call.directories));
    return { patterns, directories: [...directories], leadingDot };
  });
}

/**
 * Every pattern the code's expanding calls may expand, each as one word in the
 * directory it is expanded in: a relative pattern stands as written, for the
 * directories the code runs in, and once under each directory the call or the
 * code names (`root_dir="/"`, `{cwd: "/"}`, `Path("/")`, `chdir "/"`). Each says
 * whether its wildcards match a leading dot. Code that makes no such call yields
 * none.
 */
export function expandedPatterns(code: string): readonly ExpandedPattern[] {
  const calls = [...code.matchAll(EXPANDING_CALL)];
  const angles = [...code.matchAll(ANGLE_GLOB)];
  if (calls.length === 0 && angles.length === 0) return [];
  const places = placesOf(code);
  const angled = angles.flatMap((found) => argumentPatterns(found[1]));
  const expansions: Expansion[] = [{ patterns: angled, directories: places.working, leadingDot: "explicit-only" }];
  const computedCalls: Expansion[] = [];
  let unread = MAX_ARGUMENT_TEXT;
  for (const call of calls) {
    const { expansion, computed, length } = readCall(code, call, places, unread);
    unread -= length;
    expansions.push(expansion);
    if (computed) computedCalls.push(expansion);
  }
  const words = [...expansions, ...computedExpansions(code, computedCalls)].flatMap(expandedWords);
  return [...new Map(words.map((pattern) => [`${pattern.leadingDot} ${pattern.word}`, pattern])).values()];
}
