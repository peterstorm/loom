/**
 * The matching-view layer of the shell grammar: every text bash could form
 * from one command line (quote collapse, parameter-expansion states, brace
 * expansion, single-char classes, substitution outputs) and the glob
 * intersection test against a directory. A guard asks "could this text name
 * that path under ANY of these views?" — reveal-monotonic, fail-closed.
 *
 * Pure. Extracted from core/guard-state-file, whose scope predicates are built
 * on referencesPattern.
 */

import { normalizeShellVariants } from "./shell-normalize";
import { findSubstitutions, outputRendering, renderSubstitutions, type SubstitutionRendering } from "./shell-substitution";
import { holdsAnyTag, holdsRuntimeTag, tagMeaningAt } from "./shell-word-parts";

/** Maximum per-expansion parameter-state views before the guard fails closed. */
const MAX_PARAMETER_VIEWS = 256;

/**
 * Every bounded reveal/empty cross-product for optional parameter words.
 *
 * Choices are per syntax occurrence, not global axes: separate colonless
 * defaults and alternate forms can occupy different states in one real shell
 * invocation. Repeated references to one variable are deliberately allowed to
 * vary independently here; those extra views over-approximate bash and can only
 * arm the guard. `null` means the cross-product exceeded the bound, which the
 * caller treats as a guarded reference rather than silently truncating it.
 */
export function collapseVariants(text: string): readonly string[] | null {
  return normalizeShellVariants(text, 0, MAX_PARAMETER_VIEWS);
}

/** Product of brace-group sizes above which a braced line is deemed
 *  unparseable (fail closed). 8 two-option groups = 256 views. */
const MAX_BRACE_VIEWS = 256;

/** Options of a `{…}` sequence body (`a..c`, `1..3`, `3..1`, `a..y..4`,
 *  `10..1..-3`), or null when the body is not a sequence. Covers the forms
 *  bash expands: alpha and signed-integer endpoints, optionally stepped
 *  (`{x..y..s}`). Direction is taken from the ENDPOINTS (bash ignores the
 *  step's sign — `{1..5..-1}` ascends, `{10..1..3}` descends); the step's
 *  MAGNITUDE is used, and a zero step means a full step-1 enumeration
 *  (verified against real bash). A body whose endpoints mix alpha and
 *  numeric types, or carry any other shape, is literal in bash and returns
 *  null. Numeric step-1 ranges whose enumeration would exceed
 *  MAX_BRACE_VIEWS return null so the caller's bound (expandBraces → null →
 *  fail closed) still engages instead of materializing unbounded views. */
function sequenceOptions(content: string): string[] | null {
  const seq = content.match(/^([A-Za-z]|[+-]?\d+)\.\.([A-Za-z]|[+-]?\d+)(?:\.\.([+-]?\d+))?$/);
  if (seq === null) return null;
  const first = seq[1], second = seq[2], stepText = seq[3];
  const firstIsAlpha = /^[A-Za-z]$/.test(first);
  const secondIsAlpha = /^[A-Za-z]$/.test(second);
  if (firstIsAlpha !== secondIsAlpha) return null; // `{a..10..2}` stays literal in bash
  const magnitude = Math.max(1, Math.abs(parseInt(stepText ?? "1", 10)));
  const out: string[] = [];
  if (firstIsAlpha) {
    const a = first.charCodeAt(0), b = second.charCodeAt(0);
    const direction = a <= b ? 1 : -1;
    for (let c = a; direction > 0 ? c <= b : c >= b; c += direction * magnitude) {
      out.push(String.fromCharCode(c));
    }
    return out;
  }
  const a = parseInt(first, 10), b = parseInt(second, 10);
  const direction = a <= b ? 1 : -1;
  // Zero-padding fidelity (verified against real bash): when either
  // endpoint's digits start with `0`, every produced integer is rendered
  // left-padded so its TOTAL length (sign included) equals the longer RAW
  // endpoint string, exactly as bash does (`{01..100}` → `001 … 100`;
  // `{-5..-01}` → `-05 … -01`). `{0..0}` stays unpadded: a lone `0`
  // endpoint is not a padded form.
  const digits = (s: string): string => s.replace(/^[+-]/, "");
  const padWidth = Math.max(first.length, second.length);
  // An endpoint is a PADDED form only when its own digit run is longer than one
  // AND starts with `0`. Testing `startsWith("0")` alone made a lone `0`
  // endpoint padded whenever its partner was wider: `{0..10}` rendered
  // `00 01 … 10` where bash renders `0 1 … 10`. (`{0..0}` was right by accident
  // — `padWidth > 1` alone caught it — which is why the existing single
  // padded fixture, asserted as `allow`, could never fail.) Pinned by the
  // differential sweep against real bash in
  // `tests/core/guard-state-file-coverage.test.ts`.
  const padded = [first, second].some((s) => digits(s).length > 1 && digits(s).startsWith("0"));
  const render = (c: number): string => {
    if (!padded) return String(c);
    const negative = c < 0;
    const body = String(Math.abs(c)).padStart(padWidth - (negative ? 1 : 0), "0");
    return (negative ? "-" : "") + body;
  };
  for (let c = a; direction > 0 ? c <= b : c >= b; c += direction * magnitude) {
    out.push(render(c));
    if (out.length > MAX_BRACE_VIEWS) return null;
  }
  return out;
}

