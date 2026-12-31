# ADR-0230: A typed Loom command starts no runtime in the repository

## Status
Accepted (2026-12-31).

- Completes [ADR-0229](ADR-0229-a-hook-starts-no-runtime-in-the-repository.md), which did the same for the hooks and
  left this open.
- Amends [ADR-0178](ADR-0178-an-agents-problem-report-is-typed-and-answered.md): the recorded command
  begins with `bun --cwd=/`.

## Context
bun runs what a bunfig.toml in its directory preloads, and loads the `.env` there, before the first line of the script
it was given. Since ADR-0229 no hook starts it in the repository. The commands of the runbooks, of spawn texts and of
the engine's own messages still did: `bun <loom>/engine/src/cli.ts helper …`, typed in the repository under review. So
`/review-pr` on a stranger's branch ran that branch's preload with the user's rights.

Those commands are recognized by their text. The State File guard admits a helper by its words, the evidence recorder
mints a test run only from one bare form, and the subagent authority guard judges every path a command names.

## Options Considered
1. **A shell script that starts bun, as the hooks have.** Every guard, and every permission rule a user has written for
   `bun`, would have to learn another program.
2. **`LOOM_SESSION_DIRECTORY="$PWD" bun --cwd=/ …`.** The recorder refuses an environment prefix, because one can point
   a helper at another TaskGraph.
3. **`bun --cwd=/ <loom>/engine/src/cli.ts …`, and the launcher goes to the shell's `PWD` (chosen).**

## Decision
**Every Loom command for another repository begins with `bun --cwd=/` and names its script by an absolute path.** The
option has one owner, `engine/src/core/bun-root-start.ts`, for what prints such a command, what recognizes one and what
looks at how the process was started.

**The launcher enters `PWD` when bun was started with that option and no hook named a directory**
(`engine/src/session-directory.ts`). ADR-0229 did not trust `PWD` for hooks, which a program starts and whose `PWD` may
be that program's. A typed command has a shell, and the shell keeps `PWD` itself: bash corrects one it inherited.
Without a `PWD`, or with one that cannot be entered, the command ends with the reason and never goes on from `/`. A
program that starts a Loom command without a shell names the directory in `LOOM_SESSION_DIRECTORY`.
`scripts/lint-project.ts` and `scripts/ledger-epoch.ts` enter it the same way; the two Context Packet readers are given
absolute paths and need not.

**The guards take both forms for the same command** (`scriptArguments`), because a session that is already running has
read the old one. With the option, a relative script is none of Loom's: bun looks for it in `/`.

**The subagent authority guard does not count that `/` as a path the command reaches, for Loom's own scripts alone**
(`typedStarts`), since they do not work there. `/` is above everything the guard protects, so for any other script the
option still refuses the command: that script's relative words are looked up from `/`.

## Consequences
- `tests/docs/typed-command-start.test.ts` refuses a documented command that names the package and starts bun in any
  other way. `tests/e2e/hostile-repository.test.ts` types Loom's commands in a repository with such a preload.
- `tests/core/guard-differential.test.ts` holds the new form against the golden: no command is judged more loosely with
  the option, and Loom's own commands are judged the same.
- A subagent's Loom command inside a shell function, on a line the guard cannot read, or with its script behind a
  variable of the line is refused with the option where it was allowed without it. Such a line may give `bun` another
  meaning, or the variable another value. The commands an Agent is given have the path written out.
- A program that changes directory and starts bun itself, such as `env -C <dir>` or `find -execdir`, leaves the shell's
  `PWD` as it was, so the command works in the shell's directory. Use `cd`, or name the directory in
  `LOOM_SESSION_DIRECTORY`.
- **A TaskGraph pinned to an older engine is guarded by that engine**, which knows only the old form. A command its
  guards judge by its text, one that names the State File among them, is refused in the new form until the graph adopts
  a newer engine; the old form still works. The commands that engine prints itself have its own form.
- Not covered: commands for Loom's own checkout (`bun engine/src/cli.ts`, `bun scripts/lint-project.ts`), whose script
  is a relative path. Do not run them in a checkout of a branch you have not read; its tests would run its code as
  well.
- Not covered: whatever else runs in a stranger's repository, such as its tests and the checks it declares.
