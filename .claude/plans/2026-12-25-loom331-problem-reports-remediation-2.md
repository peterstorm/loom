# loom#331 (C5) remediation, second round: a continued line is no part of the bare form

- Branch: feat/331-task-reports. Reviewed commit: a01c47bb.
- Review run: `.claude/reviews/review-and-fix-runs/rf-331-reports-fix` (Fix Review). Two reviewers, two surviving
  criticals, both the same defect; nothing refuted.

## Criticals (DECLARED)

- `group.continued-line-joins`: `code-reviewer-1`, `silent-failure-hunter-1`. The grammar of the bare form took a
  backslash and a newline as an escaped character, but bash removes them and joins what stands around them, so `$`,
  a continued line and `(…)` in double quotes ran a second command. A continued line is now outside the grammar, quoted
  or not.
- Selected check: `project:problem-report-repair`. Historical RED: three refusal rows, and the new property that runs
  every accepted line through real bash, fail on a01c47bb.
- Siblings: `helper run-tests` shares the grammar and its rows. The shell lexer joins continued lines on its own branch,
  fix/shell-comment-quotes.

## Validation

`helper change-check --base HEAD --fix`, typecheck, lint, the related suites.
