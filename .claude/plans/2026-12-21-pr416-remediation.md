# PR #416 remediation (I6 restore baseline, ADR-0158 and ADR-0159)

- **Branch:** `fix/i6-restore-baseline`. The review scope is commit `fd6fd1c8`: the I6 repair's proof-baseline restore plan (ADR-0158) and the restorable reopen scope ended by escalation (ADR-0159).
- **Review run:** `.claude/reviews/review-and-fix-runs/pr416-review-a`
  - result digest `abe672f88de42cb8e9f7991266bf1b06ce12f10893a37e0131c78aa5dc0c7e5e`
  - 0 critical, 21 advisory
- **Policy publication:** `.claude/reviews/review-and-fix-runs/pr416-policy-a`
  - disposition digest `e10229849c5c41cb531e2f270a9509ba01795998aeca0691b3e251040759b095`
- **Criticals:** none survived and none were refuted. Defect-family accounting is `not-required`.

## Advisory dispositions (DECLARED)

Every advisory is accepted. Duplicates share one fix: code-reviewer-2 = architecture-tech-lead-1; type-design-analyzer-2 = architecture-tech-lead-2, and code-simplifier-3 folds into it; comment-analyzer-1 = code-simplifier-1.

| Finding | Decision | What changed |
|---|---|---|
| code-reviewer-1 | accepted | `repeatedRescope` (`core/reopening-rescope.ts`) takes the latest re-scope of the reopening for the Task (`findLast`), which is the one that set the scope in force. It then compares needs and reason, so an earlier re-scope whose scope ended no longer answers as `already-rescoped`. Test: "answers a repeat only of the re-scope that set the scope in force" (`refactor-reopening.test.ts`). |
| code-reviewer-2 | accepted | The restore source is read only when the brief renders the repair. `restoreSourceFor(task, dispatch, read)` (`core/implementation-brief.ts`) gets the shell read as a thunk and forces it only for a retry that inherits I6 failures. Every other brief carries `RESTORE_SOURCE_NOT_NEEDED`, which the plan treats as an unread commit. ADR-0158 (seam and consequences) and `docs/operations.md` now say so. Test: a matrix case counts the reads. |
| architecture-tech-lead-1 | accepted | Same fix as code-reviewer-2. |
| silent-failure-hunter-1 | accepted | `endedScopeHint` returns an `unaccounted` hint, and `endedScopeNote` renders a "reopen instead" note for it, so status and `remediate` print one. The hint is now a field of every escalated Task in the implementation window (`StandingEscalation.endedScope`, `core/implementation-window.ts`). Status renders that field and no longer looks the Task up, so a Task it cannot find can no longer drop the note. Tests: the status reason (`wave-gate.test.ts`) and `remediate`'s output (`refactor-reopening.test.ts`). |
| pr-test-analyzer-1 | accepted | New `engine/tests/core/reopen-scope-standing.test.ts`. Its cases cover not-reopened for a swept Distill Task, full, in force, ended by escalation against unaccounted by grant and escalation count, and an escalation before the last `implemented` receipt that does not count. The hint cases cover restorable, tests-only and unaccounted. Properties: escalations before the reopening's lineage never change the standing (prefix invariance), and a printed re-scope command parses back to the same request. The pairing parser test is also in this file. |
| pr-test-analyzer-2 | accepted | Matrix tests for `readRestoreSource`: a fresh `git init` with no commit and no `start_sha` gives `unread`; a declared path the commit lacks is recorded `{kind: "missing"}`, so the plan keeps that file as `absent-at-source`. |
| type-design-analyzer-1 | accepted | `SettledTransition = Pick<ImplementationAttemptSettlementReceipt, "transition">`. The module's literal comparisons are now checked against the receipt union. |
| type-design-analyzer-2 | accepted | One pairing rule, `unpairedScopeGrant(graph, task, ending)` (`core/reopen-scope-standing.ts`), replaces both `escalationsSinceImplemented` and `regrantsWithinEscalations`. It splits receipts into lineages at each `implemented` receipt and places reopenings on lineages in order. It pairs each grant that must have ended with an escalation of that reopening's own lineage. `reopenScopeStanding` asks with `every-grant`, with the latest reopening pinned to the open lineage. The State File parser (`state-file-wire.ts`) asks with `re-grants`. A re-grant paid for by an earlier reopening's escalation no longer parses (parser test in `refactor-reopening.test.ts`). ADR-0159's Decision and its known-weakness consequence now describe this rule and the one ambiguity left (see below). |
| architecture-tech-lead-2 | accepted | Same fix as type-design-analyzer-2. |
| code-simplifier-3 | accepted | Folded into type-design-analyzer-2. Escalations are counted in one place, the private `lineageEscalations`. |
| type-design-analyzer-3 | accepted | `RestorePlan` is branded (`unique symbol`), and `restorePlan` is its only producer (`@ts-expect-error` test for a hand-built plan). A commit read without an entry for a declared file now gives its own `KeptReason`, `source-unrecorded`, with its own brief wording, instead of reusing `source-unread`. |
| comment-analyzer-1 | accepted | `standingEscalation` moved above the implementation-window status doc block, which sits directly on `unstartedWaveStatus` again. |
| code-simplifier-1 | accepted | Same fix as comment-analyzer-1. |
| comment-analyzer-2 | accepted | ADR-0158's Context now says the old repair asked the start commit for each file (`git cat-file -e`), restored what it held, and deleted every file it did not hold. |
| comment-analyzer-3 | accepted | The runbook now says: "usually with the needs the reopening recorded; another is accepted if the Finding now needs it". |
| architecture-tech-lead-3 | accepted | The core decides a structured `EndedScopeHint` (`restorable`, `tests-only`, `unaccounted`). One renderer, `endedScopeNote`, lives beside the `rescope-reopening` parser in `core/reopening-rescope.ts`. It prints the command through `reopeningRescopeCommand` / `reopeningRescopeArgs`, which a property test round-trips through `parseReopeningRescopeArgs`. Status, `remediate` and the tests all use the same renderer. |
| architecture-tech-lead-4 | accepted | The repair's presentation moved from `core/implementation-brief.ts` into `core/i6-restore-scope.ts`, next to `restorePlan`: `RestoreSteps`, `baselineRestoreCommand`, step text, kept and shared paragraphs. `restoreInstructions` is the module's one entry point for the brief. The brief makes that single call, and tests import from the new home. |
| code-simplifier-2 | accepted | `latestReopeningOf` returns `{ index, audit } | null`, and the redundant `audit === undefined` guard is gone. |
| code-simplifier-4 | accepted | `baselineEntries` and `baselineOf` in `tests/fixtures/restore-source.ts` are the one path-to-snapshot mapping, used by the fixture and the test file. |
| code-simplifier-5 | accepted | The property asserts `expect(JSON.stringify(atStart?.[path])).not.toBe(JSON.stringify(proof))`. |
| code-simplifier-6 | accepted | `deleteClause(deleted): string | null`, with `restoreStepsText` branching on `steps.fromCommit`. |

