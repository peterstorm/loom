# loom#331 (C5) remediation: a Problem Report is recorded or refused

- Branch: feat/331-task-reports. Scope: the whole branch, first review, in two partitions (the frozen diff is over one
  reviewer's reading budget).
- Review runs: `.claude/reviews/review-and-fix-runs/rf-331-reports-a` (core and machine) and `rf-331-reports-b` (shells,
  Pi, docs). Thirteen reviewers, 2 surviving criticals, nothing refuted.
- Policy runs: `rf-331-reports-a-disposition` and `rf-331-reports-b-disposition`.

## Criticals (DECLARED)

- `group.composed-report-lost`: `silent-failure-hunter-1` of run a. A composed `helper report-problem` printed its
  receipt and nothing recorded it. The subagent guard now refuses every form but the bare one, on both harnesses, and
  says how to write it. The helper's output says when the report counts.
- `group.hidden-second-command`: `code-reviewer-1` of run b. The bare-invocation test read the shell lexer's cut, which
  knows neither comments nor ANSI-C quoting, so it exempted a command that hid a second one. It is now a grammar of its
  own that accounts for every character, for `run-tests` too.
- Selected check for both: `project:problem-report-repair`. Historical RED: the refusal cases and the hidden-command
  cases fail on the reviewed code.
- Sibling: the lexer defect itself reaches every guard on it and exists on main. It has its own branch,
  fix/shell-comment-quotes.

## Advisories

All 38 accepted and repaired here.

## Validation

`helper change-check --base HEAD --fix`, typecheck, lint, the core, machine, docs, Pi and handler suites, the wide run,
mutants of the changed core files.
