# PR #483 remediation: no comment the walk is unsure of hides a command

- Branch: fix/shell-comment-quotes. Scope: the whole branch but the machine-recorded guard golden, whose diff alone is
  over a reviewer's reading budget. Its 155 moved rows were read by the implementer and are pinned by the golden test.
- Review run: `.claude/reviews/review-and-fix-runs/rf-lex-a`. Seven reviewers, 4 surviving criticals, nothing refuted.
- Policy run: `.claude/reviews/review-and-fix-runs/rf-lex-a-disposition`.

## Criticals (DECLARED)

- `group.unsure-comment-hides`: `code-reviewer-1`. A `#` in a regex group after `|` read as a comment and hid the rest
  of the line. A comment is now erased only where everything open around it is plain command text; elsewhere only its
  quote characters are blanked.
- `group.brace-command-unjudged`: `code-reviewer-2`. The state guard's front gate read `${ cmd; }` as an empty
  parameter expansion. It now judges every substitution body first.
- `group.bash-version`: `pr-test-analyzer-1`. Tests needed bash 5.3. They probe for the feature.
- `group.cut-piece-reread`: `type-design-analyzer-1`. A cut piece went through the entry reading again. Read text is now
  its own type and the splitter takes nothing else.
- Selected check for all: `project:shell-reading-repair`. Historical RED: the new rows fail on the reviewed code.

## Advisories

All 31 accepted and repaired, but `silent-failure-hunter-2`: the recorder still cannot say that a line did not parse.
ADR-0179 states the limit; a real fix needs a new recorded fact.

## Validation

`helper change-check --base HEAD --fix`, typecheck, lint, core, machine, docs, handlers and Pi suites, three runs of
20,000 generated lines against real bash, the wide run.
