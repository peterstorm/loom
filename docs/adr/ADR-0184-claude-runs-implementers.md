# ADR-0184: `claude` runs implementers

## Status
Accepted (2026-12-26). Amended by [ADR-0186](ADR-0186-agy-runs-implementers.md), which adds `agy`, and by
[ADR-0192](ADR-0192-agy-and-claude-run-reviewers-and-agents-that-run-commands.md), which judges reviewers the same way, and by
[ADR-0196](ADR-0196-agy-and-claude-write-the-documents-of-planning.md), which takes from these runs what a Pi child may write
outside its worktree. Amends [ADR-0183](ADR-0183-agy-and-claude-run-read-only-subagents.md), which sends only work that an
answer settles to a CLI backend.
Amended by [ADR-0211](ADR-0211-an-outage-may-be-of-one-model-and-the-launcher-keeps-them-all.md): a program that never got to work is out with
the model that was asked for, or with every model when it broke before it said a word.

## Context
A Pi implementer is a Pi process that loads Loom's extension. The extension refuses what the Task may not do, records what
was done in the parent's evidence ledger, and lints each edit. Settlement then reads the child's messages and that ledger.
`claude` loads no Pi extension, so ADR-0183 passes it over for every Agent that writes.

Claude Code 2.1.354 was probed headless in a throwaway repository, with the setup of the user and the project left out
(`--setting-sources ""`) and hooks of ours given by `--settings`:

- `PreToolUse` ran before every tool call. A call it refused with exit 2 did not run, and the model was told why.
- `PostToolUse` and `PostToolUseFailure` carried the input and the result, a failed command's exit code among them.
- Its Bash tool reads the file `BASH_ENV` names, so the script that confines a Pi child's shell confines this one.
- `--restricted` refused a write outside the working directory.
- `--safe-mode`, which the read-only worker uses, turns off hooks given by `--settings` too.
- The result of a command with much output is cut short, in the stream and in the hook, which names the file that holds it.
- The stream carries each tool's own result beside the text the model reads (`tool_use_result`), and it equalled what the
  hook was told in each of 34 calls: all six tools, failures, spilled and odd output, calls side by side, and results a
  hook objected to or added to.
- A command that ran past its time limit was ended and reported as failed. It was not moved to the background.

## Options Considered
1. **Loom's own Pi extension judges `claude`'s calls (chosen).** A process beside `claude` loads the extension as a Pi
   child does, and the hooks hand it each call and result in Pi's words.
   - Pros: one set of guards, one recorder and one settlement. A rule added for Pi children holds here the same day.
   - Cons: a second process per implementer, and a translation that has to stay right.
2. **Loom's Claude Code hooks.**
   - Cons: they judge a subagent of a Claude Code session. Here `claude` is the session, and the grant, the roster and the
     attempt belong to a Pi parent. Every one of them would need a second way to find its authority.
3. **Settle from the diff alone.**
   - Cons: nothing then proves that a test failed before it passed, and nothing is refused while it happens.

## Decision
**An implementer whose route is `claude` runs there when its attempt has a worktree of its own. Every tool call passes the
same extension a Pi child loads, and the parent settles the run as it settles a Pi child's.**

- **Fail closed.** A hook that cannot reach the process, or gets no clear answer, refuses the call.
- **Two witnesses must agree.** The messages handed to settlement take each result from the hook, which can restore a long
  output, and only when the stream says word for word the same. A call that ran without being judged makes the run a fault,
  whether it succeeded or failed. So does a call the stream does not show, a second end of one call, and an end the stream
  tells otherwise. A command of the child can reach the process and could report a test run that never was, also about
  itself while it runs, and keep the true report away.
- **This is no wall against a hostile program.** The confined shell runs as the same user (`core/bash-confinement.ts`), so a
  program that sets out to could write into `claude`'s own output, or into the file a long output was moved to.
- **It reads its project and writes only its worktree.** `--add-dir` names the project, so a plan that is not committed can be
  read as a Pi child reads it. `claude` would let its tools write there too; the extension refuses
  that as it refuses a Pi child.
- **A path means one file, or the call is refused.** Loom judges the text of a path and the program opens the file. A path
  that goes up with `..` can pass a link on the way and end elsewhere, so it is refused, and so is one with a space around it,
  which a program may cut off. Pi's own tools take a leading `@` or
  `~`, a `file://` address and unusual spaces for another path than the one written, so a Pi child may not name a file that
  way either (2026-12-28: an implementer could write to the main tree like that).
- **Nothing starts in the worktree but `claude`.** The process and the hook run on bun, which runs what a configuration file
  in its folder names. The child writes there, and could so answer for the hook.
- **Every command starts at the root of the worktree,** as a Pi child's does. `claude` would carry a `cd` over to the next
  call, and a relative path would then be judged as another file than the one it writes. A call from elsewhere is refused.
- **A run without a result of its own is a fault,** however much it did.
- **An abort gives `claude` eight seconds.** It runs each command in a session of its own, which no signal of ours reaches,
  and needed 1.8 seconds to end one. A `claude` that hangs for longer is killed, and a command it left would then run on.
- **Only our extension is loaded,** none of the user's or the project's own, and `claude` runs its commands in bash, whatever
  the user's shell is, since only bash reads the file that confines them.
- **The tools** are `Read`, `Grep`, `Glob`, `Edit`, `Write` and `Bash`. A command in the background is refused: nothing
  would tell how it ended.
- **The transcript has a name of its own,** `claude-transcript`. A result that carries only `claude-result` is an answer, and
  settles no implementer.
- **An unknown exit is a failure.** Pi reads a result without an error as exit 0.
- **No second backend for one attempt.** The grant is spent when the run starts. A run that fails settles as an environment
  fault, and its retry chooses a route anew. A `claude` that never got to work, because the model does not exist or the
  program breaks at once, counts as out for five minutes: the retries would otherwise all come back to it. This also holds
  for subagents that only read. When only the model is at fault, another model of `claude` is still tried; when the program
  broke before it said a word, none is ([ADR-0211](ADR-0211-an-outage-may-be-of-one-model-and-the-launcher-keeps-them-all.md)).

## Consequences
- A project that does not isolate its attempts keeps its implementers on Pi models.
- `agy` stays read-only until its hooks are shown to do the same. They were: see [ADR-0186](ADR-0186-agy-runs-implementers.md).
