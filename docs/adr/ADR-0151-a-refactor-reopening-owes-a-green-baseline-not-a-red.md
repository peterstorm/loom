# ADR-0151: A refactor reopening owes a green baseline, not a red

## Status
Accepted (2026-12-13). Closes loom#380. Amends [ADR-0093](ADR-0093-a-reopen-names-what-the-finding-needs.md) and
[ADR-0149](ADR-0149-a-comments-only-reopening-owes-comment-only-implementation-changes.md): `reopen-task --needs`
gains a fourth scope, `refactor`, and `rescope-reopening` re-scopes a pending full reopening to it. Amends
[ADR-0124](ADR-0124-the-red-then-green-order-is-held-at-the-write-that-would-break-it.md): the in-flight guard and
notice hold the order a Task owes, a refactor's green baseline as well as I6.

Amended by [ADR-0159](ADR-0159-a-reopen-scope-ended-by-escalation-can-be-restored.md) (2026-12-21): `rescope-reopening --needs refactor` also restores a refactor scope that ended by escalation, once the escalation is remediated, and the State File backs a refactor scope by any re-scope of its reopening that recorded `refactor`.

## Context
Some Wave Gate advisories ask for a behaviour-preserving change to an implementation file: a type narrowing, a
refactor into one exhaustive switch, a comment fix beside a renamed local. None of the three reopen scopes fits:

- `--needs implementation` owes the I6 red-then-green order. No honest run is red before a change that preserves
  behaviour, so the attempt fails `red-then-green-unproven` (`implementation-write-missing` when it refuses to fake a
  red), or it is pushed into a cosmetic test that asserts the new shape.
- `--needs tests` refuses any implementation-file change (`implementation-files-changed`).
- `--needs comments` (ADR-0149) refuses any change beyond comments (`implementation-changes-beyond-comments`).

In alert-bridge run 2026-12-09 `implementation-write-missing` was minted 8 times. T22 had to be attested and its
comment moved into the distill Task, and T25 stuck on attempt 2. The run used an unmerged engine build with a
`refactor` scope; that build was never pushed, so this record specifies the scope again.

## Options Considered
1. **A `refactor` scope whose Proof owes a green before the first implementation write (chosen).**
   - Pros: the order I6 inverts is what tells a refactor from a fix. A change that turns a red suite green changed
     behaviour; a change made over a green suite that leaves it green preserved what the tests see. The judge reads
     the epoch I6 reads, by I6's green rule and I6's byte binding, so the two cannot disagree about a run.
   - Cons: one more scope, obligation pair, failure family and audit value to parse and keep consistent.
2. **Waive I6 on the reopened Task (attest-like).**
   - Cons: nothing would tell a behaviour fix from a refactor; a red suite turned green would pass.
3. **Run the Distill Task's `behaviour-preserved` Proof on the reopened Task.**
   - Cons: it passes an unchanged scope, so it cannot prove the Finding was acted on, and its restore-on-failure
     belongs to the engine's own distill pass, not to an operator's reopening.

## Decision
- **`reopen-task --needs refactor`.** The pure `reopenImplementedTasks` scopes each named Task with a
  `RefactorScope`, `{needs: "refactor", implementationFiles, testFiles, reopening}`: its `file_list` split by the
  frozen Test-File Classification (deleted test files dropped, as a tests-only scope drops them), both lists
  non-empty, and the position of the audit that backs it. The audit records `needs: "refactor"`. No `--runs-root`:
  a refactor scope is measured from the bytes its first attempt registers with (`reopen_baseline`), as a tests-only
  scope is.
- **Refusals** (`refactorTargetScope`, shared by both commands), in order: a Distill Task
  (`refactor-distill-task`), an Acceptance Contract writer (`refactor-contract-task`), an unclassified TaskGraph
  (`refactor-unclassified`), a `file_list` with no implementation file (`refactor-no-implementation-files`) and one
  with no test file (`refactor-no-test-files`): the green baseline must run the Task's own tests.