interface BraceGroup { readonly start: number; readonly end: number; readonly options: readonly string[]; }

/** First EXPANDABLE `{…}` group in text (has a top-level comma, or is a
 *  sequence), depth-aware so nested braces don't split early. A brace with no
 *  matching close, or a `{…}` with neither comma nor sequence, is literal in
 *  bash and skipped. */
function firstBraceGroup(text: string): BraceGroup | null {
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "{") continue;
    let depth = 1, j = i + 1;
    const commas: number[] = [];
    for (; j < text.length; j++) {
      const c = text[j];
      if (c === "{") depth++;
      else if (c === "}") { if (--depth === 0) break; }
      else if (c === "," && depth === 1) commas.push(j);
    }
    if (depth !== 0) continue; // unbalanced from here: this `{` is literal
    const end = j;
    if (commas.length > 0) {
      const options: string[] = [];
      let prev = i + 1;
      for (const cpos of commas) { options.push(text.slice(prev, cpos)); prev = cpos + 1; }
      options.push(text.slice(prev, end));
      return { start: i, end, options };
    }
    const seq = sequenceOptions(text.slice(i + 1, end));
    if (seq) return { start: i, end, options: seq };
    i = end; // non-expandable group: resume scanning after its close
  }
  return null;
}

/**
 * Bounded bash brace expansion of a matching view — expands comma groups
 * (`st{a,a}te` → [`state`]) and sequences (`{a..c}`) into every alternative so
 * a guarded literal fragmented across brace syntax reassembles in at least one
 * view. Reveal-monotonic: every produced string is one bash could form.
 * Returns null when the view count would exceed MAX_BRACE_VIEWS — an unbounded
 * expansion on a guarded-shaped line is nobody's real command; the caller
 * fails closed.
 */
export function expandBraces(text: string): string[] | null {
  const results: string[] = [];
  const stack: string[] = [text];
  for (let cur = stack.pop(); cur !== undefined; cur = stack.pop()) {
    // `cur` has left the stack: it still counts toward the bound.
    if (results.length + stack.length + 1 > MAX_BRACE_VIEWS) return null;
    const group = firstBraceGroup(cur);
    if (group === null) { results.push(cur); continue; }
    for (const opt of group.options) {
      stack.push(cur.slice(0, group.start) + opt + cur.slice(group.end + 1));
    }
  }
  return results;
}

/** `[c]` matches exactly `c`; reveal it in the matching view. Multi-char
 *  (`[ab]`), negated (`[!a]`), and range (`[a-z]`) classes stay for the
 *  glob-intersection test. `/` never appears in a bash glob class operand. */
function collapseSingleCharClass(text: string): string {
  return text.replace(/\[([^!^/\]])\]/g, "$1");
}

