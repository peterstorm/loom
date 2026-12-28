# ADR-0207: Each directory may name its own test runner

## Status
Accepted (2026-12-28). First part of loom#322. Extends the manifest of
[ADR-0025](ADR-0025-the-i6-era-marker-is-the-frozen-test-file-classification.md), the Task mutation check
([ADR-0071](ADR-0071-the-task-mutation-check-names-surviving-mutants-before-the-stop.md)) and the collection question
([ADR-0175](ADR-0175-a-declared-test-file-must-be-one-the-runner-collects.md)).

## Context
A Verification Manifest named one `affectedRunner` and one list of test-file suffixes. A Java project whose `scripts/`
directory is tested with Bun could therefore prove nothing about its scripts. Their tests ended with no frozen suffix, so
they counted as implementation files: `add-task` refused the Task, `run-tests` refused the file, and a tests-only
reopening found no test file. The mutation check did start, and handed a TypeScript file to Maven, which wrote no report.
Adding the suffix to the list would only have moved the failure: Maven would have been given the test.

## Options Considered
1. **Detect the second toolchain at population.** Which command writes a usable report is the operator's knowledge.
2. **Globs, each with a runner.** Two globs can match one file, and a source file matches none, so neither the owner nor
   the runner of a mutated file is certain.
3. **A directory with its own suffixes and runner.** Directories that do not overlap give every file one owner. Chosen.

## Decision
**A manifest may declare `toolchains`. Each owns one directory, and the `affectedRunner` owns every other file.**

- **Declaration.** `{ directory, testFileSuffixes, affectedRunner }`, schema 2. Refused: two directories of which one holds
  the other, a runner whose `cwd` does not hold its directory, a report path any other runner or Wave check writes, and
  `toolchains` without an `affectedRunner`.
- **One owner per file**, source files included (`core/toolchains.ts`). Beneath a toolchain's directory only its own
  suffixes name a test. A test file no toolchain's suffixes name stays refused, as before.
- **Frozen once.** The classification carries each directory's suffixes and the manifest each directory's runner; both are
  in the digest, and a frozen form in which the two name different directories is refused. A manifest that declares none
  freezes to the same bytes and digest as before, and means the same.
- **A mixed Task needs every runner's report.** `run-tests` gives each named file to its owner, runs the runners one after
  another under one lock and one Run Scope, and prints one receipt. Its exit is the first that is not zero, and its report
  joins theirs. No judge changes: a green still is one run in which every test file ran and passed. A runner that exits 0
  without a readable report leaves the whole receipt without one. A result for a test file another toolchain owns is left
  out, since it is no evidence from the runner that must give it, and stderr names the runner and the files.
- **Reports of two formats** are joined under the JUnit rule, in which a file that failed to load is one failing testcase.
- **Mutation, the collection question, the baseline arm and owner verification** each use the runner that owns the file
  they ask about. A mutant is run with the Task's tests of the same toolchain only.

## Consequences
- **Not covered yet**, four things. None of them passes over another toolchain's files in silence:
  1. The affected stop check runs the `affectedRunner` over the files it owns. When the attempt changed another
     toolchain's file, a passing run is recorded as an Open Stop Check that names the file
     ([ADR-0171](ADR-0171-what-a-stop-lets-through-unanswered-stays-visible.md)), never as a pass. Settlement still asks
     for that file's own run.
  2. The Change Gate runs the `affectedRunner` alone, and leaves its test steps undecided over the others' files. What a
     step did answer stays in its reason. The tests it asks alone about a mutant
     ([ADR-0208](ADR-0208-a-mutant-meets-the-tests-that-import-its-file-before-the-whole-affected-run.md)) are the
     `affectedRunner`'s only.
  3. The `acceptanceRunner` stays one for the project, so an Acceptance Contract's tests must be files it runs.
  4. `helper suggest-affected-runner` suggests the `affectedRunner` only; the operator writes the `toolchains`.
- Two toolchains that share one directory cannot be told apart. Give one of them a directory of its own.
- A mixed run takes as long as its runners together.
- A graph that is already populated keeps its frozen manifest; the key takes effect at the next population.
