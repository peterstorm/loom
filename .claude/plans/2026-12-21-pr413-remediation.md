# PR #413 remediation (loom#409)

- **Branch:** `fix/409-rooted-wildcard-piece`. The review scope is the PR diff: `docs/feature-guard-map.md` and `engine/tests/core/subagent-authority-code.property.test.ts`.
- **Review run:** `.claude/reviews/review-and-fix-runs/run.pr413-review`
  - result digest `b10e940537f7b4d55d0458dbbd2b7dcec7fbf100d4fdb82b8c8dce27c38134a6`
  - 0 critical, 3 advisory
- **Policy publication:** `.claude/reviews/review-and-fix-runs/run.pr413-policy`
  - disposition digest `3449aafdff1f86bf4dced94170a653c70dcb7f7a39b0a4c4c3b6cbc7c628b8a2`
- **Criticals:** none survived and none were refuted. Defect-family accounting is `not-required`.

## Advisory dispositions (DECLARED)

| Finding | Decision | Reason |
|---|---|---|
| pr-test-analyzer-1 | accepted | The rooted-pattern boundary table ran only through the embedded-after-`=` form. The guard draws the same boundary for a bare and a quoted `rm -rf` argument, so the table now runs through all three forms. |
| type-design-analyzer-1 | dismissed | See below. |
| architecture-tech-lead-1 | dismissed | Same reason. |

Both dismissed findings propose the guard's own matcher as the property's oracle. That would test the guard against itself, which property-testing.md rules out ("do not restate the implementation"). The guard also exposes no such predicate, so exporting one just for a test would widen its interface. The boundary is covered instead by:
- verdict examples for the allow side, now in three forms;
- an enumeration of every piece the generator can draw up to length 5 (60,598 pieces), all allowed.

## Accepted fix

`ROOTED_FORMS` × `ROOTED_PATTERNS`: 5 patterns × 3 forms = 15 verdict examples.

## Support paths
- `.claude/plans/2026-12-21-pr413-remediation.md`

## Validation
- The test file: 18 tests pass.
- Typecheck and lint are clean.
- The `tests/docs` doc-fact tests pass.