- **Proof.** `task-completed`; the tests-only passing-tests proof (`regression-test-pass`, or under a regression
  waiver `test-files-pass` over the scope's test files, ADR-0106); `implementation-changed`, at least one scope
  implementation file whose bytes differ from the reopen baseline (failure `implementation-not-changed`); and
  `green-before-implementation-write` over the scope's test files (failure `green-baseline-unproven`). No
  `new-tests`, no `red-then-green`. Test files may change; the next Wave Gate judges what they assert.
- **The green-baseline judge** (`core/green-baseline.ts`) reads the attempt epoch through I6's
  `readImplementationEpoch` and I6's `isGreenRun`. It is shown by the first qualifying green over the scope's test
  files that ran each implementation file at its attempt-baseline or proof-baseline bytes (ADR-0127), followed by
  the epoch's first write to a scope implementation file. Its gaps, in precedence order:
  `implementation-write-missing` (the epoch wrote no implementation file), then `green-missing` (the first write
  came before every bound green; `untrustedOnly` when a run that could not count, a green over other bytes, or a
  Pi-structured test result was seen). Proof evaluation mints `ledger-unavailable` when no judgment reached it.
  Each gap mints its own receipt kind, `proof:green-baseline-unproven:<gap>`.
- **In flight (ADR-0124).** The order is held while the attempt runs, as I6's is. The shared feedback shell reads
  the order the Task's Proof owes, `red-then-green-owed` or `green-baseline-owed` (`OwedOrder`), and both harnesses
  run it unchanged: Claude Code's `guard-red-then-green` and `record-evidence`, Pi's child `tool_call` and
  `tool_result`. `decideRefactorWrite` (`core/green-baseline-feedback.ts`) refuses exactly the call whose FileWrite
  facts would be the epoch's first write to a scope implementation file while no bound green is recorded, naming
  the run to make and `proof:green-baseline-unproven:green-missing`; `greenBaselineNoticeAfter` names the write that
  broke the order where the refusal could not run (a write the guard could not judge). Both read
  `readGreenBaseline`, the fold the verdict reads, so neither can disagree with settlement, and both fail open:
  settlement stays the authority. The refusal says a red suite before the change means the Finding is no refactor.
- **`helper orchestration rescope-reopening --needs refactor`.** It re-scopes the pending full reopening of a Task
  already reopened for re-implementation, under the ADR-0149 preconditions and quiescence, with no `--runs-root`.
  `reopening_rescope_history` records `needs: "refactor"`. The State File proves a refactor scope by the audit it
  names (`needs: "refactor"`) or by a rescope of that audit for that Task that recorded `needs: "refactor"`.
- **Lifecycle.** As a tests-only scope: a retry or an infrastructure block keeps it and its `reopen_baseline`,
  `implemented` drops both and keeps the settled Proof as the record, and `escalation-required` drops them and
  derives the default Proof. `attest` refuses it. Reconcile settles it only by its attempt
  (`refactor-reopening`). `rescope-task` re-classifies it before its first attempt registers and refuses it after
  (`refactor-attempted`), or when the new list leaves no test or implementation file (`refactor-unclassifiable`).
- **Dispatch.** The appendix "Refactor reopening (BINDING, ADR-0151)" lists both file lists, states the order (run
  the trusted test command first, green, before any implementation write; change; leave the tests passing), names
  each failure, and says a prior failure kind such as `red-then-green-unproven` is not this attempt's to satisfy.

## Consequences
**Positive:**
- A behaviour-preserving advisory costs one dispatch and no cosmetic test, and a behaviour change cannot pass as a
  refactor: it either breaks the suite after the write, or needed a red suite before it.
- An implementer that writes before its green is stopped at that write, at the cost of one test run, instead of
  losing the attempt at settlement.
- T25 recovers with one command and keeps its history: `rescope-reopening --wave <N> --task T25 --needs refactor
  --reason "<the advisory>"`.
- Retro facts count refactor reopenings apart (`refactorReopenings`), a rescope counting as one.

**Negative:**
- A refactor of a Task with no test file of its own cannot be scoped; it needs `--needs implementation`, or a
  `rescope-task` that adds a test file after a full reopening.
- A green baseline over attempt-baseline bytes on a retry is a green over the previous attempt's code, as I6's red
  is (ADR-0127). A retry inherits what its predecessor left; each attempt's own write is still bracketed by greens.
