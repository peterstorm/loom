# ADR-0200: A check that ran out of time decided nothing

## Status
Accepted (2026-12-27). Part of loom#257. Extends ADR-0111, which made a class-level error infrastructure, to a
completion check stopped at its time limit.

## Context
A Wave Gate stops a completion check that runs past its `timeoutMs`. The engine counted that as a failure of the Wave:
it published the rejection to the run's result slot, and every resume replayed it. The operator could only abandon the
gate and start a new one, which paid for every other step of the gate again.

In one run of 10 Waves, 13 of 24 abandoned gates were this. The suites were stopped because other work loaded the
machine. The code had no fault, and several reports held only passed tests.

## Options Considered
1. **A check that ran out of time is an infrastructure failure (chosen).** The gate blocks, nothing is published, and a
   resume runs the suite again in the same run.
   - Cons: a check that always hangs blocks every resume, and each one costs the whole time limit.
2. **Keep it a rejection, and offer a command that clears the slot.** Rejected: the operator would have to know that the
   rejection means nothing, and a published result could then be removed.
3. **Run the check again at once, by itself.** Rejected: the machine is most likely still loaded, and a check that hangs
   would cost its limit twice before anyone hears of it.
4. **Read the report of the stopped check, and accept it when every test passed.** Rejected: a report cut short does not
   say what it lacks.

## Decision
- **The failure.** `timed-out` is an infrastructure failure and carries the check's limit. It is never a pass. How the
  process ended (signal, exit code) and what became of its report follow from the stop, so they are not failures of
  their own.
- **The message** names each such check and its limit, says that it decided nothing, and says what to do: free the
  machine of other work and resume the run.
- **A failure decided beside it** (another check exited non-zero) does not make the rejection final. This is the
  precedence infrastructure already has: on a loaded machine that failure may have the same cause. The message lists it,
  so the operator can repair it instead of waiting for another run.
- **Acceptance.** When the stopped check had a report to write, acceptance is not judged: a testcase that a missing or
  partial report lacks says nothing. A report an earlier run left is not taken for this run's, as before: the runner
  reads only a report that changed since the check started.
- **Recorded passes** (ADR-0194). The clean passes of the other reusable checks stay recorded, so the next run skips
  them. The stopped check loses its own.
- **A result an older engine published.** Its slot can hold a timeout, and a slot is never rewritten. The gate and
  status then use a second slot beside it (`<workspace digest>.after-timeout.json`), so that run can be resumed too. Only
  a result of the authorized suite is set aside this way. Any other conflict still blocks.
- **The engine's own checks** have no time limit here. A result that says one of them ran out of time is refused as not
  the authorized one (`timeout-without-limit`). Owner verification limits its own test runs and keeps its own findings.
- **A signal the engine did not send** (`signal-termination`) still decides against the Wave.

## Consequences
- A loaded machine costs a resume, not a gate.
- A check whose limit is too short, or that hangs, blocks until it finishes within its limit. The limit is frozen with
  the manifest.
- A Wave with a real failure beside a timeout is run again before it is rejected for good.
