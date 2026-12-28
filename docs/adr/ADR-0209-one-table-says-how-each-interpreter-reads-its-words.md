# ADR-0209: One table says how each interpreter reads its words

## Status
Accepted (2026-12-28). Closes loom#388. Amends
[ADR-0150](ADR-0150-an-interpreter-s-inline-programs-are-read-by-its-own-option-grammar.md) (the grammar now also says
where the program comes from) and
[ADR-0147](ADR-0147-the-subagent-guard-reads-text-and-code-as-bash-does.md) (which here-documents are a program).

## Context
ADR-0150 gave each interpreter an option grammar, for its inline programs only. Two questions beside it kept their own
answers.

- **Is stdin the program?** The here-document layer scanned whole words against three flag tables of its own. It knew
  no clusters, so `python3 -Sm json.tool <<EOF` and `php -qf x.php <<EOF` were judged as programs. It knew few values,
  so the value of an option it did not list was taken for the script, and stdin for data.
- **Which commands are interpreters?** The grammar, the here-document layer and the subagent guard each had a list.
  They differed: a head could have its inline program judged and its stdin not, or the reverse.

The grammar itself was one flat record. It let a shell have a program-file option, or awk a cluster.

## Options Considered
1. **Add the missing clusters and heads to the lists that lack them.** Leaves three lists to keep equal by hand.
2. **One table, one reading (chosen).** Every guard asks the same function about an invocation.

For a module (`python3 -m NAME`), whose stdin may be anything:

1. **Data, as `-m` was read before.** Python's own consoles run their stdin, so this is a gap, and reading clusters
   would widen it.
2. **Data for every module but the known consoles.** A console nobody listed stays open.
3. **A program, except for modules known to read data (chosen).**

## Decision
- **One table** (`core/shell-inline-program.ts`): a row per interpreter, holding its grammar. `InlineGrammar` is a
  union on where an inline program is, so an option its mode has no meaning for does not compile. The mode also gives
  the family: shell, awk or code.
- **One reading** (`readInterpreter`): the family, and the list of every program the invocation may run
  (`ProgramSource`: inline, file, module or stdin). Stdin is data when the list does not hold it, so no reading can
  name stdin as the program and call it data. The here-document layer, the state-file guard behind it, the subagent
  guard and the sandbox-receipt reader take their answers from it.
- **Where readers differ, every way is kept.** A name stands for several programs: `sh` is dash on one machine and bash
  on another, and awks and versions differ. The reading does not pick one. It follows each way through the words
  (`Way`) and keeps all they may run: the script file is read *and* stdin counts as a program. This holds for
  - a shell's option with a `+`, its `-O`, and letters after `-o` in one cluster;
  - a lone `-` before a script, which ends the options in bash but is no such word to every shell;
  - a word after `--` outside the shells;
  - a value, or a program, that itself looks like an option, in every interpreter;
  - an awk option that not every awk knows.

  The ways are bounded: past two option names in one shell cluster, every later word, and stdin, may be the program.
- **What the reading cannot show to be data is a program.**
  - A module's stdin is data only for `json.tool`, `ast`, `dis`, `tokenize` and `base64`. Each was run and only parses,
    encodes or lists what it reads.
  - One rule (`mayNameDescriptor`) says whether a word may name a descriptor, for a script, for an option's value and
    for `source`. Its last segment must be plain text that names none: `"$D/x.py"` is a file, a word that is one
    expansion may be stdin.
  - An interpreter may read stdin beside its program, as `python3 -i x.py` does.
- **busybox** is read as the applet it runs, a shell or awk, in every guard and in a script's first line.
- **The receipt reader is the reverse.** A sandbox receipt counts only when the script is the *one* program the shell
  may run.
- **A drift test** (`tests/core/interpreter-reading.test.ts`) asks each guard about every head of the table and expects
  one answer, and refuses a list of interpreters in a guard's source.

## Consequences
- Toward allow, each pinned beside the spelling it now equals: a module known to read data and a php script named in a
  cluster, `php --run` with no code after it (a usage error, as `php -r` is), and a word after `bash -es` or
  `bash -eo NAME` that the subagent guard took for a script. bash and busybox's shell were seen to read those two so,
  and POSIX gives `sh` both; zsh and dash were not run.
- One row of the guard differential golden moved, and it stays refused: a `source` of a word that may name stdin now
  runs its here-document, so two of the three contexts give another reason first.
- Toward refusal: a here-document, a pipe or a here-string to an interpreter that one of the lists did not have, or
  whose options the flag scan misread; a module not on the list; a script word the shell completes entirely. The body
  is then judged, and it is refused only when it names something protected.
- A new interpreter or option is one row or one entry.
- **Not addressed:** options and programs the table does not list. The guards stay defence in depth.
