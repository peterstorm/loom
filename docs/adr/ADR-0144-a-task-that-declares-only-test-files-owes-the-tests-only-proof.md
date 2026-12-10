# ADR-0144: A Task that declares only test files owes the tests-only Proof

## Status
Accepted (2026-12-10). Builds on ADR-0093 and ADR-0106.

## Context
I6 (ADR-0026) proves test-first work in one attempt: a failing run, then a write to one of the Task's implementation files, then a passing run. The duty rule asked two things, the era (a frozen Test-File Classification, not an Acceptance Contract writer) and the policy (new tests required). It never asked whether the Task owned an implementation file.

A Task whose `file_list` holds only test files therefore owed an order it could never show. In a real run, `add-task --file <A>Test.java --file <B>Test.java` added such a Task with new tests required. Its attempt failed `red-then-green-unproven:implementation-write-missing`, and the only way out was attestation after a spent attempt, or a cosmetic production edit. A decompose-populated Task with the same files was exposed the same way. The tests-only reopening (ADR-0093, ADR-0106) already had the right Proof for this work, but only a reopening could reach it.

## Options Considered

1. **Derive the tests-only Proof from the Task's file classification (chosen).**
   - Pros: one rule, asked by every derivation (population, `add-task`, re-scope, revalidation, the State File) and by the duty rule, so they agree. No operator flag to remember.
   - Cons: a second `test-files-changed` shape on the wire, and a State File that must accept Proofs frozen before the rule.
2. **An `add-task --needs tests` flag.**
   - Cons: decompose-populated Tasks keep the gap, and the operator must know to pass it. A Task with no implementation file has no other way to be proven.
3. **Exempt such Tasks from I6 and keep the rest of the default Proof.**
   - Cons: `new-tests` and one `declared-artifact-changed` per file stay owed (a Task that strengthens one of two test files fails, loom#366), and a waived regression would owe no passing run at all.
4. **Keep attestation as the escape.**
   - Cons: every such Task spends an attempt before it can be attested (loom#251).

## Decision
**A Task every declared file of which is a test file under its era's frozen Test-File Classification is a Test-File Task. Its Proof owes completion, the tests-only passing-tests proof and a changed test file, and no I6 order, `new-tests` or per-file change.**

- `testFileTaskFiles(scope, task)` in `engine/src/core/proof-obligations.ts` is the rule. It answers null for a TaskGraph that predates the classification, for an Acceptance Contract writer (its acceptance tests must stay red), for a Task with an implementation file (a Declared Deletion of one included), and for a Task that keeps no test file.
- `taskArtifactScope(task, testFileTask)` turns the answer into the derivation's input arm `testFileTask`. A live tests-only reopening keeps precedence, and a Distill Task or an attesting Task keeps its own expectation. Population, `add-task`, re-scope, revalidation, the escalation re-derive and the State File check pass `testFileTaskFiles`. Settlement and reconcile judge a frozen Proof, so they pass `testFileTaskOfProof(obligations)` and never re-classify.
- The obligations are `task-completed`, then `regression-test-pass` (or, under a regression waiver, `test-files-pass` over the test files, as `testsOnlyPassProof` decides for ADR-0106), then `test-files-changed` over the test files with no `reopening`. Settlement judges `test-files-changed` against the cumulative delta from the Task's first baseline, as `changed` does.
- There is no `implementation-files-unchanged`: the Task declares no implementation file, and a write outside `file_list` already fails the attempt as `task-byte-scope-violation`. The Proof parser refuses `implementation-files-unchanged` unless it stands beside a `test-files-changed` that names its reopening, so the two tests-only shapes cannot mix.
- The duty rule (`redThenGreenOwing`) asks the era half, then this file half (exemption `test-file-task`), then the new-test half. The population scope rules and the Red-Then-Green Status read it, so a Test-File Task is never counted as owing I6.
- The brief states the Proof to the implementer and names the test files in its engine-run command.
- **Proofs frozen before this rule.** The State File accepts a Test-File Task's stored Proof when it matches either this derivation or the one it had before (I6 included). A frozen Proof stays authoritative. An earlier Task leaves the old Proof only when a re-scope, revalidation or escalation re-derives it.
- Reconcile reads no ledger, so it leaves a Task whose Proof owes `test-files-pass` to its attempt, as it does a tests-only reopening.

## Consequences

**Positive:**
- A Task that adds or strengthens tests settles on its first attempt. It needs no production edit and no attestation.
- `add-task`, decompose and reopening all prove test-only work the same way, by one rule.

**Negative:**
- A Test-File Task with a waived regression now owes a passing run of its test files. Before, it owed nothing.
- An in-flight Task populated before this rule keeps its old Proof until it is re-derived.
- A Task that only edits one test file still owes the change of at least one, so a Task that changes nothing still fails `test-files-not-changed`.
