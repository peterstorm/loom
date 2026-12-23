# PR #429 remediation

- Branch: feat/420-gate-in-ci. Scope: the 27 files this branch changes against main, kind `all`.
- Review run: `.claude/reviews/review-and-fix-runs/pr429-review-1`. Seven reviewers, no criticals, 33 advisories.
- Policy run: `.claude/reviews/review-and-fix-runs/pr429-policy-1`, disposition digest `5390409d70ea325a5fa9d80ce4dd0fec19a0a543edc5e20a351cf5ddfba06cf0`. First Fix Round.

## Advisories

- `code-reviewer-1`: **accepted**. The gate is a workflow of its own that also runs when the pull request is edited.
- `code-reviewer-2`: **accepted**. The answer under exceptions is one pure function over the standings, and the exit code reads only that. Tested.
- `code-reviewer-3`: **accepted**. An exception now stands over a later merge only when Git makes the same tree from its parents, and over no commit merged in beside it. Tested.
- `code-reviewer-4`: **accepted**. Trying tests alone gets a sixth of the budget, and the admitted ones together stay within the quick limit. Tested.
- `code-reviewer-5`: **accepted**. The job lifts the same restriction and sets LOOM_REQUIRE_SANDBOX.
- `silent-failure-hunter-1`: **accepted**. The lookup returns none, suspended with its reason, unreadable with its fault, or declared, and the gate prints the first two causes. Tested.
- `silent-failure-hunter-2`: **accepted**. A line of the message that names the key outside the trailers, and a trailer with no value, are both named as ignored. Tested.
- `silent-failure-hunter-3`: **accepted**. What was judged before a fault, in the file or before it, stays in the result. Tested.
- `silent-failure-hunter-4`: **accepted**. A fault in the lookup is an answer of its own, so the receipt is still written and the fault printed.
- `silent-failure-hunter-5`: **accepted**. A stopped step names each changed test it did not ask first, and why.
- `pr-test-analyzer-1`: **accepted**. Admission takes its runs as a port; tests cover a test that fails alone, order and time.
- `pr-test-analyzer-2`: **accepted**. Handler test added.
- `pr-test-analyzer-3`: **accepted**. The title goes to the engine as data and a pure function decides, so its cases are tested; fix, fixes and fixed count in any case.
- `pr-test-analyzer-4`: **accepted**. The port test records the cap.
- `type-design-analyzer-1`: **accepted**. The answer under exceptions is one pure function over the standings, and the exit code reads only that. Tested.
- `type-design-analyzer-2`: **accepted**. The lookup returns none, suspended with its reason, unreadable with its fault, or declared, and the gate prints the first two causes. Tested.
- `type-design-analyzer-3`: **accepted**. An exception now stands over a later merge only when Git makes the same tree from its parents, and over no commit merged in beside it. Tested.
- `type-design-analyzer-4`: **dismissed**. One caller exists, and the admission that proves its runs green is now a function with tests of its own. A brand would have to survive turning a command into a run per file, for no second caller.
- `comment-analyzer-1`: **accepted**. Reworded.
- `comment-analyzer-2`: **accepted**. Reworded.
- `comment-analyzer-3`: **accepted**. The row names 16.
- `comment-analyzer-4`: **accepted**. The title goes to the engine as data and a pure function decides, so its cases are tested; fix, fixes and fixed count in any case.
- `comment-analyzer-5`: **accepted**. An exception now stands over a later merge only when Git makes the same tree from its parents, and over no commit merged in beside it. Tested.
- `comment-analyzer-6`: **accepted**. Reworded.
- `architecture-tech-lead-1`: **accepted**. Extracted with a run port and a clock.
- `architecture-tech-lead-2`: **accepted**. The answer under exceptions is one pure function over the standings, and the exit code reads only that. Tested.
- `architecture-tech-lead-3`: **accepted**. The lookup returns none, suspended with its reason, unreadable with its fault, or declared, and the gate prints the first two causes. Tested.
- `architecture-tech-lead-4`: **accepted**. The title goes to the engine as data and a pure function decides, so its cases are tested; fix, fixes and fixed count in any case.
- `architecture-tech-lead-5`: **accepted**. Trying tests alone gets a sixth of the budget, and the admitted ones together stay within the quick limit. Tested.
- `code-simplifier-1`: **accepted**. Applied.
- `code-simplifier-2`: **accepted**. Gone with the new lookup result.
- `code-simplifier-3`: **accepted**. The answer under exceptions is one pure function over the standings, and the exit code reads only that. Tested.
- `code-simplifier-4`: **accepted**. Header corrected.

## Validation

Typecheck, lint, the docs tests and the direct suites, then the Change Gate with `--base HEAD`. No critical is repaired, so no fix proof is owed.
