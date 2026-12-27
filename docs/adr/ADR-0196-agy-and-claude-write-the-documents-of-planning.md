# ADR-0196: `agy` and `claude` write the documents of planning

## Status
Accepted (2026-12-26). Amends [ADR-0184](ADR-0184-claude-runs-implementers.md),
[ADR-0186](ADR-0186-agy-runs-implementers.md) and
[ADR-0192](ADR-0192-agy-and-claude-run-reviewers-and-agents-that-run-commands.md), which keep a phase that writes its
document on a Pi model, and [ADR-0046](ADR-0046-the-direct-edit-guard-protects-only-the-orchestrated-repository.md), whose
guard leaves alone what is outside the repository, for these programs.
Amended by [ADR-0198](ADR-0198-agy-and-claude-interview-the-user.md) (2026-12-26): an Agent that asks the user runs there too.

## Context
An operator could send code, reviews and looking around to Claude or Gemini with `/backends`, but of planning only the Agents
that write nothing. The brainstorm, the designs of a panel and the comparison of a plan with its spec stayed on a Pi model.

Each of these Agents leaves one document. In Pi its spawn carries a write grant: a token that is good for one run and names
the folders the document belongs in. Loom's extension takes the grant when the child starts and refuses every other edit. A
judged run on a CLI backend loads that same extension, so the guard was there. Two things were missing: a rule that lets such an Agent
start there, and a way for `claude` to write below `.claude/`, where these documents are.

## Options Considered
1. **A judged run that holds the same write grant (chosen).**
   - Pros: the same guard, folders and settlement as in Pi. No new way to write.
   - Cons: `claude` needs its own question answered, as said below.
2. **The program returns the text, and Loom writes the file.**
   - Pros: the program gets no tool to write with.
   - Cons: a long document in one answer, no edits, and a second way to settle a phase.
3. **`claude` with its permission checks off.**
   - Cons: nothing but our hook would stand between it and the rest of `.claude/`, its settings among them.

## Decision
**A Loom Agent whose document is written without asking the user runs on a CLI backend with every call judged, when its task
holds a write grant.** These are `brainstorm-agent`, `arch-designer-agent` and `plan-alignment-agent`.

- **Who writes documents is asked of the policy that issues the grants,** not listed again. An Agent added there is open here.
- **Without a grant it is refused.** Nothing would confine what it writes. `/backends` judges it as if it had one.
- **It works where a Pi child would,** in the project itself. Its commands are guarded and not confined, as in Pi.
- **An edit or a write lands where the grant says, or nowhere.** For Pi and Claude Code the guard also lets a write through
  that is outside the repository, such as a scratch file, since no orchestration is concerned with it. That is not a
  permission, and `claude` would have taken it for one and written the user's own settings. So for a judged program the
  guard judges every write: a document must be in the grant's folders, and an implementer's file in its worktree.
- **It gets what its definition gives it.** `plan-alignment-agent` has no `bash`, so it gets no commands, and one made all
  the same is refused. `agy` 1.6.1 searches only by running commands, so there it gets the search server of the read-only
  worker. Loom tells that server at the start what git ignores and where other checkouts are, and it leaves them out: this is
  a project people work in, and not a clean copy.
- **The grant is spent when the run starts,** so a run that fails goes to no other backend, as for an implementer. What can be
  known before is said before: without `node`, which the search server needs, `agy` is passed over for that Agent.
- **`claude` may write past its own rule only what Loom has allowed.** `claude` 2.1.354 holds back every write below
  `.claude/`. No allow rule and no `PreToolUse` answer changes that. In the mode `default` it asks a `PermissionRequest`
  hook, so a run that writes uses that mode. The hook grants an edit or a write that Loom has allowed with the same input and
  that has not ended, and denies everything else. This holds for implementers too, whose Tasks could not touch such a file.
- **An Agent that interviews the user stays in Pi:** `specify-agent`, `clarify-agent`, `architecture-agent` and
  `arch-interviewer-agent`. A program that runs without a terminal has nobody to ask.

## Consequences
- `/backends plan only claude` still needs a Pi model for the four Agents that ask questions; with `only` they are refused.
- On `claude` 2.1.354 with Haiku and on `agy` 1.6.1 with Gemini, a brainstorm wrote and then edited its document, with
  commands and without. Its try at the settings file beside it was refused each time, and Loom moved on to the next phase.
- `agy` leaves out a tool whose name is longer than 64 characters, without an error. It puts the plugin's name before a
  server's tool, so the random name Loom gives each run has a short start.
- An implementer on these programs can no longer write a scratch file with its edit tools. A command still can.
- `/backends` now shows `arch-judge-agent` as able to run there, as it already was.
- A full stop or colon after a path in a prompt was read as part of the path, and the grant then named a folder that is not
  there. This is fixed for Pi children as well.
