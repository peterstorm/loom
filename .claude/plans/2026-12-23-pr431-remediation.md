# PR #431 remediation

- Branch: feat/248-claude-isolation. Scope: the 15 files this branch changes against main, kind `all`.
- Review run: `.claude/reviews/review-and-fix-runs/pr431-review-1`. Seven reviewers, no criticals, 26 advisories.
- Policy run: `.claude/reviews/review-and-fix-runs/pr431-policy-1`, disposition digest `23aabe50014a370f9b4ec21774f95f84b059108e581c65e8a8b606011bad3796`. First Fix Round.

## Advisories

- `code-reviewer-1`: **accepted**. The declaration is checked against the main tree before anything is claimed. Tested.
- `silent-failure-hunter-1`: **accepted**. A present worktree that cannot be used is not-a-worktree with its path and cause; gone is only said when none is there. Tested with a lost .git file.
- `silent-failure-hunter-2`: **accepted**. ADR-0167 states the limit: such a file stays in the worktree unless it is declared by name. Refusing would reject every declared directory with build output in it.
- `pr-test-analyzer-1`: **accepted**. The declaration is checked against the main tree before anything is claimed. Tested.
- `pr-test-analyzer-2`: **accepted**. One function reads the base, the attempt and the main tree over the same paths, for an installation and a retry. Tested through a retry.
- `pr-test-analyzer-3`: **accepted**. Test added.
- `type-design-analyzer-1`: **accepted**. A present worktree that cannot be used is not-a-worktree with its path and cause; gone is only said when none is there. Tested with a lost .git file.
- `type-design-analyzer-2`: **accepted**. The constructor takes the main tree and answers null for it.
- `type-design-analyzer-3`: **deferred**. Settlement runs in another process than preparation, so the pair has to be found again from the worktree's lock. That lookup comes with its first caller, in the pull request that connects Claude Code (loom#248).
- `type-design-analyzer-4`: **accepted**. A path outside the scope is refused before anything is changed; the three lists are named fields, so they cannot be swapped. Tested.
- `type-design-analyzer-5`: **accepted**. The graph's name is minted only from the canonical TaskGraph path type.
- `comment-analyzer-1`: **accepted**. Reworded.
- `comment-analyzer-2`: **accepted**. A present worktree that cannot be used is not-a-worktree with its path and cause; gone is only said when none is there. Tested with a lost .git file.
- `comment-analyzer-3`: **accepted**. Reworded.
- `comment-analyzer-4`: **accepted**. Header names both writes.
- `comment-analyzer-5`: **accepted**. Gone with the one read of the three trees.
- `comment-analyzer-6`: **accepted**. ADR-0167 states the limit.
- `comment-analyzer-7`: **accepted**. Reworded.
- `architecture-tech-lead-1`: **accepted**. One function reads the base, the attempt and the main tree over the same paths, for an installation and a retry. Tested through a retry.
- `architecture-tech-lead-2`: **accepted**. A path outside the scope is refused before anything is changed; the three lists are named fields, so they cannot be swapped. Tested.
- `architecture-tech-lead-3`: **accepted**. The rule for what is in the way now sits in the store beside the write that enforces it.
- `architecture-tech-lead-4`: **accepted**. The store lists the refs, with its typed failure.
- `architecture-tech-lead-5`: **accepted**. The graph's name is minted only from the canonical TaskGraph path type.
- `code-simplifier-1`: **accepted**. Rewritten with sets in its new place.
- `code-simplifier-2`: **accepted**. Gone with the one read of the three trees.
- `code-simplifier-3`: **accepted**. Inlined.

## Validation

Typecheck, lint, the docs tests and the direct suites, then the Change Gate with `--base HEAD`. No critical is repaired, so no fix proof is owed.
