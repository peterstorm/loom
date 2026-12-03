# ADR-0106: A tests-only reopening under a waived regression owes a passing run of its test files

## Status
Accepted (2026-11-29). Amends ADR-0093: `--needs tests` no longer refuses a Task whose Verification Policy waives regression. Implements loom#270.

## Context
ADR-0093 refused a tests-only reopening (`reopen-task --needs tests`) of a Task whose policy waives regression (tests-only-regression-waived): its tests-only Proof had no `regression-test-pass`, so nothing would prove the tests it adds pass. The only route left was `--needs implementation`, which owes the whole Proof again, I6 included. A Finding that needs only a new test of behaviour that is already correct never goes red and writes no implementation file, so every attempt settles `red-then-green-unproven` with `implementation-write-missing`. The way out was a cosmetic production edit, or an attest or remediate detour.

Regression is waived routinely in a contract Wave (`acceptance-red-window`): the full suite is red by design until the contract's implementers land. Every sibling Task in such a Wave was exposed. In the Fugue agent-identity plan, Wave 2, a one-test fix to T5 (an engine run of 25 passing tests and 0 failures, with the mutation check killing 8 of 8) could not settle, and T5 and the Wave's Distill Task then blocked the gate.

## Options Considered

1. **A tests-only Proof under a waived regression owes `test-files-pass` (chosen).**
   - Pros: the waiver takes away the full suite, never the proof that the tests the attempt added pass. It is judged from ledger facts the engine already records for I6, by the same admission and green rules.
   - Cons: a new obligation, evidence and failure to parse, persist and render.
2. **Keep the refusal and document the detour.**
   - Cons: every contract-Wave sibling keeps paying a cosmetic edit or an attest and remediate cycle for one test.
3. **Require `regression-test-pass` on a tests-only reopening regardless of the waiver.**
   - Cons: in an acceptance red window the full suite is red by design, so the attempt could never pass.

## Decision
**Under a tests-only scope whose policy waives regression, the Proof owes `test-files-pass` in place of `regression-test-pass`. With regression required nothing changes, and a Proof never owes both.**

- `testsOnlyPassProof(policy)` in `engine/src/core/proof-obligations.ts` decides which obligation proves a tests-only attempt's tests pass. `deriveProofObligations`, the dispatch's tests-only appendix and the brief read it. The obligation is `{kind: "test-files-pass", testFiles}`, naming the scope's test files.
- It is satisfied by a run the TaskGraph's test-evidence policy admits (`admitsTestRun`), with an exit code and recorded per-file results, after the attempt epoch's last write to a scope test file. The run must be I6's green over those files: exit 0, and every scope test file collected with at least one testcase that ran, none failed and no collection error. `judgeTestFilesPass` (`engine/src/core/test-files-pass.ts`) judges it in the settlement shell from the epoch's ledger, as `judgeRedThenGreen` judges I6. A run is attributed to a scope test file only through `attributedResults`. The per-run, per-file judgement is one definition, `testFilesRunGap` in `engine/src/core/test-files-run-verdict.ts`, which the baseline arm (ADR-0118) also applies through `runPassesTestFiles`. The evidence names the run and the last test write (null when the epoch wrote none).
- A failure is `test-files-pass-unproven` with one gap: `run-missing` (with `untrustedOnly`), `run-before-last-test-write`, `test-file-not-collected`, `test-file-collection-error`, `test-file-failed`, `test-file-ran-no-tests`, `runner-exit-nonzero` or `ledger-unavailable`. The per-file gaps name the file and the run, and are judged over the last qualifying run after the write. The receipt kind is `proof:test-files-pass-unproven:<gap>`. An unreadable ledger is infrastructure, as for I6.
- `testsOnlyScopes` keeps refusing a Distill Task, an Acceptance Contract writer, a TaskGraph with no frozen Test-File Classification and a `file_list` with no test file. tests-only-regression-waived is gone, and the State File no longer requires regression on a tests-only Task. It still requires the stored obligations to equal what the scope and the policy derive.

**Interactions.**
- *Wave Gate test readiness.* A regression-waived tests-only Task reaches the gate like any other regression-waived Task: the gate's suite judges the Wave.
- *Reconcile.* Unchanged: a tests-only Task is settled only by its attempt, so reconcile never re-judges `test-files-pass`.
- *I6.* Unchanged. A tests-only Proof still owes no red-then-green order.

## Consequences

**Positive:**
- A Finding that one new test closes costs one dispatch on a regression-waived Task too. No production edit is needed or accepted.
- The pass is proven by the engine's own facts, not by the implementer's report, and each failure names what is missing.

**Negative:**
- One more obligation, evidence and failure arm to keep in the wire parser, the brief and the status text.
- The proof is per-file and per-run. A runner that exits non-zero for a reason outside the scope's files, such as a coverage threshold, fails it; run only the scope's test files.
