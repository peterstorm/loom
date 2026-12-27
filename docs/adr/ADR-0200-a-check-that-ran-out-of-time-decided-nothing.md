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
  precedence infrastructure already has: on a loaded machine that failure may have the same cause. The message gives it
  in full (each failed acceptance test and who can repair it, the lint's refusal), because the result is stored nowhere.
  The operator can then repair it instead of waiting for another run.
- **Acceptance.** When the stopped check had a report to write, acceptance is not judged: a testcase that a missing or
  partial report lacks says nothing. The rejection records that as `unjudged`, so that it cannot be read as acceptance
  that found nothing wrong, and the message says it. A report an earlier run left is not taken for this run's, as before: the runner
  reads only a report that changed since the check started.
- **Recorded passes** (ADR-0194). The clean passes of the other reusable checks stay recorded, so the next run skips
  them. The stopped check loses its own. Where acceptance was not judged and a contract has a failure so far, a
  check also loses its pass when its report holds a testcase of that contract, or when no testcase can be read from it.
  Otherwise the next run could reject the Wave for good on that report without running the check again. A passing testcase
  is enough: that report may be the one that lacks what the contract misses. A report that holds only other tests keeps
  its pass.
- **A result an older engine published.** Its slot can hold a timeout, and a slot is never rewritten. The gate and
  status then use a second slot beside it (`<workspace digest>.after-timeout.json`), so that run can be resumed too. Only
  a result of the authorized suite is set aside this way. Any other conflict still blocks.
- **The engine's own checks** have no time limit here. A result that says one of them ran out of time is refused as not
  the authorized one (`timeout-without-limit`). Owner verification limits its own test runs and keeps its own findings.
- **A signal the engine did not send** (`signal-termination`) still decides against the Wave.

## Amendment: a failure the reports show has its own suspects
Added with the amendment of ADR-0194, whose rule for a rejected acceptance is now the same function (`suspectReports`).
When the reports show each testcase of a failure going wrong, only the checks whose report holds one of them lose their
pass, not every check that reports part of the contract. A due testcase that is missing or was only skipped keeps
the rule under Decision.

## Amendment: the operator raises a limit
In the run of 10 Waves described under Context, the limits of its two full test suites were 616.8 s and 625.0 s, and a
passing suite took 618 to 620 s. The limit is frozen with the manifest, so such a check blocked every resume, and only a
new population could change it.

`helper orchestration raise-time-limit --check <id> --timeout-ms <n> --reason <text>` raises the limit of one Wave check
for the rest of the run.

- **Its own field.** Each raise is appended to `completion_time_limits` in the State File, with the check, the limit
  before, the limit after and the reason. The manifest and its digest do not change. The loader refuses a raise of a
  check the manifest does not have, and one that does not start from the limit in force.
- **One place applies it.** `authorizeWaveCompletionSuite` takes the raises as a required argument, so the gate, status
  and the loader authorize the same suite. The suite digest covers the limit in force.
- **Only upwards,** to at most what a manifest may declare (86400000 ms), and only during execute. Asking for the limit
  in force changes nothing.
- **Not over an accepted suite.** While the active Wave holds an accepted suite a raise is refused, because its receipt
  would no longer match, and nothing needs the raise. Archived suites of completed Waves still load.
- **While a gate runs its suite** a raise is allowed. That suite then records no receipt and no passes in the State File.
  A result it publishes to the Run Directory lies under the old suite digest and is not replayed, so a resume runs the
  suite again under the new limit.
- **The run stays the same.** The gate's registration does not depend on the suite digest: raise, then resume.
- **The operator decides.** The timeout message prints the command with the check filled in, and the model asks the user
  first. No subagent may call it. It does not wait for subagents to stop, because no limit here judges their work.
- **A recorded pass** (ADR-0194) covers the check's limit, so a raise also makes that check run once more.
- A new population drops the raises. `helper retro-facts` lists them, so that a retro can propose a better limit for the
  manifest.

Rejected: a new manifest in the State File (its digest would change, and with it every receipt that names it), and a
higher limit chosen by the engine (a check that hangs would cost ever more, and nobody would have decided it).

## Consequences
- A loaded machine costs a resume, not a gate.
- A check that hangs blocks until it is fixed. A check whose limit is too short blocks until the operator raises the limit
  and a resumed run finishes within it.
- A Wave with a real failure beside a timeout is run again before it is rejected for good.
- A slow check that reports part of a contract's tests, or whose report is not JUnit, is run again when the check with
  the missing tests ran out of time.
- A check that should have reported a contract's tests, and exited 0 with only other tests, keeps its pass. The next run
  can then reject the Wave because no report ran them, without running that check again: nothing in its report tells it
  from an unrelated one.
