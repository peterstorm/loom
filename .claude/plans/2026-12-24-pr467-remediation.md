# PR #467 remediation

- Branch: feat/425-fix-rounds-are-reviewed. Scope: the files the last fix changed, kind `fix`.
- Review run: `.claude/reviews/review-and-fix-runs/fr-1-fix-2`. Two reviewers, 2 surviving criticals (one defect), 0 advisories, nothing refuted.
- Policy run: `.claude/reviews/review-and-fix-runs/fr-1-fix-2-disposition`, disposition digest `05666cd39fbf94b1704a462fb1e27d45a5f536148565004e18eaa6775534f781`. A later Fix Round, after `fr-1-disposition-2`.

## Criticals (DECLARED)

- `group.enrolled-suite`: `code-reviewer-1`, `silent-failure-hunter-1`. The suite of ledger records was split off the branch suite, and the check enrolled for Branch Review repairs names its suites one by one, so it stopped running those tests. The wrapper names the new suite, and `engine/tests/utils/branch-review-enrollment.test.ts` holds that every suite over the branch fixture is named.
- Selected check: `project:branch-review-repair`. Historical RED: that test names the missing suite when the wrapper is as reviewed.
- No sibling paths: no other wrapper or manifest entry named the old suite.

## Validation

`helper change-check --base HEAD --fix`, typecheck, lint, the related suites.
