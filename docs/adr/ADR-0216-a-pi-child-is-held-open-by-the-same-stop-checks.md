# ADR-0216: A Pi child is held open by the same stop checks

## Status
Accepted (2026-12-28). Implements loom#571 for Pi children, and since 2026-12-31 for children on `claude`.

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

### The parent judges everything again (amended 2027-01-02 by loom#624)
Originally the parent re-ran every stop check unconditionally after each child ended, doubling acceptance and affected runner wall-clock time on every Pi Task.

**Amendment (loom#624): verified receipt reuse for implementation children.** When an implementation child's stop checks all decide cleanly (`judged`, zero unanswered checks) and the workspace tree digest, frozen verification manifest digest, and child ledger epoch digest stay identical across `runStopChecks`, `pi/child-hold.ts` attaches an HMAC-SHA256 `ChildStopCheckReceipt` (keyed by a domain-separated key derived from the child's write-grant token) to the child's stop record. On settlement, `pi/subagent-stop.ts` (`settleImplementationStopChecks`) verifies the receipt against its own live workspace, manifest, and ledger observations through the shared `observeChildStopReceiptExpectation` seam:

- **When verified:** the parent reuses the receipt's report line and skips re-running the five parent-side stop checks.
- **When missing, unreadable, invalid, or drifted:** the parent fails closed and re-runs every stop check from scratch (report-only). Phase children never emit or reuse receipts; the parent always runs phase settlement.
- **Trust and digest boundary:** because the write-grant token is present in the child's prompt, the HMAC guards against cross-attempt reuse, stale records, and post-exit drift rather than an adversarial child process; and the workspace digest excludes canonical State File paths, gitignored files, declared stop-check report paths, and out-of-tree subagent records. This trade-off is safe because stop checks are never completion evidence (INV-3): the Wave Gate still independently verifies every Task.

### Older versions
Pi before 0.87.0 never fires the event, and registering for it does nothing. Such a child ends as before, the parent reports
as before, and the note adds that the child left no word that it checked itself. The declared version range of Loom is
unchanged.

A child on `claude` or `agy` is started through a method of Pi that changed its arguments in 0.86.0 and again in 1.2.0.
`pi/agent-start-call.ts` knows all three forms. It finds the right one by calling a second runner, which holds only a
listener, until the listener hears the prompt and the system prompt. The version Pi exports is not used: an environment
variable can make it name another package than the one that runs. A Pi that takes none of the forms is refused by name.

### The second step: children on `claude` (2026-12-31)
These run Loom's extension in a host process (`pi/cli-child-host.ts`), which holds the child's grant, but no Pi agent run
ends there. `claude` asks before it ends, with its `Stop` hook. Seen live with 2.1.354, headless and with
`--setting-sources ""`: a hook that exits 2 keeps the run going, its reason comes back in the stream as a user's text, the
hook is asked again at every end, and only the last end prints a result line.

**A `claude` child that writes is held by the same judge as a Pi child: the host asks Loom's extension the question Pi
would ask it.**

- **The question is Pi's own event.** The host sends `agent_before_settle` through the `emitBoundary` of Pi's extension
  runner, the way Pi's own session does, and reads from the answer whether the child goes on and with which message. So
  `pi/child-hold.ts` stays the only judge, with its counts, its caps and its word for the parent. A Pi before 0.87.0 has
  neither the event nor that method: the child ends as before, with a line on its stderr.
- **An end fails open, a call fails closed.** A call that nobody can judge is refused with exit 2. The same exit at an end
  would keep a child working with nobody there who could let it go. So the end has a hook program of its own
  (`pi/cli-child-end-hook.mjs`), a type of its own for its command, and an answer that is no part of what a call is told. No
  judge, no answer in time, an answer that makes no sense and a hook that cannot start all end with 0.
- **It is judged over every call before it.** The end waits its turn in the one queue of the calls. The host then puts every
  call it judged, a refused one too, in the session the extension reads, as a Pi child's session does (`judgedMessages`). It
  makes them as it makes the messages for the parent, so both judge a phase agent over the same writes.
- **What is not held.** A run whose record of calls has a fault counts for nothing, so nothing of it is repaired. A child
  whose parent asked it to end is let go. Work that only reads gets no such hook.
- **The time.** The host may take 360 s for an end, more than the budget of the checks, and `claude` waits 420 s for the
  hook. When `claude` is gone while a check still runs, the host waits for the check: it runs the project's tests in the
  child's worktree, and holds the runner lock.
- **Two limits end a loop.** The caps above, and one of `claude` itself, which ends a turn after too many blocks in a row.
- **The answer** is the last message, as for a Pi child. The text that told the child to go on is no message of the
  transcript, and the parent judges everything again.

Children on `agy` stay report-only: `agy` has no event before its end that can ask for another turn.

## Consequences
- An implementation or phase agent on Pi, or on `claude` under Pi, repairs what its own stop check finds, without a new
  attempt.
- Tasks that share one tree meet a held runner lock more often, because the children now take it too. A held lock lets the
  child go, and the parent judges it.
- The count is a guard against an endless loop, not a security boundary: a child's shell runs as the same user.
- Another extension may still continue a child that Loom let go. The event then fires again, and the counts go on.
