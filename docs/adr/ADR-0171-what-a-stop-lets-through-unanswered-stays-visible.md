# ADR-0171: What a stop lets through unanswered stays visible

## Status
Accepted (2026-12-24). Undecided-state part of loom#279.

- Amends [ADR-0028](ADR-0028-one-stop-shell-runs-both-checks-sequence-lock-budget-and-counters.md): the stop's outcome
  still carries text only, and the stop now also leaves a record beside it.
- Keeps INV-3: nothing a stop check observes is completion evidence.
- Amended by [ADR-0216](ADR-0216-a-pi-child-is-held-open-by-the-same-stop-checks.md) (2026-12-28): the record also counts the
  stops that held the agent, and stays while that count is above zero.

## Context
Every stop check fails open. A runner that times out, a lock another stop holds, a budget that ran out, a mutation
check that never ran, or a failing check at its block cap all let the stop proceed. The one trace was a note, shown
once, to whoever ran next. An hour later nothing could answer "which Tasks were never mutation-tested?", and a Wave
that looked settled could hold several Tasks no check had judged.

The Wave Gate answers some of these: it runs the acceptance tests, owner verification and lint again. Nothing later
runs the Task mutation check, and only a Wave check the project declares runs the affected tests.

## Options Considered
1. **A field on the Task in the TaskGraph.**
   - Pros: one place to read, kept for as long as the graph is.
   - Cons: breaks INV-3's isolation. The settlement would no longer be byte-identical under every check outcome, and
     every reader of a Task would have to know that the field proves nothing.
2. **Refuse to settle a Task with an undecided check.**
   - Cons: an infrastructure fault would strand finished work. Failing open is ADR-0028's decision, and it stands.
3. **A runtime record per attempt, for status and the two record checks' helpers (chosen).**
   - Pros: settlement, Proof, receipts and the Wave Gate cannot see it. An attempt has one authority digest, so a
     later attempt or graph never shows an older one's.
   - Cons: it is lost with the runtime directory. Status then shows nothing open for that attempt.

## Decision
**A stop that lets a check through without an answer keeps it as one of the attempt's Open Stop Checks, and
`helper orchestration status` lists them until they are answered or the Wave Gate completes the Task.**

- **What is open.** A check that did not decide (`undecided`, with its reason) or that failed (`failed`). A record
  check that never ran, or whose files changed after it ran, is undecided. A check with nothing to answer is not open,
  and neither is an owner check whose findings another Task answers.
  A stop whose checks crashed as a whole is listed once, as `all`, and then alone. A runner that crashes leaves
  open only itself and what had not run yet.
- **Lint is never listed.** The settlement right after the stop lints the same files and refuses what it cannot
  judge ([ADR-0164](ADR-0164-a-task-settles-only-when-its-changed-files-pass-lint.md)).
- **Each stop replaces the set,** a blocked one included, because an agent that already handed back settles all the
  same. A stop that leaves nothing open removes the file.
- **The attempt is the stopping agent's own,** as it was issued, not the Task's current one. A superseded agent that
  stops late leaves its successor's record alone. A stop whose harness cannot name its attempt keeps nothing.
- **Where.** `<runtime directory>/open-stop-checks/<attempt authority digest>.json`, in a store the idle sweep
  leaves alone: a swept record would read as "nothing open".
- **Answering later.** `helper mutation-check` and `helper owner-check` update their own entry when the last stop
  left it open. They never add one. When attempts are isolated and the last one ended without being installed, the
  helpers read the main tree, which does not hold its files: they leave the entry and say so, and status names no
  command for it.
- **What status shows.** Attempted Tasks of the current execute Wave that its Wave Gate has not completed, each check
  with its standing and what can still answer it. A record that cannot be read is named, never read as empty.
  Status names them and blocks nothing: `next` is the same with and without them.
- **Both harnesses.** Pi's report-only stop keeps the same record through the same port.
- **A fault is said.** A record that cannot be written becomes a line of the stop's message or the helper's output.

## Consequences
**Positive:**
- "Did not decide" can be asked for at any time during the Wave.
- The settled TaskGraph is still byte-identical under every check outcome; the isolation test holds it.

**Negative:**
- Status is advice here. An orchestrator can still settle a Wave whose Tasks were never mutation-tested.
- One small file per attempt with something open stays in the runtime directory after the Wave.
- The record is a file an agent's shell could write, like the Task mutation record.
