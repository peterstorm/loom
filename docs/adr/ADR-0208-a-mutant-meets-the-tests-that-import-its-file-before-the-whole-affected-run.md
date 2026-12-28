# ADR-0208: A mutant meets the tests that import its file before the whole affected run

## Status
Accepted (2026-12-28). Closes loom#559.

- Amends [ADR-0162](ADR-0162-the-change-gate-checks-any-diff-without-a-taskgraph.md): the Change Gate's mutation step
  has a stage more, and may take 40 minutes instead of 30.
- Uses the limits of [ADR-0172](ADR-0172-a-mutants-time-limit-is-measured-from-its-unmutated-tests.md) and the reach rule
  of [ADR-0035](ADR-0035-sibling-coverage-is-direct-imports-closed-under-re-exports.md) as they are.

## Context
The mutation step asks the test files the change touched, each alone. What they let live goes to one run of every
affected test. For a source file that most of the project imports, that run is the whole suite. It outlasts its five
minutes, the step ends `undecided`, and the pull request is blocked. That happened to seven pull requests in this
repository, some of them twice. In most cases a fast test of that very file existed. The change had not touched it, so
nothing asked it, and the way out was to touch it.

## Options Considered
1. **Give the whole affected run more time.** It would take a suite's time for each mutant, up to 16 times.
2. **Let the change name more tests to ask.** The author would have to know which test kills the mutant, and be told by
   a blocked pull request that it was not named.
3. **Ask the tests that import the mutated file, one at a time (chosen).** They are few, usually fast, and the
   likeliest to notice.

## Decision
**After the changed tests and before the whole affected run, each test that imports the mutated file is asked alone
about the mutants still open. A kill settles a mutant. Anything else leaves it to the whole affected run.**

- **Which tests.** Those the affected-tests step's run found by itself, that import the mutated file, straight or through
  re-exports. A test the runner was handed by name is not among them: an exact-files runner would not find it again. So
  each test asked here is one the whole affected run of that file holds, and its kill is one that run would give.
  Nothing passes that was refused before.
- **Only a kill counts.** A mutant that keeps such a test from loading stays open, unlike under a changed test: the
  stage exists to find kills, and the whole affected run can still say what that mutant is.
- **A test must pass alone first.** Each gets one unmutated run of a minute at most. One that fails, hangs or runs
  nothing by itself would seem to kill everything, so it is never asked, and the next one is.
- **The order.** The tests named after the file, then those that import it, then those that reach it through
  re-exports; within each, the fastest first, by the times in the same report. A time only orders. A wrong or missing
  one costs time and changes no answer that is given.
- **A cap.** One file gets 24 tests. A file that most tests import has hundreds, and the budget would be spent on
  trials.
- **Its own time.** The stage has 10 minutes for the change, shared between its files, and starts a run only when that
  holds the run's whole limit. The step's own 30 minutes stand still meanwhile, so the whole affected run has as long
  as before.
- **The receipt.** When the step passes or cannot decide, it names each mutant that one test file killed alone, with that
  file, and each direct test that could not be asked, with why. A failed step still lists its survivors only: the whole
  affected run judged those.

## Consequences
**Positive:**
- A change to a hub module is decided when one ordinary test of that module kills its mutants, whether or not the
  change touched that test.

**Negative:**
- A change whose mutants no direct test kills takes up to 10 minutes longer to reach the same answer.
- A mutant that only a distant test kills still needs the whole affected run, and is still undecided when that run is too
  slow.
- Java tests are not asked: a Java test names a class of its own package without an import.
- The Task mutation check has the same need and is left as it is. It has 480 s in all, no affected-tests report to read
  the tests from, and its undecided result blocks nothing.
