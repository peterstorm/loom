# ADR-0165: Every pull request passes the Change Gate

## Status
Accepted (2026-12-22). Third slice of loom#420. Amends ADR-0162 and ADR-0163.

## Context
A remediation needs a Change Gate receipt (ADR-0163), but an ordinary pull request does not. The first two slices also
showed that `mutation` seldom answered on a real change: each mutant ran every changed test file in one run. In
loom#423 that run took over two minutes, because the change touched the CLI suites, so 30 minutes held about a dozen
runs and the step was undecided. A required check that cannot answer only teaches people to except it.

## Options Considered
1. **Require a receipt made on the author's machine.** Cheap, but a receipt is a file its author could forge.
2. **Judge only what the verify jobs do not.** They run every test already. But the gate judges no mutant unless its own
   affected tests passed, and telling it that another job will run them is an answer nobody checked.
3. **Run the whole gate in CI.** Chosen. The engine runs it itself, over the merge of the pull request with its base.

## Decision
CI runs `helper change-check --base origin/<base branch> --title <title>` on every pull request, on Linux, and the job fails unless the
gate passes.

- **A title whose first word is `fix`, `fixes` or `fixed` declares a fix**, in any case, so a changed test must fail
  without it. The job hands the title to the engine, which decides. It is a workflow of its own and runs again when the
  pull request is edited, because a new title or base asks another question.
- **An exception is a trailer of the newest commit:** `Change-Gate-Exception: <step>: <reason>`. It covers what an
  exception covers for a remediation: an undecided step, or a failed `mutation` or `fix-proof`. It was given
  for the bytes it was committed with, so a later commit ends it, and so do uncommitted edits, a commit merged in beside
  it and a merge that holds edits of its own. A merge that Git makes alone leaves it standing. An ended one is given
  again with an empty commit. The gate prints each exception it counted, each it could not read, and why one does not
  count.
- **A needless exception is ignored here.** A remediation refuses one, since it registers the statement. A commit cannot
  be corrected after a run without rewriting it, and a step that passed is no reason to fail the job.
- **The receipt keeps the steps' own answer.** An excepted run exits 0 and its receipt still says failed or undecided, so
  the record of what each step catches stays true.
- **Quick tests meet a mutant first.** The gate tries each changed test file alone, for at most a sixth of the
  budget: briefly in the first half of that time, then for up to a minute if it was not reached or was still running
  (amended 2026-12-25: a few slow tests used up the time of the fast ones). The `acceptanceRunner` runs them when it has
  the `affectedRunner`'s `cwd` (amended 2026-12-25: here `vitest related` needs 13 seconds to start a test that runs
  for two, so no trial finished within its first ten seconds). The gate asks those that pass within a minute, as many as fit in the time one
  whole affected run may take, starting with the one that killed the last mutant. A mutant they all let live meets the whole affected run, whose word is
  final. This replaces the single run over every changed test in ADR-0163.
- **At most 16 mutants per change**, where a Task has 8.
- **A mutation step that stops early names every mutant it had judged**, killed or not, and how many it had selected. An
  exception for it can then say what is left unproven.

## Consequences
- Code written outside a Task meets the same checks as a Task's, and the engine runs them, not the author.
- A pull request waits for one more job. A change that most tests depend on takes the longest: its affected tests run in
  one job, where the verify jobs split them in four.
- A mutant that the quick tests let live in such a module may still outlast its 5 minutes, and then needs a quick test
  that kills it or an exception.
- The gate that judges a pull request is the one in that pull request. A change to the gate is judged by itself.
- GitHub requires a check only when branch protection says so. This job reports; the repository's settings make it binding.