/**
 * Is this one character a wildcard stand-in: `*`, `?`, or a tag that stands in
 * like `*` (the codec's `TagMeaning.standsIn`: a substitution's opaque output,
 * which may also produce a leading `.`, segmentGlobMatches)? A stand-in
 * carries no literal text of its own, so a path segment made only of
 * stand-ins names nothing. Every stand-in is a glob.
 */
export const isWildcardStandIn = (character: string): boolean =>
  character === "*" || character === "?" || tagMeaningAt(character)?.standsIn === true;

/** Does the text hold a glob for the guarded-dir intersection: a wildcard
 *  stand-in, or the `[` that opens a bracket expression? */
export const holdsGlob = (text: string): boolean =>
  [...text].some((character) => character === "[" || isWildcardStandIn(character));

/** Does the text hold a tag that stands in like `*` (a substitution's opaque
 *  output)? Text the shell never globs — inside a word, in a program's code —
 *  is a pattern only through such a tag: its own `*`, `?` and `[` are the
 *  characters they spell. */
export const holdsStandInTag = (text: string): boolean =>
  [...text].some((character) => tagMeaningAt(character)?.standsIn === true);

/** Text the shell completes at runtime: an expansion, a backtick, or a tag
 *  the codec says is completed at runtime (a substitution's opaque output). */
