# PR #428 remediation

- Branch: feat/248-attempt-workspace, stacked on feat/248-task-isolation. Scope: the 28 files this branch changes against 2f38c47a, kind `all`.
- Review run: `.claude/reviews/review-and-fix-runs/pr428-review-1`. Seven reviewers, 5 surviving criticals, 34 advisories, none refuted.
- Policy run: `.claude/reviews/review-and-fix-runs/pr428-policy-1`, disposition digest `121c5e244c6c2e1c8153a967c96e925d4e4a1a81dfebc3594bbc2b97cd2ad473`. First Fix Round.

## Criticals (DECLARED)

All five are repaired, in three groups. Selected check for each: `project:attempt-workspace-repair`.

- `group.nested-source`: `code-reviewer-1`, `silent-failure-hunter-1`, `comment-analyzer-1`. The overlay left out every path within any other worktree, the one containing the source included. Only worktrees below the source are left out now. Historical RED: "carries the uncommitted work of a repository root that is itself a worktree inside another one".
- `group.dependency-link`: `pr-test-analyzer-1`. One link at node_modules is not matched by the directory's ignore rule, so it became a leaf of the attempt. The directory is real now, with a link per package. Historical RED: "installs from a declared directory that holds dependencies of its own".
- `group.base-vouches`: `architecture-tech-lead-1`. A base was read as proof for any worktree of the attempt. A second worktree is refused while the first is registered; claiming one forgets an older base first. Historical RED: "gives an attempt one worktree".

The three tests, and nine others changed with them, were run against the reviewed source and failed there.

## Advisories

- `code-reviewer-2`: **accepted**. A private copy now copies the directory a linked node_modules names, never the link. Tested.
- `code-reviewer-3`: **accepted**. Every tree is now compared by the paths the captures normalise; the raw-spelling filter is gone. Tested with pkg/.
- `code-reviewer-4`: **accepted**. The copy no longer keeps a list of what it shared, so there is no clean-up that can name a missing path. Tested.
- `silent-failure-hunter-2`: **accepted**. The directory is removed first, then Git's record; a worktree still registered afterwards is reported.
- `silent-failure-hunter-3`: **accepted**. Same defect as architecture-tech-lead-1, repaired there.
- `silent-failure-hunter-4`: **accepted**. On another filesystem the leaf is staged beside its place and renamed, so it is never written in place. Tested; the ADR names the file a crash can leave.
- `silent-failure-hunter-5`: **accepted**. The refusal carries the resolver's message.
- `silent-failure-hunter-6`: **accepted**. Same repair as code-reviewer-4.
- `pr-test-analyzer-2`: **accepted**. Test added; it also showed that Git drops a record it could not finish removing, hence the new removal order.
- `pr-test-analyzer-3`: **accepted**. Test added.
- `pr-test-analyzer-4`: **accepted**. Test added with the Git directory on /dev/shm; skipped where that does not exist.
- `type-design-analyzer-1`: **accepted**. The false conflict is gone because only normalised paths are compared; a brand for declared paths is not added.
- `type-design-analyzer-2`: **accepted**. ImplementationAuthorityDigest is used throughout, and parsed when read back from a lock or a ref.
- `type-design-analyzer-3`: **accepted**. A test pins the two modules that may name the minter.
- `type-design-analyzer-4`: **deferred**. Whether the main tree gets a brand is decided in step 3 of ADR-0167, with the first caller that holds both roots; nothing calls the installer yet.
- `type-design-analyzer-5`: **accepted**. The list is gone: removal takes the worktree alone.
- `type-design-analyzer-6`: **accepted**. Refs are typed as refs/loom/..., so a branch or a tree name does not compile.
- `type-design-analyzer-7`: **accepted**. staging-failed is a kind of its own, used for both temporary directories.
- `comment-analyzer-2`: **accepted**. Header rewritten.
- `comment-analyzer-3`: **accepted**. The statement is now true: the leaf is never written in place.
- `comment-analyzer-4`: **accepted**. True for renaming now; the ADR adds what a crash can leave on another filesystem.
- `comment-analyzer-5`: **accepted**. Both comments reworded.
- `comment-analyzer-6`: **accepted**. Condition added.
- `comment-analyzer-7`: **accepted**. The header refers to removeWorktree.
- `comment-analyzer-8`: **accepted**. The description names the minter.
- `architecture-tech-lead-2`: **accepted**. Same repair as code-reviewer-2.
- `architecture-tech-lead-3`: **accepted**. Removal needs no list any more, so no caller can get it wrong.
- `architecture-tech-lead-4`: **accepted**. Same repair as type-design-analyzer-3.
- `code-simplifier-1`: **accepted**. Applied.
- `code-simplifier-2`: **accepted**. One definition, in git-execution-policy.ts.
- `code-simplifier-3`: **accepted**. Applied.
- `code-simplifier-4`: **accepted**. Applied.
- `code-simplifier-5`: **accepted**. Applied.
- `code-simplifier-6`: **accepted**. Applied.

## Validation

Typecheck, lint, the docs tests and the direct suites, hand mutation of the changed modules against their direct tests, then the Change Gate with `--base HEAD --fix`. Its mutation step may be undecided for `main-tree-copy.ts`, whose unmutated run takes over five minutes because many suites reach it.
