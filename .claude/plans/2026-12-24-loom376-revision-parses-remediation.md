# loom#376 remediation: a Contract Revision refuses a file that does not parse

- Branch: fix/376-a-revision-must-parse. Scope: the files this branch changes against main, kind `all`.
- Review run: `.claude/reviews/review-and-fix-runs/parse-1`. Seven reviewers, 1 surviving critical (3 of 3 verifiers upheld it), 11 advisories.
- Policy run: `.claude/reviews/review-and-fix-runs/parse-1-disposition`, disposition digest `29e6dcc4297c2a1cffd17285db9871606d78a54615c1e67e3c0216c5bd284e27`. First Fix Round.

## Critical (DECLARED)

- `group.unenforced-authority-documented`: `comment-analyzer-1`. `docs/verification.md` said no agent has a route to a Contract Revision. The guard lets the parent session run the helper, and an orchestrator's shell can edit a frozen file. The page now says the decision is the operator's and which parts the engine enforces. Selected check: `project:revision-authority-repair`, which holds the page to what the guard answers.
- Siblings: none. The other pages that name the helper say who decides, not that others are stopped.

## Advisories

Nine accepted: the comment on skipped files gives the real reason; type annotations in JavaScript are a stated limit; `syntaxErrorsOf` itself reports a parser without diagnostics; one lookup of the observed text; the Java hint covers names as well as strings; `isNonEmpty`; a broken JavaScript row. Two dismissed, with reasons in the policy run.

## Validation

Typecheck, lint, the docs tests and the direct suites, the mutants of each changed source file, then the Change Gate with `--base HEAD --fix`.

## Second round

Fix Review `parse-1-fix` found the repaired sentence still wrong, and 3 of 3 verifiers upheld it: `block-direct-edits` admits the orchestrator's own Edit while a bound implementer is running. The page no longer lists which parts are enforced. It says the rule is an instruction that nothing checks. Same check, `project:revision-authority-repair`; the page as reviewed fails its second test.
