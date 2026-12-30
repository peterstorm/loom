# ADR-0179: A command is judged as written and in its plain spelling

## Status
Accepted (2026-12-27). Extends
[ADR-0147](ADR-0147-the-subagent-guard-reads-text-and-code-as-bash-does.md) from the text inside a word to the line.

## Context
Every Bash guard and recorder reads a command through one shell grammar: a set of scanners that know quotes and little
else. Bash knows more, and each difference hid the command behind it from every guard:

- `echo hi # it's`, a newline, then any command. The apostrophe opened a quote that ran over the newline.
- `echo $'\'' ; any command #'`. The quote closed one character early, and the command stood inside the next one.
- `true && \`, a newline, then any command. The backslash-newline was read as part of the command's name.
- `cat <<E;any command`. The delimiter was read up to the next blank, so the rest of the line was part of it.
- `sh -s 'a`, a newline, `b' <<E`, then a script. The here-document's line was taken to start at the quoted newline, so
  nothing said that `sh` reads the script.
- `rm -rf ${x:-;cat } <path>` and `rm -rf ${x:- #} <path>`. The `;` and the `#` are text of a word, and a scanner ended
  the command at each.
- `.claude/a/$(echo ..)/state`. The printed segment was read as a name, never as a parent.

An ordinary comment with an apostrophe was enough. The write recorder minted no write for such a command, and the test
recorder credited the exit of a later command to the tests.

## Options Considered
1. **Teach the quote lexer comments and ANSI-C quotes.**
   - Pros: small.
   - Cons: callers start it in the middle of a text and hand it cut pieces. A piece has lost what decides whether its
     `#` opens a comment: ` # } > f`, cut out of `${x:-a; # } > f`, would hide a redirect bash performs.
2. **Replace the grammar's reading by one walk that knows where bash is.** Built first, over 53 files.
   - Pros: one reading, and no command is refused for a quote in a comment.
   - Cons: whatever the walk has wrong is allowed, where the old reading may have refused it. Each review round found
     another such form: a loop with no `in`, a delimiter that holds an expansion.
3. **Judge two readings, the old one and one in a plain spelling, and refuse when either is refused (chosen).**
   - Pros: a mistake in the new reading can refuse too much, and never allow what was refused. The scanners learn no rule
     of bash: what they would misread is escaped, quoted or moved before they see it.
   - Cons: a harmless command the old reading refuses for an odd comment stays refused, and a command whose plain
     spelling differs is judged twice.

## Decision
**`plainReading` (`core/shell-line-lexer.ts`) writes a command text in its plain spelling: the same commands to bash, in
forms the grammar reads as bash does. A guard judges the text as written and in its plain spelling, and refuses when
either is refused.**

- The module is the one walk that knows where in a text bash is. Its header lists each form it spells otherwise and each
  rule of bash it follows. Most commands hold none of them, and their plain spelling is the text itself.
- It is asked wherever a whole text enters a guard: a command, a here-document's body a shell reads, a substitution's
  body, and every text the line hands to a shell of its own. A piece cut from a line is never respelled.
- **A word with a brace expansion is written as the words bash makes of it**, in bash's order
  (`core/shell-brace-expansion.ts`, amended 2026-12-30). A path was already matched in every spelling its braces give it
  (ADR-0199), but a command's name and a helper's operation were read from the word as typed. What the words may add to one
  text is bounded, sequences counted out and empty words included, and the bound is asked before a word is built. Past it the
  word counts as text that only the shell knows. Two kinds stay as they are typed:
  the words a loop goes through, and a word that is only paths behind a variable (`$dir/{a,b}`). None of their words names
  a command or an operation by itself, each is still matched in every spelling, and written out they were refused for
  their number alone.
- **One module says which texts a line hands to a program that runs them** (`lineTexts` in
  `core/shell-nested-programs.ts`, amended 2026-12-29 and 2026-12-30), and both guards judge each shell text as they judge a
  typed line, at every depth: the program of a `bash -c`, an `eval`, `xargs`, `find -exec` or `env -S`, the action of a
  `trap`, a here-string or literal text piped to a shell, and what `echo`, `printf` or a here-document prints where a
  substitution's output is in such a program or is the script. The state-file guard read such a text only as words of the
  outer line. That takes one layer of quotes off, so a path split by the inner shell's own quotes was not recognised there,
  though the same command was refused when typed.
- **Each text says where it runs.** One that a segment runs, and each of that segment's substitutions, is judged where the
  segment stands: the authority guard judged a substitution in every directory the line may reach, and so refused a write in
  another repository as one in this project. A trap's action, and what passes to a shell through a group, a subshell, a loop
  or a branch, is tied to no one segment, and is judged in every directory the line may reach. It passes only where a pipe
  leaves or enters the compound before the shell, or a redirect stands at the compound's end after it. A text is literal,
  it is a file that only the authority guard reads, or it is `unread`.
- **What reaches a stdin has one answer**, for a command and for a compound: every form of redirect, a here-document, and
  what the commands before it write into its pipe (amended 2026-12-30). A compound had a shorter list of its own, so a text
  passed to a shell through a group was judged by fewer rules than one passed to the shell itself.
- **`printf` is read by its one rule** (`core/shell-printed-text.ts`): the format is used again until no word is left, and
  what it holds between two directives stands between their words. The words were joined with blanks, which hid that each
  may be a line of its own. The escapes that `printf`, `%b` and `echo` decode are decoded.
- **A text the guard cannot tell is `unread`, never left out:** a format it does not know, bytes that are no text, a copy of
  another descriptor. Both guards refuse it where a shell gets it. Where no shell does, it means nothing.
- **A program is read as its shell receives it** (`receivedPrograms`): `bash -c "echo \"it's\"; …"` hands on
  `echo "it's"; …`. It was read with the inner backslashes still there. A here-document inside a substitution of such a
  program is read as commands too: it may be what the substitution prints.
- **A here-document is read by whatever its command runs**, a function that the text defines included
  (`g() { sh; }; g <<E`). Which commands a function reaches is not followed: a call of one is taken to run whatever any
  command of the text would.
- **A comment wrongly seen hides every command after it on its line, so one is blanked only where the walk is certain.**
  Everything open around it is plain command text: a line, a substitution, a subshell, a group, a loop, an `if`.
  Elsewhere (a condition, an array, a `case`, an expansion, what bash may read otherwise) its words stay and are judged,
  and what opens something its line does not close is taken out of it.
- **Text bash may not parse as the walk did is `unreadable`.** No quote, comment or here-document in it can be trusted to
  be data. The reading carries every spelling to search for a name in: as written, with the quotes gone, and with
  them blanks. Both guards search the same ones, and refuse a name they protect anywhere in them. An unreadable
  program inside a readable line does its worst: it reads its stdin as commands, and rebinds every name.
- What a reading costs is bounded by the length of the text: 200 levels of nesting, 64 steps a character. Text past
  either bound is unreadable. The recorder reads the command, its substitutions and the here-documents a shell reads, up to 64 times the command's length; past
  that it takes the texts still waiting as they are written.

**The recorders use the two readings each in its own safe direction.** `extractShellWriteTargets` records a write that
either shows, by a `tee`, `cp` or `mv` behind syntax and wrappers too (`do tee f`): a write too many costs a report its
trust, a write missed grants it. A test run counts only when both show
it, in the same place among the commands of the line; Pi credits a run's exit through a `tail` only when both show that
pipe.

**A path segment that a command prints may be any number of parents.** `foldedPaths` (`core/shell-match-views.ts`)
returns every path a word may be, and both guards match each. A segment counts when a name follows it: with nothing
after it, `rm $(mktemp)` is any path at all, as it was. More than 256 ways to fold one path is a reference.

**The state-file guard judges a substitution's body and a nested text even when the line does not name guarded state.**
An expansion may drop the text a command ran inside it (`: ${x:?$(rm …)}`), and quotes may hide a name until the shell
that gets the text reads it. On a line that names guarded state every substitution's body is opened. Any other text is
opened when it names guarded state itself or holds what may hide a name: a quote, a backslash, or a substitution joined
to other text, whose output completes the word. A text that is opened deeper than the guard reads is refused. One text is
judged once in a decision, however many ways the line reaches it.

## Consequences

**Positive:**
- Nothing the guards refused is allowed. Over about 195,000 real commands neither guard allowed one it had refused. The
  state-file guard refuses 3 more and the authority guard 17 more: commands a comment or a continued line had hidden,
  and commands bash rejects or reads otherwise than their author meant (backticks between double quotes).
- Reading every nested text (2026-12-29) refuses 2 more of about 335,000 real commands, both in the state-file guard and
  both refused when their inner program is typed. No refused command became allowed. The state-file guard judges
  each text once per decision; a line that holds nested texts costs more to judge than it did.
- Brace words, and the place each text runs in (2026-12-30), change no answer of either guard over the same 335,000
  commands. One command more counts as a verification run that cannot be read. The median decision of the authority guard
  costs 0.4% more.
- One answer for every stdin, and what `printf` prints (2026-12-30): of those 335,000 commands, 47,044 hold a text that this
  can touch. The authority guard refuses 3 more of them and allows none that it refused. The state-file guard changes no
  answer. The 3 are long lines that write a script and also feed a loop of shells, or that run what a script prints.
- `tests/core/shell-line-lexer.differential.test.ts` holds the readings to real bash: over generated lines, no command
  bash traces is hidden from the state-file guard, the authority guard or the write recorder, by its name or by what it
  names after every other word.

**Negative:**
- A harmless command refused today for an odd comment or quote stays refused.
- A test run the old reading does not see is not credited: `# it's the suite`, then the tests on a line with another
  apostrophe in a comment.
- Some valid but rare text is refused when it names a protected path: an operator or an extended glob in an array, a
  here-document closed on its opener's line inside `$(…)`, a substitution in single quotes in arithmetic, a process
  substitution's `<(` anywhere in a quoted `${…}`, an array where bash takes none, a here-document in a `((` that opens a subshell.

**Known gaps (not addressed):**
- A here-document read by an `alias` of a shell.
- `extractShellWriteTargets` does not read the program of a `bash -c`, an `eval` or `xargs`.
- A variable that holds `..` or part of a name. The state-file guard reads words as written, without values.
- `extractShellWriteTargets` returns a list of paths, and has no way to say that the writes of a command are unknown. For
  unreadable text the list may miss one, as it does for `sed -i` or an interpreter.
- Bash evaluates some quoted words this walk takes for data: the array element a builtin is handed by name
  (`test -v 'a[$(cmd)]'`, `read`, `printf -v`, `declare`), and a value an arithmetic expression reads later.
- In text that parses, the word normalizer drops the replacement of `${x/a/<path>}`, so the state-file guard does not see
  a path spelled there.
- A command name the shell builds from an expansion (`${x:-echo a}`, `sh$x <<E`), already among the authority guard's gaps.
