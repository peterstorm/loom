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
 * `$name`), a directory the code works out (`Path("/a/b").parent`), an extended
 * group (`/@(tmp|var)`), options held in a name (`globSync("*", options)`), a named
 * pattern that shares one argument with a literal one (`p || "*.md"`), a renamed
 * import, and an expander the table does not name (Bun's
 * `new Glob("t*").scanSync("/")`).
 *
 * Pure, and bounded on hostile code (`MAX_ARGUMENT_TEXT`, `MAX_DIRECTORIES`,
 * `MAX_DEPTHS`, `MAX_PLACED_PATTERNS`).
 */
import type { LeadingDotPolicy } from "./shell-match-views";

/** One word a call may expand, and whether its wildcards match a leading dot. */
export type ExpandedPattern = Readonly<{ word: string; leadingDot: LeadingDotPolicy }>;

/** What a call expands: a pattern a library reads, a pattern pathlib may read
 *  (`glob` is a name of both), or everything below its directory. */
type Expands = "library-pattern" | "pathlib-or-library-pattern" | "everything-below";

/** One spelling of an expanding call, up to its first argument. */
type ExpandingCall = Readonly<{
  spelling: string;
  expands: Expands;
  /** The arguments that are patterns: `Dir[a, b]` takes one in each, any other call in its first. */
  patternsIn: "first-argument" | "every-argument";
  /** What ends its arguments: the bracket the spelling opened, or the end of the statement. */
  endsAt: "bracket" | "statement";
}>;

const EXPANDING_CALLS: readonly ExpandingCall[] = [
  { spelling: String.raw`rglob\s*\(`, expands: "everything-below", patternsIn: "first-argument", endsAt: "bracket" },
  { spelling: String.raw`glob\s*\(`, expands: "pathlib-or-library-pattern", patternsIn: "first-argument", endsAt: "bracket" },
  { spelling: String.raw`glob[ \t]+(?=["'$@]|q[qw]?[([{<])`, expands: "pathlib-or-library-pattern", patternsIn: "first-argument", endsAt: "statement" },
  { spelling: String.raw`(?:iglob|bsd_glob|globSync|globbySync|fg|fastGlob|globby)\s*\(`, expands: "library-pattern", patternsIn: "first-argument", endsAt: "bracket" },
  { spelling: String.raw`(?:glob|fg|fastGlob|globby)\s*\.\s*sync\s*\(`, expands: "library-pattern", patternsIn: "first-argument", endsAt: "bracket" },
  { spelling: String.raw`Dir\s*\[`, expands: "library-pattern", patternsIn: "every-argument", endsAt: "bracket" },
  { spelling: String.raw`Dir\s*(?:\.|::)\s*glob\s*\(`, expands: "library-pattern", patternsIn: "first-argument", endsAt: "bracket" },
  { spelling: String.raw`Dir\s*(?:\.|::)\s*glob[ \t]+(?=[\w"'$@%:[])`, expands: "library-pattern", patternsIn: "first-argument", endsAt: "statement" },
];

/** Any spelling of the table; the group that matched is its row. */
const EXPANDING_CALL = new RegExp(`(?<![\\w$])(?:${EXPANDING_CALLS.map(({ spelling }) => `(${spelling})`).join("|")})`, "g");

/** Perl's `<…>` file glob where an expression may start. A generic (`List<?>`)
 *  and a comparison open their `<` elsewhere. One inside a regex literal is read
 *  where it follows `(`, `=` or `|`, as an expression's does. */
