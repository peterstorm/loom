# ADR-0152: A file under a test root is a Test Support File, not an implementation file

## Status
Accepted (2026-12-14). Closes loom#379.

- Amends [ADR-0025](ADR-0025-the-i6-era-marker-is-the-frozen-test-file-classification.md): the frozen Test-File
  Classification gains optional test support roots, and a Task's `file_list` splits three ways, not two.
- Widens [ADR-0111](ADR-0111-junit-file-level-entries-and-test-support-files.md)'s Test Support File from a Java file
  under src/test/java to every file under a frozen test support root. ADR-0111's reach rule for the affected stop
  check still applies to Java files only.

## Context
The frozen classification (FR-013, FR-014) knows only test-file suffixes. Anything that is not a test by name is an
implementation file, including the fixtures, builders, harnesses and resources a test tree holds. In alert-bridge run
2026-12-09, the Wave 6 Distill Task's brief listed two fixtures under src/test/java (BrandStates and LevelRounds)
among the files to distill. The same brief said never to edit a test file, so the agent skipped
them.

The same misreading reaches every reader of the split:

- a refactor scope (ADR-0151) puts a fixture among its implementation files, so changing only the fixture satisfies
  `implementation-changed`;
- a tests-only scope (ADR-0093) puts a fixture off limits, so a Finding closed by a stronger fixture fails
  `implementation-files-changed`;
- the I6 judge and the green-baseline judge count a write to a fixture as the first implementation write.

## Options Considered
1. **Call a file under a test root a test file (the issue's proposal).**
   - Pros: no new class, and no change to the stored reopen-scope lists.
   - Cons: every green rule requires each test file to run at least one testcase (`isGreenRun`, `test-files-pass`, the
     green baseline). A fixture declares none, so a Task that holds one could never show a green. Each rule would need
     an exemption for files with no testcases, and that exemption would also pass a test file whose name is mistyped.
2. **A third class, the Test Support File (chosen).** A file under a frozen test support root that no frozen suffix
   calls a test.
   - Pros: no run must execute it, and writing it is test work, never an implementation write. The green rules are
     unchanged.
   - Cons: every reader of the split must place the third class. The stored reopen-scope partition leaves support
     files out.
3. **Derive roots at read time from the paths alone.**
   - Cons: an already-frozen graph would change meaning on upgrade. Its stored reopen scopes and settled Proofs were
     proven against the two-way split, so they would stop loading.

## Decision
**A Test Support File is a `file_list` entry that no frozen suffix calls a test file and that sits under a frozen
test support root. It is neither a test file nor an implementation file.**

**Frozen form.** `FrozenTestFiles` gains an optional `supportRoots`, a non-empty list of `TestSupportRoot`
(`engine/src/core/test-file-classification.ts`):

- `{kind: "java-test-source"}` matches a Java file under a Java test source root (src/test/java, at any module
  depth), read by the one Java source-root rule (`javaFileIdentityOf`). Population freezes it whenever a frozen suffix
  ends in `.java`.
- `{kind: "path-prefix", prefix}` matches any path under the repository-relative directory `prefix`, a
  `SupportRootPrefix` that only `supportRootPrefixOf` mints, so a root is canonical by construction. It is frozen
  from the operator's schema-2 manifest key `testSupportRoots`, an array of such directories (for example
  `["test/fixtures"]`).

`supportRoots` enters the manifest digest only when present. A manifest frozen before this record carries none, and
it keeps its bytes, its digest and its two-way classification. No stored graph changes meaning.

The classification's `source` label names where its suffixes come from, not its roots: an operator file that
declares `testSupportRoots` but no `testFileSuffixes` freezes the engine-default suffixes, labelled
`engine-default`, with its declared roots. The frozen parse admits:

- `java-test-source` only beside a `.java` suffix;
- roots only under a manifest frozen from an operator file;
- no roots at all in a manifest with no operator file (the population default), which declares nothing.

**One reader.** `testFileClassOf(path, testFiles)` answers `test`, `test-support` or `implementation`, with the
suffix rule first. `classifyTaskFiles` gains `testSupportFiles`, and it is the only constructor of a
`TestFileClassification`: the lists it makes partition one `file_list` (loom#392). A type-only mark refuses a literal and
a plain object spread. It does not refuse every copy: an `Object.assign`, a spread of a generic and a structured clone
still typecheck. Every reader that holds the frozen classification asks one of the two:

- **Distill scope:** the Distill Task's scope is its Wave's implementation files only (the alert-bridge symptom).
- **Reopen scopes:** the tests-only, comments-only and refactor scopes list test and implementation files only.
  `partitionsFileList` reads a `ScopedFileList` (the `file_list`, its Declared Deletions and its Test Support Files,
  built by `scopedFileListOf` from the frozen era), so no caller can transpose the lists. A settled comments-only
  scope's test files exclude the support files. A dispatch names a scoped Task's Test Support Files, as the files it may
  change that the scope does not list. `deriveTaskImplementationDispatch` takes the graph and reads them from its frozen
  era with the same `testSupportFilesOf`, instead of inferring them from what the stored lists leave out (loom#392).
- **I6, the green baseline and the in-flight guard:** a write to a Test Support File is not an implementation write.
- **The brief and status:** the I6 section and the Red-Then-Green Status list the Test Support Files.
- **What an implementer may change:** the dispatch and the I6 section both tell the implementer to change the listed
  files, so both read `changeableSupportFilesOf`: the Test Support Files less the Task's Declared Deletions, which have
  nothing left to change. The status lists every one, deleted ones included.

**Unchanged on purpose.**

- **Pinning tests at decomposition:** a changed fixture can still break the tests that reference it, so those tests
  stay owed.
- **`run-tests`:** it still refuses a support file as a target, because it declares no test.
- **The review Change Class:** `reviewedFileClass` is a review-time reading of paths, not the frozen split.
- **ADR-0111's affected-stop reach:** it still reads Java support files under src/test/java and keeps its own rule.

## Consequences
- A Java project's fixtures stop being distilled, refactor targets or I6 implementation writes from the first graph
  populated after this record.
- A non-Java project opts in with `testSupportRoots`. So does a Java project whose fixtures are not Java sources (test
  resources): the derived root reads Java files only.
- A graph populated before this record keeps the two-way split until it is repopulated.
- A Task whose `file_list` holds only Test Support Files has no test file and no implementation file. Under I6 it
  fails `no-test-files`, as a Task with no test file did before.
- A Task whose `file_list` holds test files and Test Support Files but no implementation file is a Test-File Task
  (ADR-0144): it owes the tests-only Proof, never I6.
- The Task mutation check mutates no Test Support File and hands none to the runner as a test.
- The Skeleton production files (`productionFiles`) still include Test Support Files: they read the classifier's
  `nonTestFiles` view, because a fixture another Task compiles against may hold export bindings.
