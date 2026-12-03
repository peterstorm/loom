# ADR-0112: New tests are observed from the run first

## Status
Accepted (2026-12-01). Amended by [ADR-0118](ADR-0118-a-modified-test-file-is-decided-by-comparing-its-run-with-its-baseline-run.md)
(2026-12-02): a test file that existed at the Task's baseline is decided by comparing its trusted run with a run of its
baseline bytes, and falls back to source text only where no run compared it.

## Context
A Task whose Verification Policy requires new tests owes the `new-tests` Proof Obligation. Settlement decided
it from source text alone. `countNewTests` in `engine/src/utils/git.ts` counted added Java lines carrying `@Test`,
`@Property` or `@ParameterizedTest`, TypeScript `it(`/`test(` calls, Python `def test_` and Rust `#[test]`. A
missing declaration form failed the attempt as `proof:new-tests-not-observed`, and that failure consumes a
semantic attempt.

The alert-bridge phase 1 run (Java, Wave 7) hit this (loom#281). T57's retry added jqwik `@Example` cases as its
new tests. The detector did not count them, the retry failed, and recovery needed a remediation. The next attempt
then added `@Property` methods only to satisfy the detector. The same class covers JUnit `@RepeatedTest`,
`@TestFactory` and `@TestTemplate`, every project meta-annotation such as a `@FastTest` meta-annotated with `@Test`,
and outside the JVM `#[tokio::test]` and `test.prop`. The stub guard beside it has the same weakness: its Java
assertion list missed JUnit's assertTrue, AssertJ's assertThatThrownBy and a jqwik property that returns its check as a
`boolean`.

The issue's root fix is to decide "new test observed" from the run: compare the testcases of the trusted green
run with the baseline's. What the engine records limits how far that reaches:

- A `TestRun` ledger fact carries a `TestReportSummary`: counts and per-file results (`TestFileResult`: file
  identity, executed, failed, skipped, collection error). It records no testcase identities. The report bytes
  are not kept, and the report path is overwritten by the next run.
- Nothing runs the baseline. The Task's baseline is bytes (`start_sha`, `artifact_baseline`). No engine or agent
  run of the baseline test files exists, so no baseline testcase list or count exists either.
- A red run cannot stand in for the baseline. Test-first work writes the new tests before the red run, so the red
  and green runs list the same testcases.

So a full baseline-versus-green comparison is not reachable without a new mechanism. Such a mechanism would have to
run the baseline bytes of every modified test file, inside the SubagentStop budget and under the State File lock.
For a JVM project that means a full build.

## Options Considered

1. **Broaden the annotation list only.**
   - Pros: Small and local.
   - Cons: It is still a list. The next unknown form, such as a custom meta-annotation or a new engine, costs an
     attempt again. It does nothing for other languages.
2. **Record testcase identities in every TestRun fact and compare names with the baseline's source text.**
   - Pros: It would reach modified files.
   - Cons: Every ledger line would grow by every testcase name of the run, thousands for a full suite. Matching a
     report name to source is itself heuristic: Gradle writes display names such as `repetition 1 of 3`, Vitest
     writes titles, and parameterized and dynamic tests have generated names. Name matching would turn a
     generated name into a false new test.
3. **Treat a trusted run before the first write to a modified file as its baseline count.**
   - Cons: A run is only sometimes present. A subset run (`-Dtest=Foo#one`) before the edit and a full-class run
     after it would show tests as new when none were written. That is a false pass.
4. **Use the run where it is sound, and broaden the source-text rule to every declaration form where it is not
   (chosen).**

## Decision
**A file the Task created has no testcase at its baseline, so every testcase a trusted run executed from it is a
new test. That run decides first. A test file that existed at the baseline falls back to source text, which now
covers every JUnit Platform and jqwik test-defining annotation, the repository's own meta-annotations of them, and
the other languages' declaration forms.**

- **One decision, in the core.** `decideNewTestEvidence` in `engine/src/core/new-test-observation.ts` decides the
  obligation from the Task's diff, its created files and the attempt epoch's ledger, and returns a `Result`. The
  source-text rule it reads (diff scanning, the stub guard, the JVM annotation grammar) is the sibling core module
  `engine/src/core/new-test-source-text.ts`. `engine/src/utils/git.ts` keeps only Git I/O. `collectNewTestEvidence`
  (task-local-completion.ts) is the shell: it collects the diff arms and hands them over with the annotation-source
  reader as a supplier.
- **Run observation.** `runObservedNewTestFiles` is pure. It takes the attempt epoch's ledger events, the created
  files, the repository root and the TaskGraph's test-evidence policy. For each created file it takes the run
  test-files-pass finds passing for that one file (`passingTestFilesRun`, the run `judgeTestFilesPass` passes on,
  ADR-0106). That is the first admitted run after the epoch's last write to the file that collects it, runs at
  least one of its testcases, fails none and exits 0. The file's testcases that ran are counted from that run's
  attributed results, as a `RanTestcaseCount`: a smart constructor admits only a whole number of at least one, so a
  run-observed file with nothing ran cannot be built. Report identities reach a created file only through
  `attributeReportedFile`, so Surefire's simple jqwik class name, a qualified Jupiter class, a Vitest path and a Bun
  `file` attribute all work. No declaration is read, so the rule holds for every runner whose report identity
  attributes; a pytest dotted classname, for one, does not, and such a file falls back to source text.
- **Created files.** `createdDiffFiles` names the diff entries whose old side is `/dev/null`, as the branded
  `CreatedFile` it alone mints; `runObservedNewTestFiles` accepts only that type, so a file read from anywhere else
  cannot be credited as created. `collectNewTestEvidence` reads them from the arm that compares with the Task's
  baseline: the since-`start_sha` arm, or the index-against-HEAD arm when the Task has no start SHA. It also reads
  every untracked file's arm. Created files are measured against the Task's baseline, not the attempt's, matching
  the cumulative diff the rule already reads.
- **Settlement.** `observeAttemptEvidence` (exact-implementation-settlement.ts) passes the transport's ledger
  through `ExactNewTestCollectionArgs.runs` on both harnesses, or `null` when the ledger is unreadable. An
  unreadable ledger is not an infrastructure failure here, unlike I6: new-test observation then falls back to
  source text, as stored-evidence reconciliation always does, since it reads no ledger.
- **Source text.** `countNewTests(diff, jvmTestAnnotations)` counts an added Java test line that applies any
  annotation in the set, by simple or qualified name, after strings and comments are projected away.
  `JVM_TEST_ANNOTATIONS` holds JUnit Jupiter's `@Test`, `@ParameterizedTest`, `@RepeatedTest`, `@TestFactory` and
  `@TestTemplate`; JUnit 4's `@Theory`; jqwik's `@Property` and `@Example`; JUnit Pioneer's `@CartesianTest` and
  `@RetryingTest`; Jazzer's `@FuzzTest`; ArchUnit's `@ArchTest`; and the Platform's `@Testable`. Rust counts any
  attribute path ending in `test` plus `#[rstest]`, `#[test_case]`, `#[quickcheck]` and `#[wasm_bindgen_test]`.
  TypeScript counts the `.for`, `.sequential`, `.only`, `.fails` and `.prop` modifiers too.
- **Meta-annotations.** `testDefiningJvmAnnotations` is pure. It reads Java sources and closes the set over every
  annotation type they declare that is meta-annotated, at any depth, with a member of the set.
  `jvmAnnotationSourcesAt` (git.ts) is the adapter for the core's `JvmAnnotationSourcesRead` port: a
  `git grep --untracked` for `@interface` in `*.java` under the shared execution policy, reading regular files of
  at most 1 MiB. It returns every file it leaves unread with the reason (not a regular file, over the read budget).
  `decideNewTestEvidence` calls that supplier, at most once, only when its first pass over the built-in set leaves
  new tests unobserved and an added Java test line applies another annotation, so an ordinary settlement does no
  extra I/O. A failure to list them is the error `annotation-sources-unreadable`, which the shell maps to the
  observation error `list-test-annotations`; it settles as infrastructure, never as `new-tests-not-observed`.
- **Stub guard.** Either way, the diff must still add an assertion. Java now counts any `assert…(`, `verify…(`,
  `then(` or `fail(` call, a Java `assert` statement, and a jqwik `@Property` or `@Example` method declared to
  return `boolean`. TypeScript counts `expect(`, `expectTypeOf(`, `.should` and `assert(`. Rust counts every
  `assert…!` macro.
- **Evidence text.** A run observation reads `N new testcases ran and passed in a trusted run (<file>: n; …)`,
  followed by any source-text count and the assertion count. A source-text-only observation keeps its existing
  wording, except that the Java detail reads `java: N test-defining annotations` and the Rust detail reads
  `rust: N test attributes`. When no new test is observed after the second pass and declarations were left unread,
  the verdict names each one: `annotation declarations left unread, so a test annotation they declare is not
  counted: <path> (<reason>), …`.

## Consequences
- A Task that creates its test file, the common case and T57's, is decided by what ran, whatever declared the tests
  and in any language whose runner writes a structured report that attributes the file. The T57 retry would have
  settled.
- A new test added to an existing test file is still a source-text judgement. Every JUnit Platform and jqwik
  annotation and every repository meta-annotation now counts. These still do not count:
  - an annotation a library outside the repository meta-annotates, unless it is in `JVM_TEST_ANNOTATIONS`;
  - Kotlin, Groovy and Scala source, which the source-text rule does not read, though created files in those
    languages are run-observed;
  - a test whose only assertion is a helper the diff does not add.

  Closing these needs testcase identities in the ledger and a run of the baseline bytes. That is the residual gap,
  and Options 2 and 3 above say why neither is taken here.
- A created file that only a non-admitted run executed, such as an agent's own command in an engine-run graph or
  a run before the file's last write, falls back to source text. It never fails because of the run.
- Reading the repository's annotation declarations is lazy: it happens only on a settlement that would otherwise
  fail.
