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
  text is bounded, sequences counted out and empty words included, and the bound is asked before a word is built. Two kinds
  stay as they are typed: the words a loop goes through, and paths behind a variable (`$dir/{a,b}`) among the arguments of
  a command. None of their words names what runs, each is still matched in every spelling, and written out they were refused
  for their number alone. Where such a path may name the command, or the one a wrapper runs, it is written out too (amended
  2026-12-31).
- **A command is spelled whole, or it is `unspelled` and every guard refuses it** (amended 2026-12-31). Some words of an
  unspelled one are not known: they did not fit in the bound, whatever used it up, or bash versions make different ones, or
  the word stands in a text that bash may not parse or that the walk did not read to its end. It does not matter what the
  words would have been, a name or an argument. Before this the missing words had a mark in their place, and the guards
  asked for each form of a command whether the mark may stand for what runs. That was a list of forms, and it was not whole.
- **Bash versions make different words of one kind of `{…}`:** one with a `..` that counts through nothing (`{x..{b,c}}`) is
  read one way by bash 4.4, 5.1 and 5.2 and another way by 5.3. The guard does not know which bash will run the command, so
  such a word leaves it unspelled. The tests hold each reading to the bash that they run with; the header of
  `tests/fixtures/modern-bash.ts` says how to run them with another one.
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
  or a branch, is tied to no one segment, and is judged in every directory the line may reach. A text can get to a shell
  through a compound in three ways, and each is followed: a pipe that leaves or enters a compound before the shell, a redirect
  at the end of a compound that holds the shell, and an `exec` with no program that redirects the whole line before the shell.
  A text is literal, it is a file that only the authority guard
  reads, or it is `unread`. That guard reads the file in each directory the line is known to be in; a move nobody can place
  adds a place and takes none away.
- **What reaches a stdin has one answer**, for a command and for a compound: every form of redirect, a here-document, and
  what the commands before it write into its pipe (amended 2026-12-30). A compound had a shorter list of its own, so a text
  passed to a shell through a group was judged by fewer rules than one passed to the shell itself.
- **Who runs a stdin has one answer too** (`stdinUse` in `core/shell-heredoc.ts`, amended 2026-12-30): a command runs it, reads
  it, or runs what was read, and a loop that does the last two runs it. Only a here-document knew that. A redirect is
  parsed once (`redirectIn` in `core/shell-command-head.ts`), so its descriptor is a number or a `{name}` and never another
  word it is glued to. What `xargs` reads counts as a program, from a here-document as from a pipe, unless its command is
  one that can neither write nor run anything under any option (`givesOnlyArguments` in `core/shell-argument-commands.ts`).
- **Under all of this lies a net** (`core/shell-loose-texts.ts`, amended 2026-12-30). Each review found one more route by
  which a text reaches a shell, and a list of routes is never known to be whole. So where a command, in either spelling,
  holds a program known to run texts, the net judges its texts too: what `echo` and `printf` print, a here-document and a
  here-string, and, where that program may be a shell, the value of a variable. A text that would be refused as a command is
  refused as a text, and the refusal names the rule it breaks. What the net did not read, a line nested too deeply or words
  that did not fit, is refused as well (amended 2026-12-31). The net is not whole either. It leaves out the kinds of text
  that its table below shows to cost too much, and it knows neither every program nor a text that is built at runtime.
- **A text judged already is not judged again.** For the state-file guard that is the very text, by any route. The authority
  guard asks also where: the same words name another file in another directory, so it keeps with each text the directories
  it was judged in, and the net judges the text unless those are all that the line may reach. The net judges a text by what
  it names literally: nobody knows that it runs.
- **`printf` is read by its one rule** (`core/shell-printed-text.ts`): the format is used again until no word is left, and
  what it holds between two directives stands between their words. The words were joined with blanks, which hid that each
  may be a line of its own. The escapes that `printf`, `%b` and `echo` decode are decoded.
- **A text the guard cannot tell is `unread`, never left out:** a format it does not know, bytes that are no text, a copy of
  another descriptor. Both guards refuse it where a shell gets it. Where another interpreter does, or the shell of a script,
  the authority guard refuses it when the line may concern authority, as it does a script it cannot read, and says where the
  text comes from. Where no program does, it means nothing.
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
  program inside a readable line does its worst: it reads its stdin as commands, and rebinds every name. A here-document
  whose delimiter bash spells anew is such a text (amended 2026-12-30): the line it ends at is not known.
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
- Over about 195,000 real commands neither guard allowed one it had refused; of generated lines a few moved that way, with a
  reason (last points of this list). The state-file guard refuses 3 more and the authority guard 17 more: commands a comment
  or a continued line had hidden, and commands bash rejects or reads otherwise than their author meant (backticks between
  double quotes).
- Reading every nested text (2026-12-29) refuses 2 more of about 335,000 real commands, both in the state-file guard and
  both refused when their inner program is typed. No refused command became allowed. The state-file guard judges
  each text once per decision; a line that holds nested texts costs more to judge than it did.
- Brace words, and the place each text runs in (2026-12-30), change no answer of either guard over the same 335,000
  commands. One command more counts as a verification run that cannot be read. The median decision of the authority guard
  costs 0.4% more.
