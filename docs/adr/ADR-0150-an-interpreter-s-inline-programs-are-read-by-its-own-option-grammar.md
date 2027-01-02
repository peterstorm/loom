# ADR-0150: An interpreter's inline programs are read by its own option grammar

## Status
Accepted (2026-12-13). Closes loom#315. Amends
[ADR-0147](ADR-0147-the-subagent-guard-reads-text-and-code-as-bash-does.md) (what an interpreter's code is, and how a
refusal names its rule). Amended by
[ADR-0209](ADR-0209-one-table-says-how-each-interpreter-reads-its-words.md) (the grammar also says
where the program comes from and what stdin is).

## Context
ADR-0147 fixed most of loom#315's refusals. One reported command was still refused: a `perl -0ne` import scan whose
regex held `[^}]*`. Its cause was wider than the regex.

The guard found an interpreter's inline program by one table (a flag table and the one reader over it): a
standalone flag word (`-e`, `-c`, `-r`) followed by the program. Every other spelling of an inline program was missed:

- a cluster: `perl -0ne '…'`, `perl -lne '…'`, `python3 -Sc '…'`, `ruby -ne '…'`, `node -pe '…'`, `bash -ec '…'`;
- an attached program: `perl -e'…'`, `lua -e'…'`;
- a repeated option: `perl -e a -e b`, `gawk -e a -e b`, `Rscript -e a -e b` (only the first was read);
- an option the table did not list: `perl -E`, `php -B/-R/-E`, `node --eval=…`.

A missed program was not judged as code. Its word was judged as a path argument of the segment instead. That
explains the friction: `[^}]*` inside the `-0ne` program was a pattern reaching `/`. It also explains a set of
fail-opens: `perl -le 'system("loom helper security-audit submit …")'` ran, because the program was never scanned for
authority (`codeAuthorityReason`), and its words named no authority path.

Two smaller gaps sat beside it.

- The head tokenizer's fused-redirect test was a regex blind to quotes (`/^(?:[0-9]+[<>]|[<>]|&>)[^\s]*$/`).
  `<<<'a b'` survived as an argument word, so the subagent guard filtered argument words starting with `<` or `>`
  after one layer of quotes was off. That filter also dropped the program of `perl -e '<STDIN>; system(…)'`: the
  program was never judged. This was a fail-open on main as well.
- A refusal named the path it judged but not the rule that matched, which the issue's acceptance asks for.
- The rules gate (`decideRulesGate`) treated a throwaway file in the session's own scratchpad as project code. A
  probe script written there could not be changed with `sed -i` until it had been read in full and the rules loaded,
  so reproducing a refusal cost more than the refusal.

## Options Considered
1. **Add the missing spellings to the flag table.** Each table row would need its own cluster, attachment and
   repetition handling, and any letter that takes a value (`perl -pi.bak`, `perl -0777`, `bash -o pipefail`) would
   still be misread as a cluster holding `e` or `c`: `perl -pie` is `-p -i` with the backup extension `e`, not
   `-e`.
2. **Treat every word after an interpreter as possible code.** The script operand and the program's own argv would
   be scanned as code, and a path argument (`perl -pi -e … ledger.json`) would no longer be judged as a path.
3. **Read each interpreter's options by its own grammar (chosen).** One pure module states, per interpreter, which
   letters take a program, which take a value (attached, or the next word), which take digits, and which end option
   reading. Every caller reads the programs from it.