export const hasRuntimePart = (word: string): boolean => /[$`]/.test(word) || holdsRuntimeTag(word);

/** Every spelling bash could give one word (quote collapse, parameter
 *  states, brace expansion). Null when the view set is unbounded. */
export function wordViews(word: string): readonly string[] | null {
  const variants = collapseVariants(word);
  if (variants === null) return null;
  const views = new Set<string>();
  for (const variant of variants) {
    const expanded = expandBraces(variant);
    if (expanded === null) return null;
    for (const view of expanded) views.add(view);
  }
  return [...views];
}

/**
 * The one spelling bash gives a word, or null when it has a runtime part, more
 * than one spelling (a brace expansion), or a glob: the word an allowlist may
 * judge by its text, because the shell cannot turn it into something else.
 */
export function staticSpelling(word: string): string | null {
  if (hasRuntimePart(word)) return null;
  const views = wordViews(word);
  return views !== null && views.length === 1 && !holdsGlob(views[0] as string) ? (views[0] as string) : null;
}

/**
 * May a wildcard (`*`, `?`, `[…]`) match a path segment's LEADING `.`? Bash's
 * default (no `dotglob`) — and zsh's (no `GLOB_DOTS`) — is no: the dot must be
 * written explicitly (`.l*`, `.loo?`, `.[l]oom`, `.*`). A command line that so
 * much as names a switch able to flip that (`shopt -s dotglob`, `GLOBIGNORE=`,
 * `BASHOPTS=…`, zsh `setopt globdots`) is judged with wildcards matching dots
 * — fail closed: the guard cannot tell which segment the switch precedes.
 */
export type LeadingDotPolicy = "explicit-only" | "wildcards-match";

const DOT_GLOB_ENABLERS = /dotglob|glob_?dots|GLOBIGNORE|BASHOPTS/i;

export const leadingDotPolicyOf = (command: string): LeadingDotPolicy =>
  DOT_GLOB_ENABLERS.test(command) ? "wildcards-match" : "explicit-only";

/** Under the default policy, can this glob segment's first character match a
 *  literal leading `.`? Only an explicit `.`, a tag that may produce one (the
 *  codec's `TagMeaning.leadingDot`: a substitution's opaque output), or a
 *  non-negated bracket expression listing `.` (POSIX leaves that case
 *  unspecified — fail closed). `*`, `?`, ranges, and negated classes cannot. */
function leadingDotReachable(glob: string): boolean {
  const first = glob[0];
  if (first === "." || tagMeaningAt(first)?.leadingDot === true) return true;
  if (first !== "[") return false;
  const close = glob.indexOf("]", 1);
  if (close === -1) return false; // a lone `[` is the literal `[`, never `.`
  const body = glob.slice(1, close);
  return !body.startsWith("!") && !body.startsWith("^") && body.includes(".");
}

/** A literal character as a pattern matching exactly itself. */
const literalPattern = (c: string): string => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A bracket expression's body (after any `!`/`^`) as the inside of a regex
 *  class, as bash reads it: each character itself, and a range from one
 *  character to another — EMPTY when the second sorts before the first
 *  (`[t-r]` matches nothing, not even t or r; verified against bash 5.3). A
 *  dash first or last is itself. */
function bracketClass(body: string): string {
  const escaped = (c: string): string => c.replace(/[\]\\^[-]/g, "\\$&");
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const from = body[i] as string;
    const to = body[i + 2];
    if (body[i + 1] === "-" && to !== undefined) {
      if (from <= to) out += `${escaped(from)}-${escaped(to)}`;
      i += 2;
    } else {
      out += escaped(from);
    }
  }
  return out;
}

/** fnmatch one path segment: does the glob segment (bash `*`/`?`/`[…]`, none
 *  crossing `/`, plus a tag that stands in like `*`: a substitution's opaque
 *  output) match the literal segment exactly? A tag that does not stand in (a
 *  known word's) matches only itself, as a literal character would. Bash's
 *  leading-dot rule applies unless `policy` says a dotglob switch may be on. A
 *  bracket body is read as bash reads it (`bracketClass`: a reversed range is
 *  empty); a class the regex engine still cannot build fails closed (matches). */
export function segmentGlobMatches(glob: string, literal: string, policy: LeadingDotPolicy): boolean {
  if (policy === "explicit-only" && literal.startsWith(".") && !leadingDotReachable(glob)) return false;
  let re = "^";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    const meaning = tagMeaningAt(c);
    if (meaning !== null) re += meaning.standsIn ? "[^/]*" : literalPattern(c);
    else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "[") {
      const close = glob.indexOf("]", i + 1);
      if (close === -1) { re += "\\["; continue; }
      const body = glob.slice(i + 1, close);
      const negated = body.startsWith("!") || body.startsWith("^");
      const members = bracketClass(negated ? body.slice(1) : body);
      // An empty class matches nothing; negated, it matches any one character.
      re += members === "" ? (negated ? "[^/]" : "(?!)") : `[${negated ? "^" : ""}${members}]`;
      i = close;
    } else {
      re += literalPattern(c);
    }
  }
  re += "$";
  try { return new RegExp(re).test(literal); } catch { return true; }
}

/** A run of the metacharacters that end a bash word where they stand unquoted. */
const WORD_ENDING_METACHARACTERS = /[;&|()<>]+/;

/** Is this path segment nothing but substitution outputs that stand in like `*`,
 *  and the word-ending metacharacters a glued spelling leaves in the uncut
 *  token (`$(cat f)/$(cat g))`)? Neither is text a guarded name holds. */
const onlySubstitutionOutput = (segment: string): boolean =>
  [...segment].every((unit) => tagMeaningAt(unit)?.standsIn === true || WORD_ENDING_METACHARACTERS.test(unit));

/** Could this token — an unquoted glob (star/question/`[…]`) — expand to a
 *  path that reaches AT or INTO one of the given guarded dirs? True when the
 *  dir's segments are a leading fnmatch of the token's, so a globbed state-dir
 *  prefix or a `rm /tmp/<star>` both enter scope even though no literal
 *  survives collapse. `.` segments are dropped first — `./.l*` names exactly
 *  what `.l*` names, so a leading `./` cannot shift the alignment past the
 *  guarded dir.
 *
 *  A token whose every segment is only substitution output (`$(cat f)`,
 *  `./$(a)/$(b)`) names nothing: it carries no literal text, so it could name
 *  any path at all. Matched like `*`, it would put every line that uses a
 *  substitution's output as a word in scope (`kill $(pgrep x)`, every
 *  `for f in $(…); do` loop), because it matches each one-segment guarded
 *  directory (`.loom`). A substitution's output reaches guarded state through
 *  the literal text it completes (`.claude/stat$(printf e)`) or through the
 *  text its body spells (`$(echo .loom)`, the substitutions-literal view), and
 *  both are still read (ADR-0148). */
function tokenGlobHitsGuardedDir(
  token: string,
  dirs: readonly (readonly string[])[],
  policy: LeadingDotPolicy,
): boolean {
  if (!holdsGlob(token)) return false;
  const tok = token.split("/").filter((s) => s !== "" && s !== ".");
  if (tok.every(onlySubstitutionOutput)) return false;
  return dirs.some(
    (dir) => tok.length >= dir.length && dir.every((seg, k) => segmentGlobMatches(tok[k], seg, policy)),
  );
}

/** Each substitution as empty output: the rendering behind `blankSubstitutions`. */
const BLANK: SubstitutionRendering = () => [];

/**
 * A matching view where command/process substitutions and backticks are
 * collapsed to EMPTY — one output a substitution can produce (`$(:)` → "",
 * `` `false` `` → ""). bash reassembles a guarded literal fragmented across
 * such a substitution (`.claude/stat$(:)e` → `.claude/state`), which the
 * substitutions-LITERAL view conceals; testing BOTH views (see
 * referencesPattern) closes that fragmentation channel while the literal view
 * still surfaces a guarded token sitting INSIDE a body, so flattenSubstitutions
 * + recursive judging still engages for a write hidden in a substitution.
 * Reveal-monotonic: emptying a span only JOINS the literal fragments around it,
 * exactly as an empty-output substitution does. Quote-awareness is delegated to
 * findSubstitutions (single quotes suppress substitution; a `'` inside double
 * quotes stays literal); an unclosed opener blanks to end (maximal reveal —
 * decide() fails such unbalanced lines closed anyway).
 *
 * EXPORTED for the walker-divergence property net. */
export function blankSubstitutions(text: string): string {
  return renderSubstitutions(findSubstitutions(text), BLANK);
}

/**
 * A matching view where command/process substitutions and backticks are
 * replaced by their output part (`substitutionOutput`): the substitution
 * WILDCARD (the `opaque` word part, matched like `*` but exempt from the
 * leading-dot rule) for all but the one known word below — modeling the
 * THIRD output channel the empty and literal views miss: a substitution whose
 * runtime output is a NONEMPTY fragment that COMPLETES a guarded literal when
 * concatenated with the literal text around it.
 * `rm -rf .claude/stat$(printf e)` reassembles to
 * `.claude/state` bash-side (verified against real bash), but the empty view
 * DROPS the completing `e` (`.claude/stat` → no match) and the literal view
 * keeps `$(printf e)` inline (no `.claude/state`) — neither models output that
 * ADDS characters joining two literal fragments into a guarded token. Since a
 * substitution's output is not statically knowable, `*` is the fail-closed
 * model: referencesPattern's existing per-segment glob / guarded-dir
 * intersection test then fires whenever the surrounding literal plus the
 * wildcard can reach a guarded path (`.claude/stat*` fnmatches the
 * `.claude/state` dir; `.claude/*` reaches it too). Reveal-monotonic and
 * strictly ADDITIVE — this base is tested ALONGSIDE the empty and literal bases
 * (see referencesPattern), never instead of them, so it can only surface MORE
 * references, never hide one. referencesPattern renders this view and the
 * empty view from ONE walk (`findSubstitutions`), so the completion view
 * cannot diverge from the empty view on where a substitution is. Nested forms (`${x:-$(printf e)}` default,
 * `${PWD:+$(printf e)}` alternate) are covered because the wildcard is left in
 * the default/alternate word for collapseVariants to reveal (`${x:-*}` → `*`).
 *
 * The known word: the one substitution whose output the guard can know is a
 * `cat` quoted heredoc (`staticHeredocCat`) standing as an entire
 * double-quoted word — `gh pr create --body "$(cat <<'EOF' … EOF)"`. Its
 * output is the literal body, one word that joins no adjacent text, so it
 * cannot COMPLETE a guarded literal the way an opaque output can; it stands as
 * the known-word tag, which matches no guarded pattern and can form no
 * redirect, separator, quote or glob. Whether the literal itself names
 * guarded state is still judged: the substitutions-LITERAL view keeps the body
 * text inline, and placeholderFor classifies the body. Every other
 * substitution — an unquoted delimiter, any other command, unquoted or
 * adjacent placement, a literal that starts with `-` — keeps the opaque
 * wildcard. bash 3.2 (macOS `/bin/bash`) mis-parses this form, closing `$(` by
 * quote-tracked paren scanning; an apostrophe in the body is then a syntax
 * error and nothing runs. Any shorter span it could pick still lies inside the
 * body, whose text is judged for guarded references either way.
 *
 * It is the one output rendering (`outputRendering`): the subagent guard's
 * known view of a line renders each substitution the same way.
 */
const WILDCARD: SubstitutionRendering = outputRendering;

/** Characters an unquoted word may hold and still mean exactly themselves:
 *  no expansion, glob, brace, tilde, comment or operator character. */
const LITERAL_UNQUOTED = /^[A-Za-z0-9_.,:/@%+=-]$/;

/** The characters a backslash escapes inside double quotes; before any other
 *  character it stays literal. */
const DOUBLE_QUOTE_ESCAPABLE = new Set(["$", "`", '"', "\\"]);

/**
 * The value of a word bash performs no expansion on, read through its quotes,
 * or null: single-quoted text as written, double-quoted text with no `$` or
 * backtick (and its backslash escapes applied), and unquoted characters from
 * {@link LITERAL_UNQUOTED} or escaped by a backslash. Unlike staticSpelling it
 * reads `'{print $1}'` as `{print $1}` — the `$` is inside single quotes — so
 * a program word can be judged by its text (loom#282). A word holding a
 * substitution's output (an opaque or a known-word part, alone or in a
 * guarded placeholder) has no value the guard read from it, so it is null too.
 */
export function literalSpelling(word: string): string | null {
  if (holdsAnyTag(word)) return null;
  let value = "";
  for (let index = 0; index < word.length; index++) {
    const char = word[index] as string;
    if (char === "'") {
      const close = word.indexOf("'", index + 1);
      if (close === -1) return null;
      value += word.slice(index + 1, close);
      index = close;
    } else if (char === '"') {
      const inner = doubleQuotedValue(word, index + 1);
      if (inner === null) return null;
      value += inner.value;
      index = inner.close;
    } else if (char === "\\") {
      const next = word[index + 1];
      if (next === undefined) return null;
      if (next !== "\n") value += next;
      index++;
    } else if (LITERAL_UNQUOTED.test(char)) {
      value += char;
    } else {
      return null;
    }
  }
  return value;
}

/** The value of a double-quoted region opened before `start` and the index of
 *  its closing quote, or null when it expands something or never closes. */
function doubleQuotedValue(word: string, start: number): Readonly<{ value: string; close: number }> | null {
  let value = "";
  for (let index = start; index < word.length; index++) {
    const char = word[index] as string;
    if (char === '"') return { value, close: index };
    if (char === "$" || char === "`") return null;
    if (char === "\\") {
      const next = word[index + 1];
      if (next === undefined) return null;
      if (DOUBLE_QUOTE_ESCAPABLE.has(next)) { value += next; index++; continue; }
      if (next === "\n") { index++; continue; }
    }
    value += char;
  }
  return null;
}

/** A `.` path segment (`/tmp/./x`), and a segment other than `..` followed by a `..` one (`/tmp/x/../y`). */
const DOT_SEGMENT = /\/\.(?=\/|\s|$)/g;
const PARENT_FOLD = /(^|[/\s])(?!\.\.(?:\/|\s|$))[^/\s]+\/\.\.(?=\/|\s|$)/g;

/**
 * A view with every path's `.` segments dropped and each `..` folded into the
 * segment before it, as the kernel resolves them: `/tmp/./claude-subagents`
 * and `/tmp/x/../claude-subagents` both name the subagent dir, and the front
 * gate must see either spelling as that dir (loom#282). Lexical, so a symlink
 * before a `..` may resolve elsewhere; that only reveals a name the kernel
 * would not reach. referencesPattern tests this view BESIDE the unfolded one,
 * never instead of it, so folding cannot hide a mention.
 */
function foldDotSegments(view: string): string {
  let folded = view;
  for (;;) {
    const next = folded.replace(DOT_SEGMENT, "").replace(PARENT_FOLD, "$1").replace(/\/{2,}/g, "/");
    if (next === folded) return folded;
    folded = next;
  }
}

/**
 * The glob tokens of a matching view: each whitespace-cut token, and beside it
 * each part a word-ending metacharacter cuts from it. bash ends a word at an
 * unquoted `;`, `&`, `|`, `(`, `)`, `<` or `>`, so `(rm -rf .claude/stat*)`
 * globs the word `.claude/stat*`; as one token, the glued `)` would sit in the
 * last path segment and match no guarded name. The view is quote-collapsed, so
 * it cannot tell a quoted metacharacter from an unquoted one: the parts are
 * tested beside the uncut token, never instead of it, and a quoted pattern a
 * program expands itself (`find -path '/tmp/[!;]laude-subagents'`) keeps its
 * reading. Additive, like every base view of referencesPattern (ADR-0148).
 */
const globTokens = (view: string): readonly string[] =>
  view.split(/\s+/).flatMap((token) => {
    const parts = token.split(WORD_ENDING_METACHARACTERS);
    return parts.length > 1 ? [token, ...parts] : [token];
  });

/**
 * Does the text reference a guarded path under EVERY bash word-expansion that
 * can reassemble a guarded literal (quote collapse, substitution-to-empty,
 * brace expansion, single-char class reveal) or reach a guarded directory via a
 * residual glob? Reveal-monotonic and fail-closed: an unbounded brace expansion
 * counts as a reference. This is the front gate and chain/segment scope
 * predicate. THREE substitution base views are tested — substitutions LITERAL
 * (surfaces a guarded token inside a body), substitutions EMPTY (surfaces a
 * literal fragmented across an empty-output `$(…)`/backtick, which joins the
 * fragments bash-side), and substitutions WILDCARD (surfaces a literal
 * COMPLETED by a nonempty substitution output — `.claude/stat$(printf e)` →
 * `.claude/state`, caught as the glob `.claude/stat*` reaching the guarded
 * dir). All three are additive: a reference under any one blocks.
 */
export function referencesPattern(
  text: string,
  pattern: RegExp,
  dirs: readonly (readonly string[])[],
  policy: LeadingDotPolicy,
): boolean {
  const found = findSubstitutions(text);
  const blanked = renderSubstitutions(found, BLANK);
  const completed = renderSubstitutions(found, WILDCARD);
  // Reveal-monotonic bases, deduped: substitutions LITERAL vs EMPTY vs WILDCARD,
  // each under every bounded per-expansion parameter-state cross-product. An
  // unbounded parameter view set fails closed, exactly like brace expansion.
  const variantGroups = [
    collapseVariants(text),
    collapseVariants(blanked),
    collapseVariants(completed),
  ];
  if (variantGroups.some((group) => group === null)) return true;
  const bases = [...new Set(variantGroups.flatMap((group) => group ?? []))];
  for (const base of bases) {
    const views = expandBraces(base);
    if (views === null) return true;
    for (const raw of views) {
      // Bash collapses a run of `/` in a path to one (`/tmp//claude-subagents`
      // → `/tmp/claude-subagents`); reveal it so a doubled slash can't hide the
      // guarded dir literal. Reveal-monotonic — only ever joins path parts.
      const view = collapseSingleCharClass(raw).replace(/\/{2,}/g, "/");
      for (const spelled of [view, foldDotSegments(view)]) {
        if (pattern.test(spelled)) return true;
        for (const token of globTokens(spelled)) {
          if (tokenGlobHitsGuardedDir(token, dirs, policy)) return true;
        }
      }
    }
  }
  return false;
}
