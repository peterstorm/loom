# ADR-0111: JUnit file-level entries are read by one rule, and Test Support Files run through the tests that reach them

## Status
Accepted (2026-12-01). Amends ADR-0037 (the collection-error rule) and ADR-0028 (what the affected stop check
runs). Fixes loom#280 and loom#264.

## Context
Two Java/Maven runs (alert-bridge) showed that the engine misread JUnit testcase entries that are not tests.

**loom#280.** In Wave 7 the completion suite's merged Surefire report held 1,955 testcases, no failures and one
error, `<testcase name="" classname="dk.secondbrand.alertbridge.infra.oracle.HibertableProcessMonitorReaderIT">`
with a Testcontainers ContainerLaunchException. Surefire writes an entry with an empty name when a class fails
outside any one test: a container start, a `@BeforeAll`, a Spring context that does not load. The engine:

- refused the whole report because one testcase "lacked a name", although it carried a classname;
- so every acceptance contract read "no report ran an acceptance testcase", a diagnostic that blamed CT-1, CT-3
  and CT-6 instead of one class's container;
- published the result as a semantic rejection. That is terminal at the workspace, so `resume` could not run the
  suite again, and the operator had to abandon the run and pay for a full 30-minute rerun, which passed.

**loom#264.** The affected stop check blocked two Tasks three times each with "failed to collect" for fixture
classes (NocStub, AcceptanceHarness and AcceptanceTimings under src/test/java/.../testfixtures/) that hold
no test. The engine handed every changed file beneath the runner's cwd to the runner, the fixtures included.
Surefire ran each as a test class with zero tests, and its report entry for such a class is named after the class
itself. The one collection-error rule (`isCollectionErrorTestcase`, ADR-0037) read "name equals classname" as a
file that failed to load. ADR-0037 already listed that heuristic as a known weakness.

## Options Considered

1. **Keep the report refusal and special-case Surefire in each reader.**
   - Cons: the acceptance gate, the affected and acceptance stop checks, owner verification and the Task mutation
     check each read JUnit testcases. Five readers would drift, and a refused report still poisons every contract.
2. **One file-level rule in the report module, a Class-Level Error that is infrastructure at the Wave Gate, and
   affected-check selection by the Test-File Classification (chosen).**
3. **Treat every Class-Level Error as a semantic failure of its class.**
   - Cons: a container that did not start says nothing about the Wave's code. A semantic rejection is terminal at
     the workspace, so the run would still be abandoned for an environment fault.
4. **Drop every changed file that is not a test file from the affected run.**
   - Cons: a runner like `vitest related` resolves tests from a changed production file, and dropping those files
     would run nothing. A fixture change would also go unchecked, although the tests that use it can break.

## Decision

### One file-level rule (`core/structured-test-report.ts`)
- A testcase whose `name` is missing or blank projects with the name `""`. It is attributed by its `file`
  attribute, else its `classname`. Only a testcase that names neither is refused.
- `isFileLevelTestcase`: the name is `""` or equals the classname. Such an entry speaks for its whole file,
  never for one test.
- `isCollectionErrorTestcase`: a file-level entry that **failed** (has a `<failure>` or `<error>` child). A
  file-level entry with no failure is a **Zero-Test Entry** (`isZeroTestEntry`): Surefire's record of a class
  with no test. It is neither a test nor a collection error.
- `isClassLevelError`: a failed entry with the name `""`. Every Class-Level Error is a collection error.
- `ReportTestcase` carries the failure's `message` beside its `type`. `describeClassLevelError` names the class
  and the exception (its type, then the first line of its message, bounded to 300 characters):
  `<class> failed outside any one test (a class-level error): <type>: <message>`.

### Every reader
- The acceptance gate (`observeTestcase`) ignores a Zero-Test Entry and observes a Class-Level Error as the
  collection error of its class. One in a class that is not an acceptance file is counted among the other
  failures, never a missing acceptance testcase. The persisted facts accept the name `""` only on a collection error.
- The affected stop check (`judgeAffectedRun`) reads a report of only Zero-Test Entries as zero tests. A
  Class-Level Error blocks as its own outcome, `class-level-error`, carrying the exception, and renders as
  `- <class> — failed outside any one test (a class-level error): <exception>`.