const ANGLE_GLOB = /(?<=(?:^|[(=,;})&|]|\w\s)\s*)<(?![\s\\])([^<>\n"'`=]+)>/gm;

/** A quoted directory, after the letters of a prefixed literal: its text is the second group. */
const QUOTED_DIRECTORY = "[A-Za-z]{0,2}([\"'`])([^\"'`\\n]*)\\1";

/** What makes a path object of a literal, in Python and Ruby. */
const PATH_OBJECT = String.raw`(?<![\w$])(?:(?:Posix|Pure)?Path|Pathname(?:\s*\.\s*new)?)`;

/** A literal path object anywhere in the code (`root = Path("/")`), with or without parentheses. */
const NAMED_OBJECT = new RegExp(String.raw`${PATH_OBJECT}\s*(?:\(\s*)?${QUOTED_DIRECTORY}`, "g");

/** A change to a literal directory, with or without parentheses, or to a literal path object. */
const CHANGE_OF_DIRECTORY = new RegExp(
  String.raw`(?<![\w$])chdir\s*(?:\(\s*)?(?:${PATH_OBJECT}\s*\(\s*)?${QUOTED_DIRECTORY}`, "g");

/** A name bound to the filesystem root (`top = "/"`), which the code may change
 *  to or walk. The guard refuses any other literal ancestor of a protected
 *  directory by itself, but reads a lone `/` as punctuation. One that is no
 *  whole value (`"/".join(parts)`, `"/" + name`) binds no root. */
const ROOT_BINDING = /[\w\]]\s*:?=\s*[A-Za-z]{0,2}(["'`])(\/[/.]*)\1(?![ \t]*(?:\.(?!freeze\b)|\+))/g;

/** The working directory read as a value, which the code may make a path object
 *  of: `Path()`, `Path.cwd()`, `Dir.pwd`, the getcwd calls, `$ENV{PWD}`. */
const WORKING_DIRECTORY_VALUE =
  /\b(?:Posix|Pure)?Path\s*\(\s*\)|\bcwd\s*\(|\b(?:getcwdb?|getwd|curdir|PWD)\b|\b(?:Dir|Pathname)\s*(?:\.|::)\s*pwd\b/;

/** A literal path object right before the method called on it (`Path("/").glob(`). */
const LITERAL_RECEIVER = new RegExp(String.raw`${PATH_OBJECT}\s*\(\s*${QUOTED_DIRECTORY}\s*\)\s*\.\s*$`);
const MAX_RECEIVER_TEXT = 256;

/** A `glob` called as a method (`root.glob(`; a spread `...glob(` is none), and
 *  the objects whose method is a library's. On any other, it may be pathlib's. */
const METHOD_CALL = /(?<!\.)\.\s*$/;
const LIBRARY_OBJECT = /(?<![\w$])(?:glob|fs|promises|fsPromises)\s*\.\s*$/;

/** The options that make a library's wildcards match a leading dot. One that turns it off counts too. */
const ASKS_FOR_DOTS = /include_hidden|\bdot["']?\s*[:=]|FNM_DOTMATCH/;

/** The argument text read over all calls. The arguments of a call past it are not read. */
const MAX_ARGUMENT_TEXT = 1_000_000;

/** More directories than one real program names (`Directories`). */
const MAX_DIRECTORIES = 64;

/** More patterns, counted once in each of their directories, than one real program expands: they may then be anywhere. */
const MAX_PLACED_PATTERNS = 20_000;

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

/** What one call's argument list spells, or that the budget left it unread. */
type CallArguments =
  | Readonly<{
    kind: "read";
    /** Its string literals; a `continued` one follows a `+` or `.`, so what its text continues is not known. */
    literals: readonly Readonly<{ text: string; continued: boolean }>[];
    /** A pattern of it reads a name and spells no wildcard itself (`p`, and the `p` of `[p, "*.md"]`), or the list never closes. */
    computed: boolean;
    text: string;
  }>
  | Readonly<{ kind: "unread" }>;

/** Follows a call's patterns as its arguments are read, one at a time, and says
 *  whether one of them read a name and spelled no wildcard itself. */
function computedPatterns(patternsIn: ExpandingCall["patternsIn"]) {
  let inPatterns = true;
  let readsName = false;
  let spellsPattern = false;
  let computed = false;
  return {
    name: (): void => { readsName ||= inPatterns; },
    literal: (text: string): void => { spellsPattern ||= holdsPattern(text); },
    /** One pattern ends: was it, or one before it, computed? */
    patternEnds: (): boolean => {
      computed ||= readsName && !spellsPattern;
      readsName = false;
      spellsPattern = false;
      return computed;
    },
    /** One argument ends: the next may be no pattern. */
    argumentEnds: (): void => { inPatterns &&= patternsIn === "every-argument"; },
  };
}

/** The arguments from `start` to the bracket that closes the call, or, for a
 *  call written without one, to the end of its statement. */
function readArguments(code: string, start: number, { patternsIn, endsAt }: ExpandingCall): CallArguments {
  const literals: { text: string; continued: boolean }[] = [];
  const open: string[] = [];
  // The open brackets that are no array's: a comma inside one separates no patterns.
  let groups = 0;
  const patterns = computedPatterns(patternsIn);
  let previous = "";
  let index = start;
  const read = (closed: boolean): CallArguments =>
    ({ kind: "read", literals, computed: patterns.patternEnds() || !closed, text: code.slice(start, index) });
  while (index < code.length) {
    const literal = literalAt(code, index);
    if (literal !== null) {
      // A literal right after another one continues what that one continues.
      literals.push({ text: literal.text, continued: previous === "+" || previous === "." });
      patterns.literal(literal.text);
      index = literal.end;
      continue;
    }
    NAME.lastIndex = index;
    const name = NAME.exec(code)?.[0];
    if (name !== undefined) {
      index += name.length;
      // `r"…"`, `f"…"`: the letters belong to the literal after them.
      if (name.length <= 2 && QUOTES.has(code[index])) continue;
      patterns.name();
      previous = name;
      continue;
    }
    const char = code[index];
    const ends = CLOSING_BRACKETS.has(char) || (endsAt === "statement" && /[\n;{]/.test(char));
    if (open.length === 0 && ends) return read(true);
    if (OPENING_BRACKETS.has(char)) {
      open.push(char);
      if (char !== "[") groups++;
    } else if (CLOSING_BRACKETS.has(char)) {
      if (open.pop() !== "[") groups--;
    } else if (char === "," && groups === 0) {
      patterns.patternEnds();
      if (open.length === 0) patterns.argumentEnds();
    }
    if (!/\s/.test(char)) previous = char;
    index++;
  }
  return read(endsAt === "statement");
}

/** Does the text hold a wildcard, or braces that expand (`{a,b}`, `{a..c}`)?
 *  A lone `{name}` is a value put in. */
const holdsPattern = (text: string): boolean => /[*?[]|\{[^{}]*(?:,|\.\.)/.test(text);

/** The patterns one literal argument may be: itself, and each word of it,
 *  since Perl's `glob` splits its argument at whitespace. */
const argumentPatterns = (text: string): readonly string[] =>
  [...new Set([text, ...text.split(/\s+/)])].filter(holdsPattern);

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
    if (holdsPattern(text) && !/[\s"'`]/.test(text)) found.add(text);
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
  const matchingNone = (text: string): string => text.replace(/\*\*+/g, ".");
  const cut = (index: number): string => {
    const group = word.lastIndexOf("{", index);
    const inGroup = word.lastIndexOf("}", index) < group;
    return `${matchingNone(word.slice(0, inGroup ? group : index))}*`;
  };
  const depths = [...word.matchAll(/\*\*+/g)];
  if (depths.length > MAX_DEPTHS) return [{ word: cut(depths[0].index), leadingDot: "wildcards-match" }];
  return [...depths.map(({ index }) => cut(index)), matchingNone(word)].map((reached) => ({ word: reached, leadingDot }));
}

/** The directories a relative pattern may be expanded in, or that there are
 *  more of them than are read (`MAX_DIRECTORIES`): it may then be any. */
type Directories = Readonly<{ kind: "read"; paths: readonly string[] }> | Readonly<{ kind: "more-than-read" }>;

/** What a pattern may reach when its directories, or all the patterns, are more than are read. */
const ANYWHERE: ExpandedPattern = { word: "/*", leadingDot: "wildcards-match" };

function directoriesOf(paths: readonly string[]): Directories {
  const distinct = [...new Set(paths)];
  return distinct.length > MAX_DIRECTORIES ? { kind: "more-than-read" } : { kind: "read", paths: distinct };
}

/** The directories of every one of `all`. */
function together(all: readonly Directories[]): Directories {
  const read = all.flatMap((directories) => (directories.kind === "read" ? [directories.paths] : []));
  return read.length < all.length ? { kind: "more-than-read" } : directoriesOf(read.flat());
}

/** Is the path the same from every directory? One that starts with `$` is
 *  completed at runtime, so no directory places it. */
const isRooted = (path: string): boolean => /^[/~$]/.test(path);

/** `path` as it is read in `directory`. An empty path or directory is where the code runs. */
function pathIn(directory: string, path: string): string {
  if (directory === WORKING_DIRECTORY || directory === "" || isRooted(path)) return path;
  if (path === WORKING_DIRECTORY || path === "") return directory;
  return directory.endsWith("/") ? `${directory}${path}` : `${directory}/${path}`;
}

/** Each of `paths` as it is read in each of `directories`. */
function within(directories: Directories, paths: readonly string[]): Directories {
  const own = directoriesOf(paths);
  if (own.kind === "more-than-read" || directories.kind === "more-than-read") return { kind: "more-than-read" };
  return directoriesOf(own.paths.flatMap((path) => directories.paths.map((directory) => pathIn(directory, path))));
}

/** Patterns, the directories their calls expand a relative one in, and whether
 *  those calls match a leading dot. */
type Expansion = Readonly<{ patterns: readonly string[]; directories: Directories; leadingDot: LeadingDotPolicy }>;

/** How many words an expansion gives, before `**` is read. */
const placedCount = ({ patterns, directories }: Expansion): number =>
  patterns.length * (directories.kind === "read" ? directories.paths.length : 1);

/** Each pattern of an expansion in each of its directories. One that starts
 *  with a value the code completes at runtime (`$dir/*`) names no known place. */
function expandedWords({ patterns, directories, leadingDot }: Expansion): readonly ExpandedPattern[] {
  const known = patterns.filter((pattern) => !pattern.startsWith("$"));
  if (directories.kind === "more-than-read") {
    return known.flatMap((word) => (isRooted(word) ? withDepth({ word, leadingDot }) : [ANYWHERE]));
  }
  return known.flatMap((pattern) => directories.paths.map((directory) => pathIn(directory, pattern)))
    .filter((word) => !word.startsWith("$"))
    .flatMap((word) => withDepth({ word, leadingDot }));
}

/** The directories a program's code names literally. */
type Places = Readonly<{
  /** Where the code may run: where it starts, each directory it changes to, and `/` where a name holds it. */
  working: Directories;
  /** Where a call may expand a relative pattern: `working`, and each literal path object. */
  named: Directories;
  /** Where an `rglob` whose receiver is no literal walks: `named`, without the
   *  directory the code starts in where the code names a literal path object and
   *  does not read its working directory as a value. */
  walked: Directories;
}>;

const literalsOf = (code: string, spelling: RegExp): readonly string[] => [...code.matchAll(spelling)].map((found) => found[2]);

function placesOf(code: string): Places {
  const changes = [CHANGE_OF_DIRECTORY, ROOT_BINDING].flatMap((spelling) => literalsOf(code, spelling));
  // The order of the changes is not known: a relative one may follow any rooted one.
  const changed = within(directoriesOf([WORKING_DIRECTORY, ...changes.filter(isRooted)]), changes);
  const working = together([directoriesOf([WORKING_DIRECTORY]), changed]);
  const literals = literalsOf(code, NAMED_OBJECT);
  const objects = within(working, literals);
  const named = together([working, objects]);
  const startWalked = literals.length === 0 || WORKING_DIRECTORY_VALUE.test(code);
  return { working, named, walked: startWalked ? named : together([changed, objects]) };
}

/** One call read: what it expands, whether its pattern is computed (any pattern
 *  literal of the code may then be it), and how much argument text it took. */
type ReadCall = Readonly<{ expansion: Expansion; computed: boolean; length: number }>;

/** Do the wildcards of this call match a leading dot? pathlib's do; a library's where the call asks. */
function leadingDotOf(expands: Expands, before: string, args: string): LeadingDotPolicy {
  const pathlib = expands === "pathlib-or-library-pattern" && METHOD_CALL.test(before) && !LIBRARY_OBJECT.test(before);
  return pathlib || ASKS_FOR_DOTS.test(args) ? "wildcards-match" : "explicit-only";
}

function readCall(code: string, found: RegExpExecArray, call: ExpandingCall, places: Places, unread: number): ReadCall {
  const before = code.slice(Math.max(0, found.index - MAX_RECEIVER_TEXT), found.index);
  const literalReceiver = LITERAL_RECEIVER.exec(before)?.[2];
  const receiver = literalReceiver === undefined ? null : within(places.working, [literalReceiver]);
  if (call.expands === "everything-below") {
    return { expansion: { patterns: ["*"], directories: receiver ?? places.walked, leadingDot: "wildcards-match" }, computed: false, length: 0 };
  }
  const args: CallArguments = unread > 0 ? readArguments(code, found.index + found[0].length, call) : { kind: "unread" };
  if (args.kind === "unread") {
    // Its arguments may hold any pattern of the code, and ask for dot names.
    return { expansion: { patterns: [], directories: receiver ?? places.named, leadingDot: "wildcards-match" }, computed: true, length: 0 };
  }
  const known = args.literals.filter(({ continued }) => !continued).map(({ text }) => text);
  const directories = known.filter((text) => !holdsPattern(text));
  return {
    expansion: {
      patterns: known.flatMap(argumentPatterns),
      directories: receiver ?? together([places.named, within(places.working, directories)]),
      leadingDot: leadingDotOf(call.expands, before, args.text),
    },
    computed: args.computed,
    length: args.text.length,
  };
}

/** What the calls whose pattern is computed may expand: any pattern literal of
 *  the code, in their directories, under each call's own leading-dot policy. */
function computedExpansions(code: string, calls: readonly Expansion[]): readonly Expansion[] {
  const patterns = patternLiterals(code);
  return (["explicit-only", "wildcards-match"] as const).map((leadingDot) => {
    const directories = together(calls.filter((call) => call.leadingDot === leadingDot).map((call) => call.directories));
    return { patterns, directories, leadingDot };
  });
}

/**
 * Every pattern the code's expanding calls may expand, each as one word in the
 * directory it is expanded in: a relative pattern stands as written, for the
 * directories the code runs in, and once under each directory the call or the
 * code names (`root_dir="/"`, `{cwd: "/"}`, `root = Path("/")`, `chdir "/"`). A
 * method called on a literal path object (`Path("src").glob("*")`) expands under
 * that object alone, wherever the code runs. Each says whether its wildcards
 * match a leading dot. Code that makes no such call yields none.
 */
export function expandedPatterns(code: string): readonly ExpandedPattern[] {
  const places = placesOf(code);
  const angled = [...code.matchAll(ANGLE_GLOB)].flatMap((found) => argumentPatterns(found[1]));
  const expansions: Expansion[] = [{ patterns: angled, directories: places.named, leadingDot: "explicit-only" }];
  const computedCalls: Expansion[] = [];
  let unread = MAX_ARGUMENT_TEXT;
  for (const found of code.matchAll(EXPANDING_CALL)) {
    for (const call of EXPANDING_CALLS.filter((_, row) => found[row + 1] !== undefined)) {
      const { expansion, computed, length } = readCall(code, found, call, places, unread);
      unread -= length;
      expansions.push(expansion);
      if (computed) computedCalls.push(expansion);
    }
  }
  const all = [...expansions, ...computedExpansions(code, computedCalls)];
  if (all.reduce((count, expansion) => count + placedCount(expansion), 0) > MAX_PLACED_PATTERNS) return [ANYWHERE];
  const words = all.flatMap(expandedWords);
  return [...new Map(words.map((pattern) => [`${pattern.leadingDot} ${pattern.word}`, pattern])).values()];
}
