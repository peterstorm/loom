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

- `readShellText` returns the text with its continued lines joined and its comments blanked with spaces, its
  here-documents, and whether it is `unclosed`. Its callers are the here-document pass (`splitHeredocs`, for a command
  and for each program a shell is handed) and the engine-run reader. `blankComments` changes no offset; the segment
  splitter uses it.
- No scan below the entry knows a comment. A piece cut from a line is read as text, `#` included.
- The span closers (`closingParen`, `closingBrace`, `closingDoubleQuote`, `closingBacktick`) are the same walk, so a
  `)` in a comment, a `case` pattern or a here-document closes nothing. `lexShellQuotes` ends each region where they do.
- `core/shell-ansi-c.ts` stays the one reader of `$'…'`.

**Where the text does not say what bash does, the reading is the one that hides no command:**

- `!( … # …` is a negated subshell or, with extended globs on, a pattern. Only the quote characters after the `#` are
  blanked, so its text stays visible.
- `${ cmd; }` is a substitution in bash 5.3 and a syntax error before it. It is read as a substitution.
- Text bash rejects, or may read in a way the walk does not follow, is `unclosed`: a substitution that never closes, an
  operator inside `a=(…)`, a here-document closed on its opener's line inside `$(…)`, a substitution in single quotes
  inside arithmetic, a `$((` that ends in two places. Bash's recovery after a syntax error (it may drop one line and
  run the next) is not modelled.

**A guard refuses unparseable text that names what it protects, anywhere in the text.** No quote, comment or
here-document body in such text can be trusted to be data. The state-file guard matches the whole command. The subagent
authority guard also reads it with the quoting and grouping characters taken out. The attesting Bash guard decides
through the authority guard, so it refuses the same way.

**The write recorder cannot say "unparseable".** `extractShellWriteTargets` returns a list of paths, and for such text
the list may miss a write. It is a record of what was seen, never a permission: a caller that must fail closed asks a
guard, not the recorder. Test classification and the engine-run reader refuse unparseable text themselves.

## Consequences

**Positive:**
- A comment, an ANSI-C word or a continued line hides no command from a guard or a recorder, on either harness.
- A `#` in a comment no longer opens a here-document, and `((1 << 2))` no longer does.
- A second here-document after a multi-line `"$(cat <<'EOF' …)"` is read from its own first line. It was read from the
  wrong one, and a script fed to `sh` that way was not judged.
- `tests/core/shell-line-lexer.differential.test.ts` holds the walk to real bash: over generated lines, no command bash
  traces is missing from the segments the guards judge. It bounds how many accepted lines may read as unparseable.

**Negative:**
- Some valid but rare text is refused when it names a protected path: the `unclosed` forms above, and an extended glob
  inside an array.
- Two command lines of the guard golden went from block to allow for the state-file guard. Bash rejects both: a `$(`
  before `; do` never closes. The old block came from a loop value read out of a body that is no command. Both are
  pinned, and the differential test asks bash.

**Known gaps (not addressed):**
- A command name the shell builds from an expansion (`${x:-echo a}`), already among the authority guard's gaps.
- Escaped backticks nested with ANSI-C quotes, and a here-document operator before `$[` inside `((`. A wider search
  over lines with stray quotes and brackets found one line of each that hid a command.