## Accepted design: the pairing rule

A receipt names no reopening, so a grant is tied to an escalation by the order of lineages:
- Lineage 0 runs to the first `implemented` receipt, and lineage k is everything after the k-th.
- Each reopening owns a later lineage than the reopening before it.
- A reopening goes on the first lineage after the previous reopening's whose escalations cover its owed grants.

One ambiguity remains. The first reopening may own lineage 0, because a Task implemented before settlement receipts were kept holds no `implemented` receipt before it. So an escalation recorded before the first reopening can pay for one of that reopening's re-grants. Every later reopening is bound to its own lineage. ADR-0159's Consequences states this. The engine writes neither shape.

## Support paths
- `engine/src/core/implementation-window.ts`: carries `StandingEscalation.endedScope` (silent-failure-hunter-1).
- `engine/tests/core/reopen-scope-standing.test.ts`: new (pr-test-analyzer-1).
- `.claude/plans/2026-12-21-pr416-remediation.md`

## Validation
- `bun scripts/typecheck.ts` (engine): exit 0.
- `bun ../scripts/lint-project.ts` (engine `npm run lint`): 2451 files, no violations.
- Touched suites: 18 files, 874 tests pass. They include the new standing suite (14), the refactor-reopening suite (86), the wave-gate suite (112), the I6 settlement matrix, the restore-scope suite, the brief suites and `tests/docs`.
- `tests/docs` facts: the `docs/feature-guard-map.md` engine row and §7 inventory were updated to 739 src files / ~202.0k lines, 1154 test TS files / ~316.0k lines, 996 executed (971 under `engine/tests/`, core 409).
- Root `npm run verify` (typecheck, lint, unit suite): exit 0, 996 test files, 26212 tests passed, 2 skipped. This ran before the final distill pass. That pass changed only comments and how one note string is built (the output is identical), and typecheck, lint and the 18 touched suites were rerun green after it.
