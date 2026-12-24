# loom#331 (C5) remediation: a retry shows the red files again

- Branch: feat/331-distill-red-baseline. Scope: the whole branch, first review.
- Review run: `.claude/reviews/review-and-fix-runs/rf-331-c5`. Seven reviewers, 1 surviving critical, nothing refuted.
- Policy run: `.claude/reviews/review-and-fix-runs/rf-331-c5-disposition`, disposition digest
  `c1aefd3cc190bbc1ab0514172e56f4cae7618d43c3257cb8115850ef05648287`.

## Critical (DECLARED)

- `group.retry-hides-red`: `silent-failure-hunter-1`. A retry after a red baseline owed any baseline run, so one that left
  out the failing file settled as implemented. It now owes a run that decides each file the attempt before showed red,
  as long as a Task of the Wave still declares it.
- Selected check: `project:distill-baseline-repair`. Historical RED: the reviewed judge received only a flag; the new
  settlement case, a retry that runs only another file, settled as implemented there.
- Sibling: a baseline run that fails and reports no file was dropped silently; it now refuses the baseline too.

## Second round

- Review run: `.claude/reviews/review-and-fix-runs/rf-331-c5-fix`, over the repair. One surviving critical, no advisory.
- `group.empty-list-counts`: `code-reviewer-1`. A report that lists no file counted as one that reported its files, so a
  failed run whose filter matched nothing cleared a crashed baseline and met the rerun a retry owes. The epoch reading
  now treats it as a run that reported nothing, for all three judges over it.
- Selected check: `project:distill-baseline-repair`. Historical RED: the new cases over such a run fail without the fix.

## Advisories

Accepted and repaired here, but one. Deferred: `silent-failure-hunter-3`. An environment block records no baseline
verdict, so the attempt after it owes no rerun. ADR-0177 states the limit.

## Validation

`helper change-check --base HEAD --fix`, typecheck, lint, the related suites, the wide run, mutants of the changed core files.