- The Task mutation check reads a mutant run whose failures are only collection or Class-Level Errors as
  `invalid`, and names a red baseline's failures through the same renderer.
- Owner verification (`engine/src/core/owner-verification/outcome.ts`) does not count a Zero-Test Entry as an
  executed testcase. A matrix test whose attributed entries are only Class-Level Errors ran no test: it is
  `matrix-test-not-collected` (infrastructure), and the detail names each class and exception. Beside tests that
  did run, a Class-Level Error stays the collection error it is, labelled with its class and exception.

### A Class-Level Error is infrastructure at the Wave Gate
- `classLevelErrorsOf` reads one check's report. The suite shell reads each produced report back once,
  digest-checked, and feeds both the acceptance observation and the Class-Level Errors.
- `withClassLevelErrors` turns any rejection but an `authority` one into an `infrastructure` rejection when a
  report holds a Class-Level Error (`class-level-error`, one failure per check, every error named). The failures
  already decided stay listed beside it.
- An `infrastructure` rejection is never published (`publicationSlotOf`), so the result slot stays free and the
  next `resume` runs the suite again at the same workspace. The diagnostic reads
  `Wave completion suite infrastructure failure: class-level-error`, then one line per error:
  `<checkId>: <class> failed outside any one test (a class-level error): <exception>`.
- A real failure beside a Class-Level Error is also re-run. This is the same precedence infrastructure already
  has over semantic failures (#132): the run is not trusted as a whole.

### Test Support Files run through the tests that reach them (`core/test-support-reach.ts`)
- A **Test Support File** is a changed Java file under a test source root (src/test/java, under any module prefix)
  that the frozen Test-File Classification does not call a test file. Only a classification with a `.java`
  suffix speaks for Java (`javaTestClassification`, reading the classification only through
  `frozenRedThenGreenEra`, the one reader of INV-6). Under any other classification nothing changes.
- The shell reads each distinct test source root a changed support file sits under, once, through the new
  `readJavaTestTree` port: every regular `.java` file in name order, never following a link, at most 5000 files
  and 1 MiB per file. A missing root holds no file. Past a bound, the root is unreadable.
- `resolveTestSupportReach` walks backwards from each support file over Java's reach rule (`javaReachedDue`, the
  one rule owner verification reads), following other support files, so a changed fixture reaches the test of
  the harness that uses it. A tree file that does not parse counts as reaching: one test too many is the safe
  side. Each support file is `reached` (the tests, sorted), `unreached`, or `unresolved` (its root could not be
  read).
- The planner (`planStopChecks`, INV-1) takes that reach as a fourth input. A `reached` support file is replaced
  by its tests, an `unreached` one is not run, and an `unresolved` one, or one the shell resolved nothing for,
  goes to the runner as itself, as before. Each runner file appears once. When nothing remains, the check is off
  with the new reason `only-unreached-test-support`, and the stop notes each file.
- The live stop, the Pi report-only stop and `helper stop-check-plan` all compute the reach through the one
  shell function, `observeTestSupportReach`, so they plan the same runner files. The view prints a
  `test support files:` section saying what runs for each.

## Consequences
- A container or context that fails to start no longer forces an abandoned run: the Wave Gate blocks as
  infrastructure, names the class and its exception, and `resume` runs the suite again once the environment is
  fixed. A Class-Level Error caused by code also blocks every resume until the code is fixed, which then changes
  the workspace anyway.
- A changed Java fixture no longer blocks a stop as "failed to collect". The tests that use it run instead, so a
  fixture that breaks them still blocks.
- Reading a test source root costs one directory walk per stop with a changed fixture. The bounds keep a huge tree
  from eating the hook budget; past them the fixture runs as itself.
- Only Java gets Test Support Files. A TypeScript runner that resolves related tests (`vitest related`) already
  maps a changed helper to its tests, and a runner that runs exactly its files reports a helper with no test as a
  Zero-Test Entry at most, which no longer blocks.
- The collection-error heuristic ADR-0037 accepted is narrowed: a file-level entry is a collection error only when
  it reports a failure.