## Decision
- **One grammar module** (`core/shell-inline-program.ts`, pure). `inlinePrograms(head, args)` returns every inline
  program, in order, each with the word that holds it. The reading also says whether the invocation names
  an inline-program option at all: `node -e` with no word after it reads no program from stdin. *(Amended 2026-12-28,
  loom#388: `readInterpreter` gives every program an invocation may run, and `inlinePrograms` takes the inline ones
  from that reading; `node -p` alone does read stdin.)*
  - A grammar (`InlineGrammar`) lists whole program, value and program-file option words, and the cluster letters
    that are not plain flags (a program, a value, digits, or an option that ends option reading). *(Amended
    2026-12-28, loom#388: the word lists are one map, `words`, and an option also says when it names a file, a module
    or stdin, ADR-0209.)*
  - Where a program letter's program is (`program`): `attached` (the rest of the cluster, or the next word: perl,
    python, ruby, php, lua), `next` (the next word, the letters after it still flags: node, bun), `operand` (the
    first operand: the shells' `-c`), `first-operand` (unless an option named the program or its file: awk).
  - Options are read up to the first operand or `--`. A `-e` after `perl x.pl` is the script's own argument.
  - It covers the sh family, awk implementations, perl, python, ruby, node, nodejs, bun, php, lua, luajit, R,
    Rscript, groovy, octave and PowerShell (caseless). `SH_FAMILY_HEADS` moves here from `shell-heredoc.ts`.
- **Every Bash guard reads inline programs from it.** The heredoc layer (whether stdin is the program, and what an
  inline program that runs a shell does with the stdin it inherits), the subagent guard (the code it judges, and the
  program a shell executes) and the sandbox-receipt reader (`machine/extract-evidence.ts`). The one-flag reader,
  its flag table and the subagent guard's own awk reader are deleted.
- **A word that holds an inline program is code, never a path argument of its segment.** The subagent guard judges
  the program through `judgeCode` (its tokens are `embedded` pieces, ADR-0147) and excludes its word from the
  segment's path judgment, as it already did for a shell's `-c` program. A regex such as `[^}]*` in code reaches
  no ancestor of an authority root.
- **A redirect is a word that opens, after an optional descriptor, a number or a `{name}`, with an UNQUOTED operator**
  (`redirectIn`, `core/shell-command-head.ts`, over the quote-aware `splitFusedRedirect`). Both word cuts
  consume `<<<'a b'` with its target, and keep a quoted `'<STDIN>'` as the argument it is. The subagent guard's
  after-the-fact filter of `<`/`>` words is deleted.
- **A subagent refusal names the rule that matched** (`Rule: <rule>`), beside the path, helper, route or harness it
  judged and the offending segment.
- **The rules gate exempts a file inside the session's own scratchpad** (`SessionScratchpad`, `inSessionScratchpad`
  in `core/rules-gate.ts`). Claude Code's scratchpad is `<temp>/claude-<uid>/<project>/<session_id>/scratchpad/`.
  - The shape counts only directly under a canonical temp root the hook shell resolves (`os.tmpdir()`, `/tmp`,
    `CLAUDE_CODE_TMPDIR`), under this payload's `session_id`: the same shape inside a project, another session's
    scratchpad and the directory itself stay gated. `claudeCodeScratchpad` parses the id and the roots once; a
    missing, empty, `.`, `..` or slash-holding id, or no absolute root, names no scratchpad.
  - A target is judged canonically. A file that does not exist yet is named through its nearest existing ancestor,
    so a new file under a scratchpad symlink into the project is judged where it will be written.
  - A Bash command is gated on the first code path it writes outside the scratchpad (`targetToGate` over
    `bashCodeMutationTargets`): writing a probe first does not exempt project code later in the command.
  - Pi keeps no session scratchpad (`NO_SCRATCHPAD`).

## Consequences
- Fail-opens closed (each pinned in `tests/core/bash-guard-friction.test.ts`): `perl -le`, `perl -0777 -ne`,
  `perl -E`, perl's second `-e`, an attached `perl -e'…'`, `python3 -Sc`, `ruby -ne`, `node -pe`, `node --eval=`,
  `php -R`, gawk's second `-e`, `bash -ec`, `bash -ec 'sh' <<EOF`, and a quoted program opening with `<` or `>`.
- Friction removed: `perl -0ne` and `perl -lne` scans with brace regexes and `$1`, and `awk` brace regexes, are
  allowed in a worktree.
- The guard differential golden moved one verdict, and it stayed a refusal in every context: the `node -e` program
  `/tmp` in a generated line is code, so the line's first refusal is now its nested `pi` harness
  (`guard-differential.test.ts`).
- **Accepted gap.** A shell-expanded runtime part inside interpreter code (`perl -e "chdir '$D'; unlink
  'ledger.json'"`) no longer sends the code's relative tokens to the suffix rule, because the code word is not a
  path argument. This is the existing gap for runtime paths in code (an environment read, a computed `chdir`): the guard
  judges literal code, and the fence is defence in depth (ADR-0067 D6), never the proof.
- deno's `eval` subcommand form is not read, as before.
