# ADR-0186: `agy` runs implementers

## Status
Accepted (2026-12-26). Amends [ADR-0184](ADR-0184-claude-runs-implementers.md), which kept `agy` read-only until its hooks
were shown to do what `claude`'s do.
Amended by [ADR-0192](ADR-0192-agy-and-claude-run-reviewers-and-agents-that-run-commands.md), which judges reviewers the same way, by [ADR-0196](ADR-0196-agy-and-claude-write-the-documents-of-planning.md), which adds documents, and by [ADR-0232](ADR-0232-global-agy-plugins-without-mcp-do-not-stop-agy-subagents.md), which narrows global customization refusal to global MCP server configurations.

## Context
`agy` 1.6.1 was probed headless in throwaway repositories, with an agent and hooks of ours in a plugin outside the
repository. Its hooks do enough, but it differs from `claude` in ways that decide the design:

- **A hook that fails refuses nothing.** The call is then left to the permission rules. With no allow rule, headless
  `agy` refuses the call and ends the run with `denied_actions`. A hook that answers `auto_approve` lets a call run
  without such a rule, and one that answers `deny` refuses it, tells the model why, and the model goes on.
- **The stream has no id for a call.** Hook and stream both name the conversation and the number of the step.
- **An exit code is only in the text of a result,** before the output. A command's result in the stream was word for word
  what the hook was told. Of any other tool the stream says only whether it failed, and how.
- **A command that takes longer than about ten seconds moves to the background,** whatever the call asks. The hook and the
  stream tell its end when it comes, with the true exit code, and `agy` gives no result before that. A command started with
  `IsDaemon` is not waited for.
- **Commands run in a terminal.** A test runner there waits for changes and does not end, and a program that asks for a
  password at `/dev/tty` waits for ever. `agy` stops a command by ending what is in that terminal's session.
- **It reads its task from its input,** and cuts off a message above about 190 KB without saying so.
- A result above about 10 KB is cut short, in the stream and in the hook, which names the file that holds it.
- With `inheritCustomizations: false` it used no hooks, rules, plugins, MCP servers, `.gemini` settings or `AGENTS.md` of the
  repository.

## Options Considered
1. **The process of ADR-0184, with one translation per program (chosen).** What differs between the programs is how a call
   and its end are worded, how the program is started, and how its own end reads. The rest exists once.
   - Pros: the same guards, recorder, agreement of the two witnesses and settlement. One suite of tests holds for both.
2. **A second process of its own for `agy`.**
   - Cons: two copies of the rule that decides whether a run counts.
3. **The disposable copy the read-only worker uses, and settling from its diff.**
   - Cons: nothing is refused while it happens, and nothing proves that a test failed before it passed.

## Decision
**An implementer whose route is `agy` runs there under the terms of ADR-0184: only in its attempt's own worktree, with every
call judged by Loom's Pi extension, and only when hook and stream agree.**

- **A call runs because Loom said so.** The settings allow nothing, and the hook answers `auto_approve` or `deny`. A hook
  that breaks therefore ends the run, which then counts as a fault.
- **The conversation and the step are a call's id.**
- **What must agree** is a command's whole result, and for every other tool whether it failed and the message.
- **A long result is read back from `agy`'s own file for that step,** and only when it has the length, the start and the end
  the preview names. Otherwise the preview counts, which says how the command ended too. A command can print the words of
  such a preview; any other path in them is ignored.
- **A command in the background is judged like any other,** since nothing about it is lost. A daemon is refused, and so is
  typing into a running command.
- **Commands get no terminal.** `hooks/scripts/plain-shell.sh` runs each again with nothing to read, a pipe to write to and
  a session of its own, inside the sandbox `confine-bash.sh` puts around it. `agy` no longer reaches such a command when it
  stops one, so a watcher ends it once the shell `agy` started is gone. What a command that ended leaves running stays, as
  under Pi. Without `setsid`, as on macOS, the command stays in the terminal's session and
  can still ask there.
- **An allowed call that nobody saw end is a fault,** also in a run that ended well.
- **`agy` may be quiet for an hour,** `claude` for twenty minutes: `claude` ends a command after ten, `agy` never does.
- **No server of another `agy` is used** (`--no-server`), since that would run the commands without what confines them.
- **The agent has a new name for each run,** which no repository can know, so none can bring an agent of that name.
- **The task goes to `agy`'s input,** since it holds the permission to write, and arguments can be read by every user of the
  machine. A long one is written to a file in the run's own folder, and `agy` is told to read that first.
- **Customizations of the operator's own make `agy` unavailable,** other than a `GEMINI.md`, as for a reader (ADR-0183). For an implementer that is said
  before the route is chosen, because a run that found out would have spent the attempt.
- **The transcript is named `agy-transcript`.** `agy` also keeps its own record of each run below `~/.gemini/antigravity-cli/`,
  and 1.6.1 has no switch against that. `claude` keeps none (`--no-session-persistence`).

## Consequences
- An implementer's route may list `local`, `claude` and `agy` in any order, and falls back across all of them.
- `agy` puts no wall of its own around the files: outside the worktree Loom's extension is the only guard, as it is for a Pi
  child. The sandbox confines commands on both.
- The words of a result are part of what Loom depends on. If a later `agy` words an exit differently, its commands count as
  failed, and no Task settles on a guess.
