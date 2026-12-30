# ADR-0221: An implementation attempt writes no Git state

## Status
Accepted (2026-12-29). Closes loom#590.

- Extends [ADR-0127](ADR-0127-a-test-run-is-evidence-only-for-the-bytes-it-ran-over.md): its Bash pass over an attesting
  attempt becomes the pass of every attempt, and asks each one this rule too.
- Amends [ADR-0027](ADR-0027-pi-ledger-capture-through-one-shared-minting-rule.md): its contract had an attempt run
  `git mv` and see the new path recorded. That call is now refused. The minting rule itself stands.
- Completes [ADR-0167](ADR-0167-each-task-attempt-works-in-its-own-worktree.md) for the shared tree, which stays the default.
- Keeps the one Git write a brief asks for, the repair of [ADR-0158](ADR-0158-the-i6-repair-returns-a-file-only-to-bytes-its-proof-baseline-records.md).

## Context
Attempts that share the main tree share one index, one stash and one `HEAD`. A `git add`, `commit`, `stash`, `switch` or
`reset` by one of them takes in or moves the half-written files of the others, and a moved `HEAD` blocks the settlement
of every one. The prompts forbid some of these commands. No guard did.

No attempt needs any of them. The engine reads an attempt's work from the files on disk.

## Options Considered
1. **Judge every subcommand of Git by its words, and refuse a name Loom does not know (chosen).** One closed map gives
   each name the one judgment that reads its arguments.
2. **Sort the names into lists of readers and writers.** This was built first and was wrong. Many subcommands have both
   kinds of form, so a name proves nothing: `refs` and `reflog` stood among the readers, and both can also write.
3. **Only turn worktrees on by default.** That is the real wall and a separate decision: it needs a sandbox and costs
   disk and time. This rule holds until then, and in projects that never turn them on.
4. **A Git hook in the repository.** Rejected. It cannot see `add`, `stash` or `reset`, it changes the user's
   repository, and it cannot tell an attempt from its operator.

## Decision
**A Bash command of an implementation attempt is refused when it runs Git to change the index, `HEAD`, a branch, the
stash or the files of this project's repository, or when Loom cannot tell that it does not.**

- **Who.** Every implementation attempt, implementing or attesting, on both harnesses, through one function
  (`attemptBashBlock`). An attesting attempt's own rule is asked first and does not replace this one: it protects the
  files of the attempt's scope, and a stash, a commit or a branch switch names none of them. The operator, and an agent
  that is no implementation attempt, are not covered: some of those are told to commit.
- **One shell reader.** `gitInvocations` in `core/subagent-authority.ts` finds each Git command with the line walk every
  other judgment of that guard uses: wrappers, nested shells, substitutions, `xargs`, `find -exec` and script files
  included. `core/shared-tree-git.ts` judges what it finds, and reads no shell itself.
- **What it does.** Each form of a subcommand leaves that state alone, writes it, or cannot be read. The judgments were
  made from the manual page of each subcommand of Git 2.56. The records the state rests on count with it: an existing
  tag or note, a reflog, a worktree's record, the configuration, and objects that nothing refers to any more. So a new
  tag, a plain `fetch` and a plain `push` to a remote are allowed. A `fetch` refspec that stores anywhere but among the
  copies of a remote's refs, a `push` refspec that names or forces its destination, a repository to push to given as a
  path, pruning tags, `gc` and a setting are not. A form that runs a command of its own is unread; one table names the
  options that do (`GIT_COMMAND_OPTIONS`), shared with the classifier of read-only Git.
- **A command that edits the files it is given, as an Edit does, is allowed**: `apply` without an option that also
  changes the index, and `merge-file`. An attempt may edit its files, and these name the ones they edit.
- **Each judgment declares its class as data**: every form leaves, it is judged as writing whatever its words, every form
  runs a command, or its words say which. What may write on a line that cannot be parsed is read from it, and so is what
  the next test must run.
- **A line Loom cannot cut into commands** is refused when it names a subcommand that may write. The refusal says that it
  cannot be parsed or is nested too deeply, and to split or simplify it. A command that is too much to read
  ([ADR-0199](ADR-0199-the-guards-read-brace-expansion-one-word-at-a-time.md)) is refused whatever it names, since the
  guard did not read all of it.
- **The forms that are allowed are run.** `shared-tree-git-forms.test.ts` runs them in a scratch repository and compares
  the refs, `HEAD`, the index, the stash, the reflogs, the configuration and the files before and after. It also fails
  for a subcommand whose class lets some form through and that is neither run nor listed with a reason. A form that an
  older Git does not have is reported as skipped.
