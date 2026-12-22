# PR #424 remediation, Fix Round 1

- Branch: `feat/321-lint-settles-a-task`
- Scope: the PR diff against `origin/main` at `a909e449` (55 files, review kind `all`)
- Review Run Directory: `.claude/reviews/review-and-fix-runs/run.l321-r1-review`
  (result digest `1e4378009993ce46515f729eba325c479243c3918786d1ba4d139fb9f84f79b8`)
- Policy publication: `.claude/reviews/review-and-fix-runs/run.l321-r1-policy`, run `run.l321-r1-policy`,
  dispositionDigest `173462916148fb583ea6906b52c6489b8f612118b869e48d34bddd89da1df555`
- Fix Round: first on this branch (triage on merit). The next round names this policy publication in `round.previous`.

## Criticals

1 surviving, 0 refuted.  All statements here are DECLARED;
the engine observes only the check `project:changed-file-lint-repair`.

### `group.one-lint-scope`

- Findings, all repaired: `code-reviewer-1`
- Root cause: Each caller chose the lint's paths itself: the stop passed the leaf files its ledger recorded, the settlement the declared artifacts, so a write below a declared directory was linted as one file at the stop and as the whole directory at settlement.
- Invariant: The stop, the settlement and reconcile get the same lint scope for the same writes: the one observation maps writes to declared artifacts before it applies the Wave Gate's path selection.
- Historical RED: The test 'lints a declared directory whole for one write below it, however the write is named' fails on the reviewed code: the leaf write lints clean while the directory has a finding.
- Siblings:
  - `engine/src/handlers/helpers/changed-file-lint-observation.ts`: repaired. The attribution now lives here, so every caller shares it.
  - `engine/src/handlers/subagent-stop/stop-checks.ts`: repaired. The stop passes its writes to that observation; its comment names what the ledger cannot see.
  - `engine/src/handlers/helpers/reconcile-implementation-proof.ts`: repaired. Reconcile passed files_modified, which can name leaves recovered from a packet; the shared rule now maps them too.
  - `engine/src/handlers/helpers/exact-implementation-settlement.ts`: checked-unmodified. It passes declared artifacts already, and the rule maps an artifact to itself.

## Advisory dispositions (DECLARED)

| Finding | Decision | Reason |
| --- | --- | --- |
| code-reviewer-2 | accepted | Sound: the skew note is now its own field of the failed verdict, its Proof failure and its receipt entry, and every rendering puts it before the findings. |
| code-reviewer-3 | accepted | Sound: both imports are back at the top. |
| silent-failure-hunter-1 | accepted | Sound: a stop with no root or no readable epoch now leaves a lint note with the reason. |
| silent-failure-hunter-2 | accepted | Sound: the error now also names what the other files' findings are. |
| silent-failure-hunter-3 | accepted | Sound: the skew note is now its own field of the failed verdict, its Proof failure and its receipt entry, and every rendering puts it before the findings. |
| silent-failure-hunter-4 | accepted | Sound: a crash under the lock now still settles the checks that need no lock, so a lint finding holds the stop. |
| silent-failure-hunter-5 | accepted | Sound: the summary now has the count and the first finding, in the Wave Gate's words. |
| silent-failure-hunter-6 | accepted | Sound: the remedy now names the timeout and the unreadable file too. |
| pr-test-analyzer-1 | accepted | Sound gap. Tests reconcile a Task lint refused, with a failing and with a clean verdict. |
| pr-test-analyzer-2 | accepted | Sound gap. A settlement test records the paths its lint is given over two attempts. |
| pr-test-analyzer-3 | accepted | Sound gap. A test lints a failing file its baseline proves restored, and one that differs. |
| pr-test-analyzer-4 | accepted | Sound gap. The retry appendix is tested with a truncated entry, a skew note and an unreadable entry. |
| type-design-analyzer-1 | accepted | Sound: the skew note is now its own field of the failed verdict, its Proof failure and its receipt entry, and every rendering puts it before the findings. |
| type-design-analyzer-2 | accepted | Sound: a finding is now built by one constructor that bounds the quoted line and the whole finding. |
| type-design-analyzer-3 | accepted | Sound: LintFinding is now branded, and minted only by that constructor or the parser. |
| comment-analyzer-1 | accepted | Sound: both places now say which rules have a baseline and what to do about the others. |
| comment-analyzer-2 | accepted | Sound: the attribution of writes to declared artifacts now lives inside the one lint observation, so the stop, the settlement and reconcile share it. The comment names what still differs: a change the ledger did not record. |
| comment-analyzer-3 | accepted | Sound: the claim is gone, and the case now leaves a note. |
| comment-analyzer-4 | accepted | Sound: the doc now gives the format the constructor produces, and the skew note is no finding. |
| comment-analyzer-5 | accepted | Sound: rewritten as proposed. |
| comment-analyzer-6 | accepted | Sound: the header now says every check in STOP_CHECK_NAMES. |
| comment-analyzer-7 | accepted | Sound: the comment now says the type covers the checks that launch a runner. |
| comment-analyzer-8 | accepted | Sound: the comment now names the lint cap. |
| architecture-tech-lead-1 | accepted | Sound: the attribution of writes to declared artifacts now lives inside the one lint observation, so the stop, the settlement and reconcile share it. |
| architecture-tech-lead-2 | accepted | Sound: the skew note is now its own field of the failed verdict, its Proof failure and its receipt entry, and every rendering puts it before the findings. |
| architecture-tech-lead-3 | accepted | Sound: the gate and the Task now render one full-tier lint operation. |
| architecture-tech-lead-4 | accepted | Sound: the reading back now sits beside the evaluator, over an exhaustive table of the obligation's failures. |
| code-simplifier-1 | accepted | Sound: both imports are back at the top. |
| code-simplifier-2 | accepted | Sound: the shared exact-record predicates replace the local ones. |
| code-simplifier-3 | accepted | Sound: written as the condition it checks. |
| code-simplifier-4 | accepted | Sound: node:path's relative replaces it. |
| code-simplifier-5 | accepted | Sound: the skew note is now its own field of the failed verdict, its Proof failure and its receipt entry, and every rendering puts it before the findings. |
| code-simplifier-6 | accepted | Sound: reconcile now lints only the Tasks it judges again. |
| code-simplifier-7 | accepted | Sound: the three overrides are gone. |
| code-simplifier-8 | accepted | Sound: the comment now says the type covers the checks that launch a runner. |
| code-simplifier-9 | accepted | Sound: aligned. |

## Validation

- `cd engine && npm run typecheck && npm run lint`
- `helper change-check --base HEAD --fix`
- the three unit slices: `LOOM_VERIFY_SLICE=unit:N/3 npm run verify`
- `bun ../scripts/smoke-orchestration-facades.ts`
