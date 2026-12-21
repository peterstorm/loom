# PR #417 remediation — Fix Round 1

- Branch: `feat/412-disposition-v2` (worktree `loom-412-disposition`)
- Scope: the PR diff against `origin/main` (32 files, review kind `all`)
- Review Run Directory: `.claude/reviews/review-and-fix-runs/pr417-review-1` (result digest `5eda404c…54ab`)
- Policy publication: `.claude/reviews/review-and-fix-runs/pr417-policy-1`, run `pr417-policy-1`,
  dispositionDigest `72789342ff060cc1fcb6e62763ed666cccab7061c487452ed1bc09d5a4555764`
- Fix Round: first on this branch (triage on merit). The next round names this policy publication in `round.previous`.

## Criticals

0 emitted, 0 surviving, 0 refuted. `defectFamily: {"kind":"not-required"}`.

## Advisory dispositions (DECLARED)

| Finding | Decision | Fix / reason |
| --- | --- | --- |
| silent-failure-hunter-1 | accepted | The declared and registered readers name the first zod issue path in their refusal. |
| pr-test-analyzer-1 | accepted | Test: a recorded round reference whose digest differs from its Run is refused by `readRecordedFixRoundConvergence`. |
| pr-test-analyzer-2 | accepted | Test: `prepareStandaloneDisposition` refuses a stored report edited away from its rebuild, with the convergence-report message. |
| pr-test-analyzer-3 | accepted | Tests: a three-round chain extends the recorded rounds; a 64-round report parses and a 65-round one is refused. |
| pr-test-analyzer-4 | accepted | Integration test: a v2 correction of a v1 revision computes a fresh first-round convergence. |
| type-design-analyzer-1 | dismissed | `round.previous` names a disposition, not its source; no pure check can relate it to `rounds.at(-2)`; declared per ADR-0160. |
| type-design-analyzer-2 | dismissed | An operator may order a deferral or dismissal; only deferred-default acceptance requires an instruction. |
| type-design-analyzer-3 | dismissed | `runId` is the only identity a report round shares with its reference; references are authenticated at publish. |
| comment-analyzer-1 | accepted | standalone-review.md: name the v1-previous case for `rounds`. |
| comment-analyzer-2 | accepted | Reword the property-test comment. |
| architecture-tech-lead-1 | accepted | Convergence-local rules refine `fixRoundConvergenceRecordSchema` (`checkRecordedConvergence`); record-local rules refine the v2 schema (`checkFixRoundRecord`); `checkFixRoundCorrection` keeps only the correction comparison. Readers quote a broken rule via `brokenFixRoundRule`. |
| architecture-tech-lead-2 | accepted | The stored round facts become `fixRoundConvergenceReportSchema` in the lineage contract; core keeps only the pure rebuild (`convergenceReportOf`). |
| architecture-tech-lead-3 | accepted | Every round head must resolve in the Git root before attribution; the refusal names the root. |
| code-simplifier-1 | accepted | `readRecordFields` drops its constant parameters. |
| code-simplifier-2 | accepted | Rename the generic parameter shadowing `Record`. |
| code-simplifier-3 | accepted | Removed with the hand-rolled parser (architecture-tech-lead-2). |
| code-simplifier-4 | accepted | Fixture: one `NO_ATTRIBUTION` constant, no dead `??`. |

## Validation

`cd engine && bun run typecheck && bun run lint && bun run verify`
