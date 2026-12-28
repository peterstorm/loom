# ADR-0113: The shell guards judge awk, cd and loops by what they write

## Status
Accepted (2026-12-01). Amends ADR-0067 (the subagent authority guard's assignments). Amended by ADR-0117: a
substitution's output, a known heredoc word and the state guard's placeholders are tagged word parts rendered by one
codec, no longer the spellings this record names. Amended by ADR-0120: both guards read every `cd`, `pushd` and
`popd` through one move resolver, which replaces the detection and admission this record describes for the state
guard; the scope policy for a move it decided is kept.

## Context
loom#282 collected read-only commands that the two Bash guards refused.

- **The state guard (`guard-state-file`)** refused:
  - `awk -F'"' '{t+=$2} END {print t}'` and `awk '{print $1}'` at the end of a pipeline that reads a completion
    report or the task graph. `awk` was on no allowlist, because a program can write (`print > "f"`,
    `system(…)`, `print | "sh"`) and so can an option (`gawk -i inplace`, `-f`).
  - `cd <run dir> && for f in …; do jq . "$f"; done`. `cd` had been removed from the allowlist (round 16)
    because it re-scopes relative paths: `cd .claude/state && rm *.json` names the guarded directory only in the
    `cd` segment, and the chain scope check skipped the writer.
  - `pgrep -af <pattern>`, which was on no allowlist.
  - `gh issue comment --body "$(cat <<'EOF' … EOF)"` when the body only mentions a state path. The substitution
    placeholder for a guarded body carried the \_\_subst\_\_ mark, so the word had no static spelling, and the gh
    classifier refused it.
- **The subagent authority guard (`guard-subagent-authority`)** refused two commands from the #227 reviewer:
  - `for o in $(seq 0 4096 41828); do bun read-context-packet.ts … --offset $o; done` was refused as "may
    write ∗" whenever the working directory was an ancestor of an authority root, such as the repository holding
    a run, the checkout holding `machines/`, or the directory above the subagent dir. A loop's words were judged
    as write arguments, and the substitution's opaque output, a wildcard one segment deep, names every child of
    the working directory. `T=$(seq 1 3); echo $T` was refused the same way.
  - Any gh call with a heredoc body was refused from such a directory. The body was the opaque output, and gh
    cannot be classified with an opaque word.

  The `do bun <reader>` segment was also not read-only. The read-only checks read the raw segment, so the head
  was the reserved word `do`.

Investigating these turned up fail-opens in the state guard. Each one was allowed before this change:

- `git grep x` with a quoted `cat` heredoc word whose text is `-O./evil.sh`, over a state file, and the same shape
  with `sort` and `--compress-program`. A known heredoc word was spelled as static text, which the classifiers admitted as an
  operand, while git and sort ran it as an option.
- `echo x > /tmp/./claude-subagents/agent.active`, `touch /tmp/x/../claude-subagents/agent.active` and
  `rm .claude/x/../state/other.json`. The front gate folded `//` but not `.` or `..` segments.
- `cat <state>; cd .claude && rm -rf state`, and the same move behind `\cd`, `'cd'`, `command cd`,
  `eval 'cd …'`, `(cd …)` and `{ cd …; }`. The writer named nothing guarded. The text match for a directory
  change missed the escaped and wrapped forms, and a `cd` to an ancestor did not put the writer's chain in scope.
- `for o in tmp; do rm -rf /$o/claude-subagents; done` in the subagent guard. The loop's value was never
  spliced into the write.

## Options Considered

1. **Classify each command by what it can write, and judge a directory change by where it may lead (chosen).**
   - Pros: each admission is a classifier with an explicit refusal list, in the same style as the existing git, gh
     and filter classifiers. A `cd` stops being a reason to refuse a read and becomes a reason to judge more
     chains.
   - Cons: the awk classifier refuses some read-only programs. Any `>` refuses `$1 > 5`, any `|` that is not
     part of `||` refuses a pipe, and the name `system` is refused anywhere, strings included.
2. **Allowlist `awk` and `cd` by name and rely on the redirect checks.**
   - Cons: `awk '{print > "f"}'` writes through its own program text, which no redirect check reads. `cd`
     reopens the round-16 bypass.
3. **Parse awk programs.**
   - Cons: three dialects, with gawk's indirect calls (`@f()` reaches `system`), `@include` and
     `@load`. A text scan that refuses every character a write form needs is smaller and fails closed.

## Decision
- **awk** (`engine/src/core/read-only-awk.ts`, a pure classifier wired into `isReadOnlySubcommandInvocation`).
  - The head must be exactly `awk`, `gawk`, `mawk` or `nawk`. The only options allowed are `-F` and `-v`, fused
    or separate, and then `--`. The program is the first word after them.
  - `awkProgramMayWrite` refuses a program that holds `>`, a `|` outside `||`, `@`, or the name `system`.
  - Every operand must be static and must not start with `-` (a lone `-` is allowed).
  - The classifier reads each word by `literalSpelling`. That function reads a word through its quotes, so
    `'{print $1}'` is the program `{print $1}`. Any expansion, glob or substitution placeholder makes the word
    null, and a null word is refused.
  - The environment prefix is limited to the locale names. AWKPATH and AWKLIBPATH are refused.
- **pgrep and pidof** join `READ_ONLY_STATE_COMMANDS`. They list processes and signal none. pkill stays
  excluded.
- **cd, pushd and popd** (`guard-state-file.ts`).
  - Admission: a segment whose literal first word is one of the three, with no environment prefix, is admitted.
  - Detection: directoryChanges in `shell-command-head.ts` found every move on the line through the head walker,
    so it saw reserved words, quotes, backslashes and wrappers, and it followed literal `eval` text. (loom#286 item 2
    replaced it, and both guards' own move readings, with the one move resolver: ADR-0120.)
  - Every chain on the line is in scope, as it already was for a binding, when a move:
    - is not a plain move;
    - has a target that is not one static word;
    - targets `-`, `+N`, `~`, `/`, `.` or a path with `..`;
    - names guarded state;
    - ends with a leading part of a guarded directory (`.claude`, `/tmp`);
    - or when a line that moves holds a `..` path segment anywhere, before the move or after it.
  - On a line with any move, every relative redirect target is unknown, for helpers as well as reads.
- **Known heredoc words** (`shell-match-views.ts`, `guard-state-file.ts`).
  - knownWordOutput spells a known word as static text only when its literal does not start with `-`.
    Otherwise the word stays opaque.
  - In the state guard, a known word whose body names guarded state gets a placeholder that keeps its guarded
    class (`active_task_graph` followed by the known text, or a path in the subagent dir). The placeholder ends in the
    known text rather than in \_\_subst\_\_. The word therefore stays guarded for every writer, redirect and
    program, and has the one static spelling the classifiers need.
- **Dot segments** (`referencesPattern`). Every view is also tested with `.` segments dropped and `x/..` folded.
  The folded view is tested beside the unfolded one, so folding can only reveal a mention, never hide one.
- **Subagent guard bindings** (`subagent-authority.ts`, amending ADR-0067's assignment rule).
  - A `for NAME in WORDS` header binds NAME to each word, as a bare assignment would (`assignmentsOf`).
    `readsOnlyPlainly` does not count the header as a read.
  - `wordRoles` replaces wordReaches and gives each word a role:
    - `reaches`: it may write the path it names or anything above it;
    - `names`: it names a path for its command and writes nothing above it (an environment prefix, a loop's
      keywords);
    - `binds`: it binds an inert name. A literal path inside a root still counts, but a glob or an opaque output
      names nothing at the binding. It is judged where the name is read.
  - The opaque output is spliceable. `T=$(cmd); rm -rf $T` is therefore judged as `rm -rf $(cmd)` is.
  - The read-only checks read the segment with its reserved words removed (`withoutReservedWords`), and with
    known heredoc words spelled as static text (`SegmentSite.known`). Path judgments keep the opaque view.

## Consequences
- The four commands in #282 and the two refusals in #227 are allowed in every working directory that was
  tested.
- The fail-opens listed under Context are refused, and each has a regression test. Further pre-existing
  fail-opens closed by the `cd` judgment are pinned in `tests/core/guard-state-file-write-targets.test.ts`.
- `awk '$1 > 5'`, any awk program that names `system`, and `awk -f` are still refused on a guarded line. A
  reviewer who needs them can write the comparison another way (`5 < $1`) or run the command in the parent
  session.
- A substitution's output bound to a name, or iterated by a loop, is now judged where it is read, with the same
  verdict as the substitution written inline. That includes the existing gap: the opaque output is matched as one
  path segment, so `rm -rf "$(cat f)"/x` is allowed from a directory where `cat f` could print a deeper path. The
  gap belongs to the "variable whose value the guard cannot see" class that `docs/security-audit.md` already
  records. Binding the output to a name does not widen it.
- Known residuals:
  - A line that never names a guarded literal is out of the state guard's scope. Such a line can be a
    multi-hop `cd .claude; cd state; rm *.json` or a substitution body that changes directory.
  - An ancestor of a state directory removed by name (`rm -rf .claude`) is not in the state guard's scope.
  - A symlink under a static `cd` target can lead anywhere.

## Note (2026-12-27): releasing a followed line was rejected
loom#400 asked for a program beside a state read to run although the line binds a variable, as in a scratch directory
kept in `T`. A rule that released a command once the line's values were followed, or once it was only piped into a
read, was built, reviewed and rejected. A line that binds a variable still has every chain judged.

- **The values are not all the shell's own to hold.** The shell writes or protects some variables itself, and others
  change what a later program does. A proof about values rests on a list of names, and a name the list misses is an
  allowance.
- **A harmless-looking program still writes.** A command can reach guarded state with no word that says so, and one
  command on the line can prepare what another runs. Each limit that closed one such way left a narrower rule.
- **The literal spelling already passes.** The commands of loom#400 are allowed with their paths written out. A refusal
  that comes from the binding alone now says so, and says to write the value out or use a separate call. It says
  nothing of the kind for a command that may be headed for guarded state.
