# PR #427 remediation

- Branch: feat/248-task-isolation. Scope: the whole change against main, kind `all`.
- Review run: `.claude/reviews/review-and-fix-runs/pr427-review-1`. Seven reviewers, no criticals, 18 advisories.
- Policy run: `.claude/reviews/review-and-fix-runs/pr427-policy-1`, disposition digest `68825461a45b734a7dd44cb206d9aa6dea77e5ddfa86ad8fefa05d85a221f51c`. First Fix Round.
- Surviving criticals, repair groups, refuted findings: none.

## Advisories

- `code-reviewer-1`: **deferred**. Step 2 of ADR-0167 changes what these ports take, so they are renamed there, once; StopChecksPorts.repositoryRoot is also in the CT-2 contract file.
- `silent-failure-hunter-1`: **deferred**. Sound, but it changes a refusal text and this PR promises unchanged behaviour. It goes with step 2, which rewrites this observer.
- `pr-test-analyzer-1`: **accepted**. The minting test now refuses a cast to either name of the type.
- `pr-test-analyzer-2`: **accepted**. Settled more strongly: the function is private, so no other module can use it in any form, and the text search is gone.
- `type-design-analyzer-1`: **accepted**. Same repair as pr-test-analyzer-1.
- `type-design-analyzer-2`: **accepted**. sharedTreeCodeRoot is private and Pi's stop asks observeAttemptCodeRoot.
- `type-design-analyzer-3`: **deferred**. Both roots are one directory until step 2. Which consumers must stay on the graph's root is decided there, with the first differing value; the PR and the ADR say the reverse is not typed.
- `comment-analyzer-1`: **accepted**. True once Pi's stop asks the observer, as it now does.
- `comment-analyzer-2`: **accepted**. The header names the direct-edit guard and Pi's runtime comparison as still to be decided.
- `comment-analyzer-3`: **accepted**. The comment states the symlink difference.
- `comment-analyzer-4`: **accepted**. The description names the Git root resolver.
- `architecture-tech-lead-1`: **deferred**. Naming the attempt is step 2's design: some callers (run-tests) have no Task identity today, and a parameter nothing reads yet would be speculative.
- `architecture-tech-lead-2`: **accepted**. Same repair as type-design-analyzer-2.
- `architecture-tech-lead-3`: **accepted**. The header states why this comparison is still on the graph's root and that it must be decided when the roots differ.
- `architecture-tech-lead-4`: **accepted**. The header and CONTEXT.md now claim it for the entry points only.
- `code-simplifier-1`: **accepted**. Same repair as comment-analyzer-1.
- `code-simplifier-2`: **accepted**. Both fixtures declare one attempt root.
- `code-simplifier-3`: **deferred**. Step 2 of ADR-0167 changes what these ports take, so they are renamed there, once; StopChecksPorts.repositoryRoot is also in the CT-2 contract file.

## Validation

Typecheck, lint, the docs tests, `tests/pi`, both settlement suites and the module's own tests, then the Change Gate against HEAD.
