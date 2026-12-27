# ADR-0194: A completion check is not repeated for paths that cannot affect it

## Status
Accepted (2026-12-26). Second part of loom#256, after
[ADR-0190](ADR-0190-a-later-wave-gate-round-defers-its-advisories.md). Adds an optional key to a check of the
operator's verification manifest.

## Context
A Wave Gate accepts a completion suite for one exact workspace. Every review round that changes a byte makes the
receipt stale, so the next gate runs every check again. In the run that reported loom#256 one Wave ran a
15 to 25 minute integration check five times, and several of those rounds changed only documentation or comments.

The issue asks for reuse "keyed on the production-byte digest". The engine cannot know which bytes are production
bytes for a given command. A test file decides nothing for a formatter and everything for a test runner, and a
documentation file can be test input. Guessing wrong here would accept a Wave on a result that no longer holds.

## Options Considered
1. **The operator declares, per check, the paths that cannot affect it (chosen).**
   - Pros: the one who chose the command says what it reads; nothing changes for a check without a declaration; the
     declaration is frozen with the manifest, so no agent can widen it.
   - Cons: a wrong declaration reuses a stale pass, as a wrong command would verify the wrong thing.
2. **Leave out what the frozen classification calls tests, docs or comments.** Rejected: it is a guess about the
   command, and for the check that costs most, a test run, it is wrong.
3. **Run only the changed test classes.** Rejected: a completion suite is the one place where the whole project is
   checked. The affected runs at each Task's stop already do the narrow run.
4. **Observe which files a command opens.** Rejected: it needs tracing on every platform, and a file a command would
   have read after a change is not among those it did read.

## Decision
- **The declaration.** A check in a schema-2 manifest may hold `unaffectedBy`, a non-empty list. An entry is a
  repository-relative path, which names itself and everything beneath it, or `*.<suffix>`. It is frozen and enters the
  manifest digest and the suite digest. A check without it keeps the digest it always had.
- **The recorded pass** (`completion_check_passes`, at most one per check). It holds the check's digest, the digest of
  the workspace without the declared paths (the input digest), the run that earned it, and the report's digest. It
  belongs to the TaskGraph, not to a run, so it outlives a gate that is abandoned.
- **Reuse** (`core/completion-check-passes.ts`, pure). A suite answers a check from its pass when both digests match
  and the report on disk still has the recorded digest. Its result then says `reusedFrom` and names the run. Any
  difference runs the check. The reports are read again for the acceptance judgement, whichever run wrote them.
- **An overtaken report.** A check the suite does run can replace or remove the report a reused result rests on. The
  suite looks again after the runs and runs each overtaken check too, until every reused result left has its report.
- **What is recorded.** Only an exit of 0 with the report its policy asks for. A rejected suite still records the
  checks it holds nothing against, because a gate is often rejected by one check while the slow one passed. It forgets
  the pass of a check it does hold something against: a failed run, a class-level error, or a rejected acceptance its
  report can be behind (see the amendment). A result that was not the authorized one is no evidence, so it forgets every pass. The
  next run looks at those afresh, so a repaired environment is seen.
- **Acceptance files always count.** The files of an Acceptance Contract are part of every check's input, whatever its
  operator declared.
- **The engine's own checks always run.** The full-tier lint and owner verification declare nothing. A result that says a
  check was reused is refused (`unauthorized-reuse`) when that check declares nothing. Replay and the State File loader hold
  the same rule as the run.
- **A pass that cannot be recorded blocks the gate**, also when the suite passed. When the suite was rejected, that
  reason comes first. Another suite's newer record is never overwritten.

## Amendment: a rejected acceptance forgets only the passes it can come from
Added 2026-12-27 for loom#284. At first a rejected acceptance forgot the pass of every check with a report. An acceptance
test that measures time can fail because the machine was busy. Even in a check of its own, one such failure made the next
gate run the whole test suite again.

`suspectReports` (`core/acceptance-contract/gate.ts`) now names the checks whose report a failure can come from, and only
those lose their pass. ADR-0200 uses the same function where acceptance was not judged.

| The failure | Suspect reports |
|---|---|
| A due testcase failed, a testcase passed or was skipped in its RED Wave, or a testcase names no anchor | each report that holds the testcase, so both when two do |
| A due testcase was only skipped, or a due or pending testcase is in no report | all: another check may be the one that should have run it |
| A file was not collected, an anchor has no testcase, or no report holds the contract | all |
| A class-level error or a collection error stands where a due testcase should be | all; the check whose report holds a class-level error loses its pass for that alone |
| The contract cannot be judged at all | all |
| Any failure, beside a report that cannot be read | that report too |

With several failures, a report suspect for one of them is suspect. While a stopped check still owes its report, "all"
means the reports that hold a testcase of the same contract (ADR-0200).

The check a rejection is reported against is only the first with a report, so being named there no longer costs a pass.
What a gate accepts did not change: the rule decides only what the next gate runs again.
[An isolated check for a timing-bound acceptance test](../verification.md#an-isolated-check-for-a-timing-bound-acceptance-test)
builds on it.

## Consequences
- A round that changed only declared paths repeats the lint and the undeclared checks, not the slow one.
- A pass says nothing about what is outside the workspace digest: ignored files, installed packages, a database. That
  was already so for a receipt reused within one run; it now spans runs. To run a check again, change something it reads.
  Deleting the report a check must write also works, the next time a suite executes; a replayed result does not look at it.
- Every input digest comes from the observation the suite is authorized for, so no digest can describe other bytes than
  the ones the suite judges, and the workspace is not read again.
- The rule lives in the engine's completion suite, so it is the same under Claude Code, Pi and agy.
- A TaskGraph keeps the manifest it froze, so a declaration reaches the next population. An engine from before this
  decision refuses the new keys; a run stays on its pinned engine (ADR-0115).
