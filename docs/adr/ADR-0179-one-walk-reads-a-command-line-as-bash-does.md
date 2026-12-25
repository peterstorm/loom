# ADR-0179: One walk reads a command line as bash does

## Status
Accepted (2026-12-25). Extends
[ADR-0147](ADR-0147-the-subagent-guard-reads-text-and-code-as-bash-does.md) from the text inside a word to the line.

## Context
Every Bash guard and recorder reads a command through one shell grammar, and that grammar knew neither a comment nor
an ANSI-C quoted word nor, at the head of a command, a continued line. Each of these hid the command after it:

- `echo hi # it's`, a newline, then any command. The apostrophe opened a quote that ran over the newline.
- `echo $'\'' ; any command #'`. The quote closed one character early, and the command stood inside the next one.
- `true && \`, a newline, then any command. The backslash-newline was read as part of the command's name.

The subagent authority guard and the state-file guard allowed such a command, the write recorder minted no write for
it, and the test recorder credited the exit of a later command to the tests. An ordinary comment with an apostrophe
was enough.

The cause was one question asked in many places. Where a comment starts depends on whether a word is in progress, and
that depends on every quote, `$(…)`, `${…}`, `((…))`, `[[ … ]]`, `case` pattern and here-document before it. Five
scanners each answered a part: the quote lexer, two span closers, the here-document pass and the comment stripper.

## Options Considered
1. **Teach the quote lexer comments and ANSI-C quotes.**
   - Pros: small.
   - Cons: callers start it in the middle of a text and hand it cut pieces. A piece has lost what decides whether its
     `#` opens a comment: ` # } > f`, cut out of `${x:-a; # } > f`, would hide a redirect bash performs.
2. **Judge two readings, with and without comments, and refuse when either is refused.**
   - Pros: hides nothing.
   - Cons: refuses ordinary commands for what their comments mention, and doubles with every ambiguity.
3. **One walk that knows where bash is, and comments removed once, at the entry (chosen).**
   - Pros: one rule per question; the scanners below stay as simple as they were.
   - Cons: the walk models more of bash's grammar than any scanner did.

## Decision
**`core/shell-line-lexer.ts` is the one walk that knows where in a command text bash is. Comments are blanked and
continued lines joined once, where a whole text enters the grammar.**

- `readShellText` returns the text with its continued lines joined and its comments taken out, its here-documents with the
  pipe-chain each stands in, and whether it is `unclosed`. It is called wherever a whole text enters: by the
  here-document pass (`splitHeredocs`) for a command and each shell text inside it, by `inlineProgramRun` for the program
  of a `bash -c`, by the two readers of an `eval` program, by the engine-run reader, and by the authority guard for the
  text it searches without its quoting.
- The text it returns has its own type, `ReadText`. Only `readShellText` mints one. Three operations derive one
  from another, and none takes a new text from its caller: `readSlice` cuts, `readWithout` cuts out, and
  `readWithStandIns` puts word parts in place of a stretch. The segment splitter, the substitution scanner and the pipe-chain readers take nothing else, so no piece cut
  from a line is ever searched for comments: a `#` in it is text.
- The walk itself cuts a line into the pipe-chains its here-documents belong to. No second scan can skip a different
  span (`$[0 ; # ]`, `a[0 ; 1]=x`) and lose the `| sh` that runs a body.
- The span closers (`closingParen`, `closingBrace`, `closingDoubleQuote`) are the same walk, so a `)` in a comment, a
  `case` pattern or a here-document closes nothing. `closingBacktick` is not: bash ends a backtick at the next unescaped
  one, even inside a comment, so it only skips escapes. `lexShellQuotes` ends each region where they do.
- What a stage of a pipe reads is a fact of its type. The test classifier cuts here-documents out of the commands it
  returns, and `tail -5 <<E` then read as `tail -5`: Pi took text written in the command for the output of the tests.
  A `LineCommand` carries its `stdin`, `inherited` or `here-document`, and Pi credits a run's exit through a `tail` or
  `tee` only when it inherits it. `ClassifiedTestCommand` is the commands `before` the test, the `test` and those
  `after` it, so no position can contradict another.
- `core/shell-ansi-c.ts` stays the one reader of `$'…'`.

**A comment wrongly seen hides every command after it on its line, so a comment is erased only where the walk is
certain.** It is certain when everything open around the `#` is plain command text: a line, a substitution, a subshell,
a group, a loop, an `if`, a double quote around a substitution. The first version did the reverse: it erased everywhere
but in one listed construct, and `[[ a =~ x|( #) ]]; cmd` hid `cmd` because the regular expression was not on the list.

**A comment the walk is not certain of is judged, and opens nothing its line does not close.** It stands inside a
condition, an array, a `case`, an expansion, arithmetic, or a construct bash may read otherwise. Its words stay visible,
since bash may run them. But the commands below it are as real, and a later scan that read `$(cat <<E` out of
`case x in x) : # $(cat <<E` took them for a here-document's data. The rule:
- A comment that plainly closes all it opens stays as written: words, closed quotes with no substitution in them,
  `${name}`, brackets around ordinary characters.
- Any other stays without what opens anything. A `$(`, `<(`, `>(`, `(`, `)` or backtick becomes a `;`, so a command
  inside it is still read as one. A quote, a backslash, a brace, a bracket, a `${`, a `$[` or a `<<` becomes a blank.
