# loom#248 containment remediation, second round

- Branch: feat/248-bash-containment (PR #447). Scope: the files this branch changes against main, kind `all`.
- Review run: `.claude/reviews/review-and-fix-runs/bash-containment-2`. Seven reviewers, 1 surviving critical, 22 advisories.
- Policy run: `.claude/reviews/review-and-fix-runs/bash-containment-policy-3`, disposition digest `08f88e7f2e87d40e61cc59a6bb93da90dfc55d0a972dd3c09e60b6f6595671e7`. Second Fix Round; it corrects `bash-containment-policy-2`, which recorded the fixed advisories as deferred.

## Critical (DECLARED)

- `group.preparation-fault`: `silent-failure-hunter-1`. A spawn probes the sandbox and tells the operator when none works. Preparation probes again, later, and dropped its answer: an agent started as confined then ran unconfined, and nobody was told. Preparation now refuses unless the operator was told, and the next call prepares again. Selected check: `project:attempt-workspace-repair`. Historical RED: "starts unconfined only when the operator was told, and is prepared by the next call once the sandbox works again".
- Siblings: Pi's spawn had the same gap between its notice and its preparation. It now probes and tells first, and passes on whether it told.

## Advisories

- `code-reviewer-1`: **accepted**. The confinement tests start their shells without LOOM_CONFINED, LOOM_OUTER_BASH_ENV and BASH_ENV.
- `code-reviewer-2`: **deferred**. Not done in this round: a session Claude Code already sandboxes was not tried. ADR-0167 now says so.
- `code-reviewer-3`: **accepted**. The hook's output is narrowed with isRecord.
- `silent-failure-hunter-2`: **accepted**. A start removes the session's earlier record before it sets anything up.
- `silent-failure-hunter-3`: **accepted**. The hook names why its input gave no session.
- `pr-test-analyzer-1`: **accepted**. A session that ran the hook has no fault.
- `pr-test-analyzer-2`: **accepted**. A relative gitdir pointer is tested on both harnesses, from the root and below it.
- `pr-test-analyzer-3`: **accepted**. The lock beside a State File at another place is tested. Its staging leaves are not.
- `type-design-analyzer-1`: **accepted**. It is the critical itself.
- `type-design-analyzer-2`: **deferred**. Not done in this round: a canonical-path brand for the limits matters most for Seatbelt, which nobody has run yet.
- `type-design-analyzer-3`: **accepted**. The hook parses the id first and passes the branded one.
- `comment-analyzer-1`: **accepted**. The guard map counts 23 shims and the sourced script.
- `comment-analyzer-2`: **accepted**. The comment names both places the notice comes from.
- `comment-analyzer-3`: **accepted**. The header mentions the BASH_ENV it reads.
- `comment-analyzer-4`: **accepted**. The CI comment names the containment tests.
- `comment-analyzer-5`: **accepted**. The comment says what the stub does.
- `architecture-tech-lead-1`: **deferred**. Not done in this round: the sweep can still remove an idle session's record. The notice now says the record may be old, and errs towards reporting.
- `architecture-tech-lead-2`: **accepted**. What the preparation decided now counts: it refuses to start unconfined unless the operator was told.
- `architecture-tech-lead-3`: **deferred**. Not done in this round: splitting the State File projection into a resolver and a pure part is a change of its own.
- `code-simplifier-1`: **deferred**. Not done in this round: sessionScopedPath lives in the ledger, which orchestration/ may not import.
- `code-simplifier-2`: **accepted**. One scriptOf builds the script's path.
- `code-simplifier-3`: **accepted**. One function probes, tells and returns whether it told.