- One answer for every stdin, and what `printf` prints (2026-12-30): of those 335,000 commands, 47,044 hold a text that this
  can touch. The authority guard refuses 3 more of them and allows none that it refused. The state-file guard changes no
  answer. The 3 are long lines that write a script and also feed a loop of shells, or that run what a script prints.
- The net and the one answer for who runs a stdin (2026-12-30) refuse 69 more of those 335,000 commands, about 1 in 4,900, and
  allow none that was refused. 43 are the net's own, 1 in 7,800; the others hold a text that does reach a program by a route
  now followed. The median decision costs 17% more in the state-file guard and 11% more in the authority guard. The commands
  that hold nothing the change can touch, 304,000 of them, were left out, and a sample of 12,000 of those changed no answer.
- The net in both spellings, and a judged text known by where it was judged (2026-12-31), change no answer of either guard over
  all 335,223 commands, and the median decision costs the same. The price is a refusal of a line that moves first and then
  hands a shell a text which names a protected path only where the line began: the net asks about that place too.
- What was not read is refused, a path behind a variable is written out where it may name what runs, `xargs` has one answer,
  and a brace word is judged as each bash reads it (2026-12-31). Over the same 335,223 commands the authority guard refuses 2
  more and the state-file guard none, no refused command became allowed, and the median decision costs the same. Neither of
  the 2 does harm. One gives several paths behind a variable to a program that a wrapper starts: which word a wrapper runs is
  not known where the words are written out. The other is a script that holds brace words which versions read differently.
- That an unspelled command is refused whole (2026-12-31) refuses 7 more of those 335,223 commands in the authority guard, about
  1 in 48,000, and none in the state-file guard. None of the 7 does harm. Each holds code of `jq` or JavaScript that is read
  as a shell's text, in 5 of them by the net, and that code has a brace word in text that bash may not parse. One command that
  was refused is allowed, rightly: a loop goes through words in `$'…'`, and the first was taken for a command whose name only
  the running shell knows.
- The authority guard reads the first command of a function's body as what it is, behind the definition and behind one in
  another (`calledCommand` in `core/shell-command-head.ts`, 2026-12-31). It took the function's name for the command, and found
  only some of what stood after it. Of 24,797 real commands that may define a function it refuses 32 more, and allows none
  that it refused. Each of the 32 was refused before when the same command stood outside a function.
- The golden of the guards' verdicts holds generated lines too, and there three moved from refused to allowed. In each, the
  operand of a redirect was read as a word of the command. They are pinned beside what bash does with them
  (`tests/core/guard-differential.test.ts`), whose header says how to list such moves.
- `tests/core/shell-line-lexer.differential.test.ts` holds the readings to real bash: over generated lines, no command
  bash traces is hidden from the state-file guard, the authority guard or the write recorder, by its name or by what it
  names after every other word.

**How wide the net is was decided by what it costs**, over the same commands with a prototype:

| Texts judged | Beside a shell | Beside any interpreter |
|---|---|---|
| Every text, one that goes to a file included | 1 in 464 | 1 in 138 |
| None that goes to a file | 1 in 1,643 | 1 in 334 |
| Printed and given texts, values of variables, operands of other commands | 1 in 2,967 | not measured |
| Printed and given texts, values of variables **(chosen beside a shell)** | 1 in 7,287 | 1 in 1,284 |
| Printed and given texts only **(chosen beside another interpreter)** | 1 in 23,945 | 1 in 11,559 |

An interpreter that has its whole program from its own words, or from a script they name, does not count as one that may run
another text. It does where the shell completes that program, and where another of its words names a program that runs texts.

**Negative:**
- A line that holds a refused command as a text the net judges, and also starts a shell or only names one (`grep -c bash`), is
  refused, though no shell gets the text. The refusal says what to do: write the text to a file, or give it a call of its own.
- A command with a brace expansion of more words than the guard writes out is refused, also where it does no harm. The refusal
  says to write the words out or to use a loop.
- A harmless command refused today for an odd comment or quote stays refused.
- A test run the old reading does not see is not credited: `# it's the suite`, then the tests on a line with another
  apostrophe in a comment.
- Some valid but rare text is refused when it names a protected path: an operator or an extended glob in an array, a
  here-document closed on its opener's line inside `$(…)`, a substitution in single quotes in arithmetic, a process
  substitution's `<(` anywhere in a quoted `${…}`, an array where bash takes none, a here-document in a `((` that opens a subshell.

**Known gaps (not addressed):**
- A text built at runtime, and a launcher that Loom does not know.
- `extractShellWriteTargets` does not read the program of a `bash -c`, an `eval` or `xargs`.
- A variable that holds `..` or part of a name. The state-file guard reads words as written, without values.
- `extractShellWriteTargets` returns a list of paths, and has no way to say that the writes of a command are unknown. For
  unreadable text the list may miss one, as it does for `sed -i` or an interpreter.
- Bash evaluates some quoted words this walk takes for data: the array element a builtin is handed by name
  (`test -v 'a[$(cmd)]'`, `read`, `printf -v`, `declare`), and a value an arithmetic expression reads later.
- In text that parses, the word normalizer drops the replacement of `${x/a/<path>}`, so the state-file guard does not see
  a path spelled there.
- A command name the shell builds from an expansion (`${x:-echo a}`, `sh$x <<E`), already among the authority guard's gaps.
