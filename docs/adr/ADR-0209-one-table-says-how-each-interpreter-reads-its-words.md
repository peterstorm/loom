# ADR-0209: One table says how each interpreter reads its words

## Status
Accepted (2026-12-28). Closes loom#388. Amends
[ADR-0150](ADR-0150-an-interpreter-s-inline-programs-are-read-by-its-own-option-grammar.md) (the grammar now also says
where the program comes from, and what a shell's `+c` does) and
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
- **One reading** (`readInterpreter`): the family, the inline programs, the source of the program (`ProgramSource`:
  inline, file, module or stdin), and whether stdin is a program or data. The here-document layer, the state-file guard
  behind it and the subagent guard take their answers from it and keep no list of interpreters.
- **What the reading cannot show to be data is a program.**
  - A module's stdin is data only for `json.tool`, `ast`, `dis`, `tokenize` and `base64`. Each was run and only parses,
    encodes or lists what it reads.
  - A file word names a file only when its last segment is plain text that names no descriptor. `"$D/x.py"` does; a
    word that is one expansion does not.
  - An interpreter may read stdin beside its program: `python3 -i x.py`, or an option whose value is `/dev/stdin`.
  - An option's value or a file word that itself looks like an option may be one, so stdin stays a program. awk is the
    exception: a dash is an everyday field separator. Where an interpreter was not seen to settle it (php, R,
    PowerShell), the word is read as an option too, so a program after it is judged.
  - After `--`, only a shell is shown to read the next word as its script. php ignores it and reads stdin.
- **busybox** is read as the applet it runs, a shell or awk, in every guard.
- **`+c` names a shell's program**, as `-c` does, and a lone `-` ends a shell's options. ADR-0150 said the first took
  none.
- **A drift test** (`tests/core/interpreter-reading.test.ts`) asks each guard about every head of the table and expects
  one answer, and refuses a list of interpreters in a guard's source.

## Consequences
- Toward allow, each pinned beside the spelling it now equals: a module known to read data and a php script named in a
  cluster, `php --run` with no code after it (a usage error, as `php -r` is), and a word after `bash -es` or
  `bash -eo NAME` that the subagent guard took for a script.
- The guard differential golden did not move.
- Toward refusal: a here-document, a pipe or a here-string to an interpreter that one of the lists did not have, or
  whose options the flag scan misread; a module not on the list; a script word the shell completes entirely. The body
  is then judged, and it is refused only when it names something protected.
- A new interpreter or option is one row or one entry.
- **Not addressed:** options and programs the table does not list. The guards stay defence in depth.
