# PR #384 remediation: state guard cuts globs at metacharacters; substitution output alone names nothing

- **Branch:** `fix/state-guard-glued-globs` (worktree `loom-state-guard-glued-globs`), at 30eb159e
- **Scope:** explicit `--files`, 9 files vs origin/main. The derived scope was refused at 1,200,581 UTF-16 units, above
  the 240,000-unit read budget. `engine/tests/fixtures/guard-differential/golden.json` (1.17M units of diff in one
  file, which `--files` cannot split) is **not covered by this review**. Its 574 moves were reviewed by hand during
  implementation, and `guard-differential.test.ts` pins every recorded verdict exactly.
- **Review run:** `.claude/reviews/review-and-fix-runs/run.pr384-review-1` (result digest `6fc480ce…`)
- **Policy publication:** `.claude/reviews/review-and-fix-runs/run.pr384-policy-1` (disposition digest `e860e1de…`)

## Surviving criticals

None (0 surviving, 0 refuted). Defect-family accounting: `not-required`.

## Advisory dispositions (DECLARED)

| Finding | Decision | Fix or reason |
|---|---|---|
| type-design-analyzer-1 | dismissed | Probed: `"$(cat f)"/';'` and `"$(cat f)"/'>'` give the same state verdict as their `"$X"` twins (allow). Every other substitution form probed is stricter than its variable twin. A segment made only of metacharacters cannot match a guarded name, and the quote-collapsed view cannot tell a glued terminator from a quoted one. |
| comment-analyzer-1 | accepted | The `<()` comment in `guard-state-file.test.ts` now states the current rule instead of CI history. |
| comment-analyzer-2 | accepted | The "still blocks" comment in `guard-state-file-static-heredoc.test.ts` names both mechanisms: opaque completion and the judged body. The file header no longer says every other shape keeps the wildcard. |
| architecture-tech-lead-1 | dismissed | The subagent guard calls `segmentGlobMatches` directly (`subagent-authority.ts:510,531,536`) and needs the tag to keep matching like `*`, as does `$(cat f)/state`. "Standing alone" is a whole-token property, so the single token-level caller owns it. |
| architecture-tech-lead-2 | dismissed | `guard-differential.test.ts` compares all 14657 verdicts exactly against the golden, so any widening of the allowed set fails until it is re-recorded and reviewed. |

## Refuted findings

None.

## Validation

- `npx vitest run` on `guard-state-file.test.ts`, `guard-state-file-static-heredoc.test.ts` and `tests/docs/facts.test.ts`
- `npm run lint`, `bun scripts/typecheck.ts`
- The remediation run's own checks
