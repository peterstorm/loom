# ADR-0172: A mutant's time limit is measured from its unmutated tests

## Status
Accepted (2026-12-24). Budget part of loom#279.

- Amends [ADR-0036](ADR-0036-deterministic-mutation-plan-over-changed-owner-lines.md),
  [ADR-0071](ADR-0071-the-task-mutation-check-names-surviving-mutants-before-the-stop.md) and
  [ADR-0092](ADR-0092-owner-verification-runs-at-the-stop-of-a-task-that-writes-the-family.md): the constant 60 s
  limit is gone.
- Leaves the plan, its caps, its operators and both 480 s deadlines as they are.

## Context
Every run of the Task mutation check, the Task owner check and Owner Verification at the Wave Gate was limited to
60 s, or to the runner's own timeout when that is shorter. That one constant was wrong in both directions:

- **Too short.** A build tool that forks (Maven, Gradle) needs more than 60 s for some matrix tests. Its unmutated
  run was stopped, and the check could not decide, although the project had allowed the runner up to 240 s.
- **Too long.** A run launches only while the time left before the deadline holds its whole limit. A suite of 8 s was
  refused with 48 s left, because one run "may take" 60 s.
- **Unsound near the edge.** A mutant that is stopped counts as killed. Tests that take 55 s unmutated could be
  stopped at 60 s for being slow, and the mutant would be reported as killed.

The run that measures the right limit already happens: the tests run once unmutated before any mutant.

## Options Considered
1. **Raise the constants.** A patch: the next slower suite fails the same way, and fast suites fit fewer mutants.
2. **Read recorded times from the suite's JUnit report.**
   - Cons: a report may be missing, old, or from another machine, and holds test times without the build tool's start.
3. **Measure the unmutated run of the same command, in the same worktree (chosen).**
   - Pros: always there, current, and includes everything a mutant's run will pay for.
   - Cons: the first run may be slower than later ones, which only makes the limit more generous.

## Decision
**The unmutated run may take as long as the project lets its runner. Each mutant may then take three times what that
run took, at least 30 s, and never more than the runner may.**

- **One rule.** `mutantLimitMs` in `core/owner-verification/mutation-plan.ts`, asked by all three checks and by the
  Change Gate. The Change Gate's quick tests each get a limit from their own trial run. Its longest run is its own five
  minutes, whatever the runner's `timeoutMs` says: it answers for no Task and has a budget of 30 minutes.
- **Generous on purpose.** A false kill hides an untested line, so the factor and the 30 s floor leave room for a busy
  machine. Mutation tools commonly allow about one and a half times.
- **The deadline cuts only the unmutated run.** It starts with at least 30 s left (or the runner's whole limit, when
  shorter) and gets the time that remains. Stopped, it decides nothing, so nothing false follows, and the reason says
  the deadline stopped it, not the runner's timeout. A mutant's run is never cut to fit: it launches only while its
  whole limit does. `unmutatedLimit`, beside `mutantLimitMs`, decides this for both Task checks.
- **A quick test's limit is not for the first run.** The Change Gate times the quick tests in one worktree, where all but
  the first find the code already built, and then runs the mutants in new ones. The first run in each therefore gets the
  runner's own limit: a slow first build is not a killed mutant.
- **The reported bound** (`boundMs`, NFR-004) counts every run at the runner's own limit: the longest it could take,
  known without measuring.

## Consequences
**Positive:**
- A matrix test slower than 60 s is verified, and a fast one fits many more mutants before the deadline.
- A mutant whose loop never ends costs 30 s of a fast suite, where the Change Gate used to wait 5 minutes.

**Negative:**
- A gate run over a slow matrix test takes longer than before, because it now runs. At 240 s a run and 24 mutants the
  bound is 100 minutes for one Invariant.
- A suite slower than a third of its runner's timeout keeps less than the threefold margin. Raising the runner's
  `timeoutMs` restores it.
- The limit depends on the machine. Which mutants are selected does not.
