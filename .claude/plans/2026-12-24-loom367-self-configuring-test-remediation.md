# loom#367 remediation: a test file is no configuration change

- Branch: feat/367-declared-tests-are-collected. Scope: the whole branch, first review.
- Review run: `.claude/reviews/review-and-fix-runs/pr-367`. Seven reviewers, 2 surviving criticals (one defect), nothing refuted.
- Policy run: `.claude/reviews/review-and-fix-runs/pr-367-disposition`, every advisory accepted and repaired here.

## Criticals (DECLARED)

- `group.self-configuring-test`: `code-reviewer-1`, `architecture-tech-lead-1`. A test file named like a configuration
  (`lib/config.test.ts`) counted as the change that would have the runner collect it, so its own Task was never refused.
  A test file is now never read as configuration, and a source file only by a runner's name or a configuration suffix.
- Selected check: `project:test-collection-repair`. Historical RED: the reviewer ran `judgeCollection` over such a Task and
  got no refusal; the new cases expect one.
- Sibling: the source beside such a test (`lib/config.ts`) excused it the same way, and is covered by the same cases.

## Advisories repaired

- Files outside the runner's directory stay uncollected when the rest is undetermined.
- An edit answers for a test it makes fatal, not only for one it adds.
- Who must show each test run is the engine's one duty rule, so a contract writer is not refused.
- The probe refuses to write beneath a linked directory; its budget, links and the read-only check are tested.
- The runner's exit is named when it leaves no report; types, names, comments and shared helpers as proposed.

## Validation

`helper change-check --base HEAD --fix`, typecheck, lint, the related suites, the wide run.
