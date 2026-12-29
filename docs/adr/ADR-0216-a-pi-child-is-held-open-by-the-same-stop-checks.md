# ADR-0216: A Pi child is held open by the same stop checks

## Status
Accepted (2026-12-28). Implements loom#571 for Pi children.

- Amends [ADR-0028](ADR-0028-one-stop-shell-runs-both-checks-sequence-lock-budget-and-counters.md): the stop shell now also
  runs in a Pi child, where it can hold. In the Pi parent it stays report-only.
- Amends [ADR-0202](ADR-0202-a-phase-ends-only-when-the-later-phases-parser-accepts-its-artifact.md): a Pi phase agent repairs
  its own artifact too.
- Amends [ADR-0171](ADR-0171-what-a-stop-lets-through-unanswered-stays-visible.md): the record also counts the stops that
  held the agent.

## Context
On Claude Code a stop check that fails keeps the same agent working. The agent still knows what it did, so it repairs the
fault in a few turns. On Pi the checks ran in the parent, after the child had ended. A failure was a note there, and the
repair took a new attempt or a new phase agent.

Pi has had the event for it since 0.87.0. `agent_before_settle` fires when an agent run would end. A handler may add a
message and ask for one more turn, and the event fires again at the end of that turn.

## Options Considered
1. **Judge in the child, before it settles, with the shared stop shell (chosen).**
   - Pros: the same rule, text and caps as on Claude Code. The child keeps its context.
   - Cons: the checks run twice, once in the child and once in the parent.
2. **Resume an ended child from the parent.**
   - Cons: the children run without a stored session, so there is nothing to resume.
3. **Let the parent skip what the child already judged.**
   - Cons: see "The parent judges everything again".

## Decision
**A Pi child that holds a write grant runs the stop checks of its Task, or judges the end of its phase, before it settles.
A failure keeps it working.** `pi/child-hold.ts` answers `agent_before_settle`.

- **Who is held.** An implementation agent, over the contract stubs and `runStopChecks`, in the order of Claude Code. A phase
  agent, over `observePhaseEnd` and `holdPhaseEnd`, which both harnesses share: a block that cannot be counted is never
  delivered. Both only while the child's grant is active and names the parent's ledger. Reviewers and the decompose agent
  hold no such grant, and a panel agent's grant names neither a Task nor a phase it ends, so none of them is held. A refused
  decomposition stays recorded for the re-spawn (ADR-0129).
- **What is read.** The child's own epoch in the parent's ledger, the TaskGraph its grant names, and for a phase the write
  calls in its session. The attempt is the one the TaskGraph named when the child started, so a late child never writes to
  a newer attempt's record.
- **The counts.** Each count is a file, keyed by the parent session and the grant's agent id, with the caps of Claude Code.
  The child also remembers what it counted and never clears a count. A count that cannot be read or written, or that reads
  lower than the child remembers, means no hold. The parent clears the counts when it settles the child.
- **When in doubt, let go.** The handler never throws: Pi reports a throw as an extension error, which the interactive
  launcher treats as a failed child. A fault, a held lock, a spent budget and a termination signal all let the child go, with
  a line on its stderr. A signal also stops the test run the check started. A run that was aborted or failed is not judged at
  all, nor one that another extension already continues, and these print nothing.
- **The message** carries the check's own text and asks for a complete final report. A launcher returns only the last
  message, which would otherwise describe the repair alone. Pi shows a launcher the hold as an appended entry. The
  interactive launcher keeps it in the transcript, and never answers with text from before it.
- **What is told afterwards.** The child leaves a small record of how its last check ended and how often it was held: it
  held the child, it was judged, it did not decide, or it failed, the last two with their reason. The parent adds that to
  its note, for a phase agent only beside a refusal. A missing record is said as well, with what can cause it. The Open Stop
  Checks record counts the holds of an attempt on both harnesses, and `helper orchestration status` shows them. The stop
  shell keeps that record only after it knows whether the block reaches the agent, so a block for an agent that had handed
  back, or was told to end, is not counted.

### The parent judges everything again
What the child decided is never evidence. The parent runs every check once more, over the bytes it settles.

- **What it costs.** One more run of the acceptance and affected runners for each settled child: at most 120 s each, usually
  much less. A child that is held pays for one more run per hold.
- **Why.** Between the child's check and its end, a background process of the child or another extension can still write.
  The child also runs in the process the model works in, so its word about itself proves nothing. A skip would need a
  digest of everything the runners read, which no check knows.

### Older versions
Pi before 0.87.0 never fires the event, and registering for it does nothing. Such a child ends as before, the parent reports
as before, and the note adds that the child left no word that it checked itself. The declared version range of Loom is
unchanged.

A child on `claude` or `agy` is started through a method of Pi that changed its arguments in 0.86.0 and again in 1.2.0.
`pi/agent-start-call.ts` knows all three forms. It finds the right one by calling a second runner, which holds only a
listener, until the listener hears the prompt and the system prompt. The version Pi exports is not used: an environment
variable can make it name another package than the one that runs. A Pi that takes none of the forms is refused by name.

### The second step: children on `claude`
These run Loom's extension in a host process (`pi/cli-child-host.ts`), which already holds the child's grant, but no Pi
agent run ends there. To hold them:

- add a `Stop` hook to the settings `pi/claude-child-program.ts` writes, sent through `pi/cli-child-bridge.ts`;
- let the host answer it with this module's judgement, as a block with the same message;
- keep `HOOK_SECONDS`, 360 now, above the budget of the checks;
- see once, live, that `claude -p` runs a `Stop` hook with `--setting-sources ""` and goes on after a block.

Children on `agy` stay report-only: `agy` has no event before its end that can ask for another turn.

## Consequences
- An implementation or phase agent on Pi repairs what its own stop check finds, without a new attempt.
- Tasks that share one tree meet a held runner lock more often, because the children now take it too. A held lock lets the
  child go, and the parent judges it.
- The count is a guard against an endless loop, not a security boundary: a child's shell runs as the same user.
- Another extension may still continue a child that Loom let go. The event then fires again, and the counts go on.