- **A name Loom does not know is refused**, because Git runs an alias or an external program for it and either may
  write. The refusal says so and asks for the Git command it stands for. A typed command whose own name may be more
  things than the walk spells out is refused too, unless its words would have Git leave everything alone.
- **Whose repository.** By the directory the command runs in, moved by `cd`, `-C`, `--git-dir` and `--work-tree` and
  resolved through symlinks. It is this project's when it shares the attempt's Git directory, as a linked worktree does,
  or keeps its own inside it, as a submodule does. Another repository is not this rule's concern. One that cannot be told
  is treated as this project's.
- **A script file is refused only for a certain write**, here or where Loom failed to observe the repository. A test
  harness makes its repositories at runtime and has no other way to write that down, so what the script's own words
  leave open is allowed, and so is a script Loom cannot read. A failure to observe the repository is not such a case, and
  the refusal gives its cause.
- **The issued restore stays allowed for an implementing attempt** (`issuedRestoreRoot`): a call of the shape the brief's
  own renderer prints, from the Task's start commit or, where none was recorded, from any full commit id, that names only
  files this Task alone lists. Which of those files the brief itself named is not checked, since restoring any of them is
  within the Task. It must run from the attempt's own root; from elsewhere it is refused, and the refusal says from where
  to run it. An attesting attempt restores nothing.
- **An attempt Loom cannot name runs no command.** On Claude Code that is a caller whose binding is pending or refused;
  on Pi, a child whose write grant was rejected when it started. Its edits are blocked too. The refusal gives the reason.
- **An attempt in a worktree of its own is held the same way.** The stash and the branches are still shared, a commit
  there is not what gets installed, and nothing in Loom relies on one.
- **`git mv` and `git rm` are refused on the Task's own files too**, and the refusal names plain `mv` or `rm`. Both also
  write the index every attempt shares, and Loom needs nothing staged: a plain `mv` is recorded under its new path just
  the same. This supersedes the part of the acceptance of ADR-0027 (FR-034, AS-041) that let an attempt run `git mv`. A
  `git mv` that did run still mints its destination: an agent that is no attempt may run one, and an older ledger may hold one.
- **The refusal says what to do instead:** leave the files in the tree, edit a change back, use `rm` or `mv`, read an old
  version with `git show`. Where the repository could not be told, it says how to name one.

## Measurement
The decision was run over the Bash commands of recorded implementer sessions: 1,151 attempts, 25,685 commands, of which
2,903 name Git.

| Verdict | Commands | Judged by hand |
|---|---|---|
| Allowed as the issued restore | 3 | right |
| Refused: writes this project (`mv`, `rm`, `add`, `restore`, `worktree add`) | 10 | right |
| Refused: the issued restore, in a form an earlier engine printed | 16 | not a cost: today's form is allowed |
| Refused: the attempt's own scratch repository, which Loom could not tell from this one | 17 | wrong; one retry each |

That is 17 wrong refusals in 25,685 commands. Each of those lines kept the directory in a variable, went on after a `cd`
that may have failed, or held a loop, so the directory Git would run in could not be told. The refusal names two forms
that can be. No command failed to be judged, and the slowest took between 42 and 72 ms in five runs. Judging the forms
instead of the names cost one of the 17, and reading the body of a function defined on the line another.

Allowing such lines was considered and left out. After a `cd` that fails, Git runs in the project. For a variable set on
the line, the walk knows the values it may hold, not the one it must. Of the 17 wrong refusals, reading variables would
have passed none, and assuming that every `cd` succeeds as well would have passed 6.

## Consequences
**Positive:**
- A sibling's half-written files and everyone's `HEAD` no longer depend on an agent following a sentence in its prompt.
- `HEAD` stands still while attempts run, which a commit per Wave (loom#358) needs.

**Negative:**
- It is feedback, not containment. Git started by a program, such as a test runner or interpreter code, is not on the
  command line. The worktree of ADR-0167 remains the wall.
- Some of what is on the command line is not read either. These kinds are known: a script file Loom cannot read; part of
  what a function defined on the line does, and an alias or a function from an earlier call; a command name that a
  substitution or an unknown variable prints, unless the substitution looks Git up; wrappers Loom does not know; and the
  dashed git-add programs, which run a subcommand without the word `git`. A trap's action is read (ADR-0179).
- A tool that reads only files Git knows does not see a new file until it is staged. Three of the ten right refusals
  were `git add` for that reason. A Nix flake can be named as `path:<directory>` instead.
- A subcommand a later Git adds is refused until it gets a judgment. A new writing option of one Loom knows is not
  noticed: the judgments have to be read again when Git changes.
- An attempt that reaches for `git mv` or `git rm` loses one call. Four of the ten right refusals were these: three `mv`
  and one `rm`.
