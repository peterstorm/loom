# PR #483 remediation, second round: what a comment opens, what quotes hide, what feeds a stage

- Branch: fix/shell-comment-quotes. Reviewed commit: d8767179.
- Review runs: `.claude/reviews/review-and-fix-runs/rf-lex-c` (the grammar and the guards) and `rf-lex-d` (test
  evidence, Pi and docs).
- Policy runs: `.claude/reviews/review-and-fix-runs/rf-lex-remediation` and `rf-lex-remediation-2`.

## Criticals (DECLARED)

- `group.here-document-fed-stage`: rf-lex-d `code-reviewer-1`, `silent-failure-hunter-1`, `pr-test-analyzer-1`,
  `architecture-tech-lead-1`. One defect, and a regression: the classifier cut a here-document's operator out of a
  command, so `bun test | tail -5 <<E` read as a stage of the tests' own output. Each command of a line now carries what
  its standard input is, and Pi relaxes no stage a here-document feeds.
- `group.uncertain-comment-opens`: rf-lex-c `code-reviewer-1`. A comment the walk is not certain of kept its `$(` and
  `<<`, and a later scan read the commands below it as here-document data. Such a comment is now kept as written only
  when all it opens closes in it. Otherwise what opens in it is taken out, a substitution's command stays a command, and
  the text is `unclosed` where bash may read no comment at all.
- `group.quoted-substitution-in-arithmetic`: rf-lex-c `type-design-analyzer-1`, `code-reviewer-2`. Single quotes keep no
  substitution from running in any arithmetic, and the walk knew that only of `(…)`. A stretch now says what it holds.
- Selected check for all: `project:shell-reading-repair`. Historical RED: the new rows of
  `tests/core/shell-comment-consumers.test.ts` fail on d8767179, and so does the generated differential.

## Advisories

Accepted and repaired, but these, which are deferred:

- rf-lex-c `silent-failure-hunter-1`, `architecture-tech-lead-2`: the recorder cannot say that the writes of a command
  are unknown. ADR-0179 lists it as a known gap; it needs a new recorded fact.
- rf-lex-c `type-design-analyzer-4`: `ShellText` as a union of parsed and unclosed text.
- rf-lex-c `code-simplifier-3`: the operator walk of `shell-command.ts`.
- rf-lex-d `silent-failure-hunter-2`: a diagnosis of its own for a test command that does not parse.

## Validation

The generator first, shown failing on the reviewed code for the second and third group; then three times 20,000 generated
lines against real bash. Typecheck, lint, core, machine, docs, handlers and Pi suites; the guard golden re-recorded and
its diff read.