- Where bash may read the `#` as the text of a pattern (`!( … # …`), it may run on past the line, and the text is also
  `unclosed`. Marking every such comment `unclosed` was tried and refused too much that is plain.

**Where the text does not say what bash does, the reading is the one that hides no command:**

- `!( … # …` is a negated subshell or, with extended globs on, a pattern. The walk is not certain in it.
- `${ cmd; }` and `${|cmd; }` are substitutions in bash 5.3 and an error before it. They are read as substitutions, by
  the normalizer too: it once dropped the span as an empty expansion.
- A reserved word is one only where a command starts. After an assignment or a redirect `[[`, `case` and `{` are names
  (`x=1 [[ || ((1 #)); cmd`).
- Text bash rejects, or may read in a way the walk does not follow, is `unclosed`: a substitution or condition that
  never closes, an operator inside `a=(…)`, a here-document closed on its opener's line inside `$(…)`, a substitution in
  single quotes inside arithmetic, a `$((` that ends in two places. Arithmetic is `((…))`, `$((…))`, `$[…]`, the offset
  of `${x:…}`, every subscript, and a subscript in a word that `let` or a condition evaluates; a regular expression's
  group and an extended glob are not, and their quotes quote. A subscript may be an associative array's, whose quotes
  quote too; the text does not say, so it is read as arithmetic. Bash's recovery after a syntax error (it may drop
  one line and run the next) is not modelled.
- What a reading costs is bounded by the length of the text: 200 levels of nesting, 64 steps a character. Text past
  either bound is `unclosed`. Deciding a `$((` takes a walk of its own, and without the bound a line of nested ones took
  time in the square of its length.

**A guard refuses unparseable text that names what it protects, anywhere in the text.** No quote, comment or
here-document body in such text can be trusted to be data. Both Bash guards match the whole command as written and
with the quoting and grouping characters taken out, so a path inside `${a['$(rm …)']}` counts too. The attesting Bash guard decides
through the authority guard, so it refuses the same way. A program inside a readable line (`bash -c`, `eval`) that does
not parse counts as one that does its worst: it reads its stdin as commands, or moves the directory and rebinds names.

**The state-file guard judges the body of every substitution before anything else.** Its first question, whether the
line mentions guarded state at all, reads each word as the shell expands it, and an expansion may drop the text a
command ran inside it. A body is now a command of its own whatever word holds it.

**The write recorder cannot say "unparseable".** `extractShellWriteTargets` returns a list of paths, and for such text
the list may miss a write. It is a record of what was seen, never a permission. What follows from a missed write:
- The artifact veto does not fire for a report the agent wrote that way, so the report may count as a test's own.
- A test pass is not demoted for a file written after it that way.
- The guards cover neither: they protect fixed paths, and these are ordinary ones.

The same holds for every write the recorder does not read (`sed -i`, an interpreter, `bash -c '…'`), so unparseable
text opens nothing a plainer command does not. Closing it for unparseable text needs a fact the recorder has no kind
for: beside its `FileWrite`s, that the writes of a command are unknown, which the veto and the demotion then read as a
write to any path. Test classification and the engine-run reader refuse unparseable text themselves.

## Consequences

**Positive:**
- A comment, an ANSI-C word or a continued line hides no command from a guard or a recorder, on either harness.
- A `#` in a comment no longer opens a here-document, and `((1 << 2))` no longer does.
- A second here-document after a multi-line `"$(cat <<'EOF' …)"` is read from its own first line. It was read from the
  wrong one, and a script fed to `sh` that way was not judged.
- `tests/core/shell-line-lexer.differential.test.ts` holds the walk to real bash: over generated lines, no command bash
  traces is hidden. Every traced command is looked for in the readings the recorder is built on (`executedShellTexts`,
  its segments and their heads); up to three a line are asked of the state-file guard and the authority guard through
  their own entry points. The lines hold here-documents inside comments of a `case`, a condition and an array, quoted
  substitutions in every form of arithmetic, tabbed `<<-` terminators and terminators joined by a backslash-newline.
  The test bounds how many accepted lines may read as unparseable. It probes bash for `${ cmd; }` and leaves out what
  needs it, and asserts what bash runs only where every bash from 4 on agrees.

**Negative:**
- Some valid but rare text is refused when it names a protected path: the `unclosed` forms above, and an extended glob
  inside an array.
- A comment inside a `case`, a condition or an array that spells out a command on a protected path may be refused, since
  its words stay visible there.
- Two command lines of the guard golden went from block to allow for the state-file guard. Bash rejects both: a `$(`
  before `; do` never closes. The old block came from a loop value read out of a body that is no command. Both are
  pinned, and the differential test asks bash.
- Three others went from allow to block for the state-file guard: text that does not parse and spells guarded state only
  inside an expansion or a quote.

**Known gaps (not addressed):**
- The write recorder has no fact for "the writes of this command are unknown", as said above.
- Bash evaluates some quoted words this walk takes for data: the array element a builtin is handed by name
  (`test -v 'a[$(cmd)]'`, `read`, `printf -v`, `declare`), and a value an arithmetic expression reads later.
- In text that parses, the word normalizer drops the replacement of `${x/a/<path>}`, so the state-file guard does not see
  a path spelled there.
- A command name the shell builds from an expansion (`${x:-echo a}`), already among the authority guard's gaps.
- Escaped backticks nested with ANSI-C quotes, and a here-document operator before `$[` inside `((`. A wider search
  over lines with stray quotes and brackets found one line of each that hid a command.
