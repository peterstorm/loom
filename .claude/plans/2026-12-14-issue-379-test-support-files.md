# Issue #379: Test Support Files in the Test-File Classification

- **Branch:** `fix/379-test-fixture-classification`. Worktree: `~/dev/claude-plugins/loom-379-fixture-classification`.
- **Base:** `origin/main` at `c040ee10`.

## Problem

The frozen Test-File Classification (ADR-0025) knows only test-file suffixes. Anything that is not a test by name is an implementation file. A fixture under a test root (`src/test/java/.../testfixtures/BrandStates.java`) is therefore an implementation file:

- distill scopes it, even though the brief says never to edit a test file (the alert-bridge Wave 6 symptom);
- refactor, tests-only and comments-only scopes put it among their implementation files;
- the I6 and green-baseline judges count a write to it as the first implementation write.

## Decision (user, 2026-12-14)

The issue proposes calling fixtures test files. That is rejected: every green rule (`isGreenRun`, `test-files-pass`, the refactor green baseline) requires each test file to run at least one testcase, and a fixture declares none.

Instead there is a **third class, Test Support Files** (the ADR-0111 term). A Test Support File is a file under a test support root that is not a test by suffix. It is:

- never an implementation file: never distilled, never a refactor or I6 implementation write, and not off limits under a tests-only scope;
- never a test file a run must execute.

Roots come from two places:

- **Derived:** population freezes `{kind:"java-test-source"}` when a frozen suffix ends in `.java`. It matches a Java file under src/test/java at any module depth, by the one Java source-root rule (`javaFileIdentityOf`), as the user chose.
- **Declared:** an operator declares `testSupportRoots` (repository-relative directory prefixes) in the schema-2 source manifest. These freeze as `{kind:"path-prefix", prefix}`.

## Frozen form (digest-compatible)

- `FrozenTestFiles` gains an optional `supportRoots: NonEmpty<TestSupportRoot>`. It is absent when nothing applies, and only then is the digest form unchanged.
- Every manifest frozen before this change has no `supportRoots`. Those manifests keep their bytes, their digest and their classification, so no stored graph changes meaning.
- A frozen manifest's `java-test-source` root is admitted only when a suffix ends in `.java`.
- A frozen manifest's `path-prefix` root is admitted only under an operator-file source.
- An engine-default source carries no roots.

## Consumers

- `classifyTaskFiles` gains `testSupportFiles`. A test file by suffix is tested first, then a support root, else the file is an implementation file.
- `testFileClassOf(path, testFiles)` is the one per-path reader.
- `planDistillTasks`'s scope takes only implementation files. This is the issue's symptom.
- `reopen-scope.ts`:
  - `partitionsFileList` takes the support files a scope leaves out;
  - the three classify functions already read `classifyTaskFiles`.
- `state-file-wire.ts`:
  - `liveReopenScope`, `settledReopenScope` and `reopenScopeLinkError` compute the support files from `scope.era`;
  - a settled comments-only scope's test files exclude support files.
- The brief I6 section and the status (red-then-green-status) show the support files.
- **Unchanged on purpose:**
  - **pinning:** a changed fixture can still break the tests that reference it, so those pinning tests stay owed;
  - **run-tests target refusal:** support files are not runnable tests;
  - **`reviewedFileClass`:** review Change Class;
  - **`test-support-reach`:** ADR-0111's affected-stop reach rule, which keeps its own Java reading.

## Docs

- A new ADR amending ADR-0025 and linking ADR-0111.
- `docs/verification.md`: the manifest key.
- `docs/engine-internals.md` and `docs/operations.md` where the classification is described.
- `CONTEXT.md`, if the term "Test Support File" is defined there.

## Validation

- `cd engine && bun scripts/typecheck.ts`
- `cd engine && npm run lint`
- Focused suites: test-file-classification, verification-manifest, distill-task, reopen scopes, state-file, I6, green baseline.
- `cd engine && npm run test:unit`
- Property tests:
  - the classification is an exact, disjoint partition of `file_list`;
  - a manifest with no roots classifies exactly as the suffix rule;
  - a pre-change frozen manifest's digest is unchanged.
