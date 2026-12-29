# ADR-0221: An implementation attempt writes no Git state

## Status
Accepted (2026-12-29). Closes loom#590.

- Extends [ADR-0127](ADR-0127-a-test-run-is-evidence-only-for-the-bytes-it-ran-over.md): its Bash pass over an attesting
  attempt now also judges an implementing one, by a rule of its own.
- Completes [ADR-0167](ADR-0167-each-task-attempt-works-in-its-own-worktree.md) for the shared tree, which stays the default.
- Keeps the one Git write a brief asks for, the repair of [ADR-0158](ADR-0158-the-i6-repair-returns-a-file-only-to-bytes-its-proof-baseline-records.md).

## Context
Attempts that share the main tree share one index, one stash and one `HEAD`. A `git add`, `commit`, `stash`, `switch` or
`reset` by one of them takes in or moves the half-written files of the others, and a moved `HEAD` blocks the settlement
of every one. The prompts forbid some of these commands. No guard did.

No attempt needs any of them. The engine reads an attempt's work from the files on disk.

## Options Considered
1. **Refuse a closed list of writing subcommands (chosen).**
2. **Allow a closed list of reading subcommands.** Safer against a subcommand Git adds, but it refuses harmless reads,
   and a refused read teaches the agent to work around the guard. The chosen rule keeps most of that safety: a name on
   neither list is refused too.
3. **Only turn worktrees on by default.** That is the real wall and a separate decision: it needs a sandbox and costs
   disk and time. This rule holds until then, and in projects that never turn them on.
4. **A Git hook in the repository.** Rejected. It cannot see `add`, `stash` or `reset`, it changes the user's
   repository, and it cannot tell an attempt from its operator.

## Decision
**A Bash command of an implementation attempt is refused when it runs Git to change the index, `HEAD`, a branch, the
stash or the files of this project's repository, or when Loom cannot tell that it does not.**

- **Who.** An attempt whose write mode is implementing, on both harnesses, through the one function that already held an
  attesting attempt (`attestedBashBlock`). An attesting attempt keeps its stricter rule. The operator, and an agent that
  is no implementation attempt, are not covered: some of those are told to commit.
- **One shell reader.** `gitInvocations` in `core/subagent-authority.ts` finds each Git command with the line walk every
  other judgment of that guard uses: wrappers, nested shells, substitutions, `xargs`, `find -exec` and script files
  included. `core/shared-tree-git.ts` judges what it finds, and reads no shell itself.
- **What it does.** Each subcommand of Git leaves that state alone, writes it, or depends on its options: `branch`,
  `apply`, `stash list` and dry runs are read by their words. A tag, a fetch and a push are allowed.
- **A name that is not Git's own is refused**, because Git runs an alias or an external program for it and either may
  write. The refusal says so and asks for the Git command it stands for.
- **Whose repository.** By the directory the command runs in, moved by `cd`, `-C`, `--git-dir` and `--work-tree` and
  resolved through symlinks. It is this project's when it shares the attempt's Git directory, as a linked worktree does,
  or keeps its own inside it, as a submodule does. Another repository is not this rule's concern. One that cannot be told
  is treated as this project's.
- **A script file is refused only for what it certainly does here.** A test harness makes its repositories at runtime and
  has no other way to write that down.
- **The issued restore stays allowed exactly as printed** (`issuedRestoreRoot`). The command is read back and must equal
  what the brief's own renderer makes of it, name only files that this Task alone lists, and use the Task's start commit.
  It must also run from the attempt's own root. One changed character makes it an ordinary Git write.
- **An attempt in a worktree of its own is held the same way.** The stash and the refs are still shared, a commit there
  is not what gets installed, and nothing in Loom relies on one.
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
| Refused: the attempt's own scratch repository, which Loom could not tell from this one | 15 | wrong; one retry each |

That is 15 wrong refusals in 25,685 commands. Each of those lines kept the directory in a variable, went on after a `cd`
that may have failed, or held a loop, so the directory Git would run in could not be told. The refusal names two forms
that can be. No command failed to be judged, and the slowest took 32 ms.

Allowing such lines was considered and left out. After a `cd` that fails, Git runs in the project. For a variable set on
the line, the walk knows the values it may hold, not the one it must. Reading variables would have passed none of the 15,
and assuming that every `cd` succeeds as well would have passed 6.

## Consequences
**Positive:**
- A sibling's half-written files and everyone's `HEAD` no longer depend on an agent following a sentence in its prompt.
- `HEAD` stands still while attempts run, which a commit per Wave (loom#358) needs.

**Negative:**
- It is feedback, not containment. Git started by a program, such as a test runner or interpreter code, is not on the
  command line. The worktree of ADR-0167 remains the wall.
- A tool that reads only files Git knows does not see a new file until it is staged. Three of the ten right refusals
  were `git add` for that reason. A Nix flake can be named as `path:<directory>` instead.
- A subcommand a later Git adds is refused until it is put on a list.
- `git mv` and `git rm` on the Task's own files are refused although `mv` and `rm` are not. The index is what differs.
