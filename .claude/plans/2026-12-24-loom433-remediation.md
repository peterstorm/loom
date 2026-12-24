# loom#433 remediation

- Branch: feat/433-broken-reviewer-answer. Scope: the files this branch changes against main, kind `all`.
- Review run: `.claude/reviews/review-and-fix-runs/broken-answer-1`. Seven reviewers, 2 surviving criticals, 33 advisories.
- Policy run: `.claude/reviews/review-and-fix-runs/broken-answer-policy-1`, disposition digest `9c851381de510ca309828244df8d0ce5e57e10fb2598b352a920c64f9366e841`. First Fix Round.

## Criticals (DECLARED)

- `group.broken-answer-quoted`: `comment-analyzer-1`, `architecture-tech-lead-1`. A broken answer whose claims were only counted was not quoted, so its retry never heard what it said. The reading and the quote were alternatives; now an answer without a findings list carries its text in `RejectedAttemptFindings`, and the note always quotes it. Selected check: `project:broken-answer-quoted-repair`. Historical RED: "quotes the answer when its claim lacks a quote".
- No sibling paths: both refusal paths (standalone and Wave) go through `refusalDiagnostic`.

## Unanswered finding of the run

The engine listed one critical of the comment-analyzer's refused first attempt that its retry left out: prose around one JSON object was not quoted. It holds, and the same repair covers it ("quotes the answer when it is prose around one JSON object").

## Advisories

- `code-reviewer-1`: **accepted**. A comma and a quote end a string only when a key follows; three such claims are tested.
- `code-reviewer-2`: **accepted**. The limit after a restart is stated in ADR-0110 and docs/engine-internals.md. Following the carried slot into the earlier run is not built.
- `code-reviewer-3`: **accepted**. An attempt with unreadable entries names its transcript, and the commands say to read it.
- `silent-failure-hunter-1`: **accepted**. An entry with either a claim or a severity key is counted, and the answer is quoted. Tested with four damaged keys.
- `silent-failure-hunter-2`: **accepted**. An answer in words is open as a whole (kind unread) on done.
- `silent-failure-hunter-3`: **accepted**. An answer without a findings list is always quoted beside whatever was read from it.
- `silent-failure-hunter-4`: **accepted**. Claims are compared whole, and a critical is answered on its line only by a critical; both have tests.
- `silent-failure-hunter-5`: **accepted**. Claims are compared whole, and a critical is answered on its line only by a critical; both have tests.
- `silent-failure-hunter-6`: **accepted**. The done action now says open or not-read, each a variant of UnansweredReport.
- `pr-test-analyzer-1`: **accepted**. Tested: the same line of another file is no answer.
- `pr-test-analyzer-2`: **accepted**. The done action now says open or not-read, each a variant of UnansweredReport. Tested in unanswered-findings.test.ts, which replaces the stderr line.
- `pr-test-analyzer-3`: **accepted**. Added the zero-padded line example and a property over arbitrary text.
- `pr-test-analyzer-4`: **accepted**. The test now has a finding beyond the limit.
- `pr-test-analyzer-5`: **accepted**. Added a Wave Gate integration case.
- `type-design-analyzer-1`: **accepted**. The done action now says open or not-read, each a variant of UnansweredReport.
- `type-design-analyzer-2`: **accepted**. UnansweredFindings holds a non-empty list or says unread; an empty entry cannot be written.
- `type-design-analyzer-3`: **accepted**. UnansweredAttempt picks role and requestId from AgentRequestAuthority.
- `comment-analyzer-2`: **accepted**. Reworded with the rule as it is now.
- `comment-analyzer-3`: **accepted**. The skill and both commands say to compare with the result first.
- `comment-analyzer-4`: **accepted**. Reworded: its own slot's retry.
- `comment-analyzer-5`: **accepted**. The done action now says open or not-read, each a variant of UnansweredReport.
- `comment-analyzer-6`: **accepted**. No longer true of the code: such an answer is reported as unread.
- `comment-analyzer-7`: **accepted**. Reworded, and the type says what a guessed reading may miss.
- `comment-analyzer-8`: **accepted**. Claims are compared whole, and a critical is answered on its line only by a critical; both have tests.
- `architecture-tech-lead-2`: **accepted**. An answer without a findings list is always quoted beside whatever was read from it. The type carries the text, so nothing is parsed twice.
- `architecture-tech-lead-3`: **accepted**. Claims are compared whole, and a critical is answered on its line only by a critical; both have tests.
- `architecture-tech-lead-4`: **accepted**. Severity is respected. One admitted finding may still answer for several on its line, which ADR-0110 states.
- `architecture-tech-lead-5`: **accepted**. orchestration inspect shows the same report after a standalone summary.
- `code-simplifier-1`: **accepted**. Claims are compared whole, and a critical is answered on its line only by a critical; both have tests.
- `code-simplifier-2`: **accepted**. Reworded.
- `code-simplifier-3`: **accepted**. Done as proposed.
- `code-simplifier-4`: **accepted**. Done as proposed.
- `code-simplifier-5`: **accepted**. The function now reads the report once.

## Second review

`broken-answer-2` over the whole branch: no criticals, 26 advisories. Fixed: quadratic time over whitespace after a quote; an archived v1 run reported as unread; a finding of unknown severity answered by an advisory; one claim at two places answered once; the count of damaged entries; the nullable text, now a `listed` or `guessed` variant; the command texts, which named the transcript for one of two cases. Not built: marking a guessed answer whose every guessed finding is answered (it would mark every retry of a broken answer), and the report in `inspect --json`; both are documented.

The remediation used a declared Change Gate exception for the mutation step: 9 of 16 mutants were judged before the time limit, all killed. The required gate on GitHub judges the step again.

## Validation

Typecheck, lint, the docs tests and the direct suites, then the Change Gate with `--base HEAD --fix`.
