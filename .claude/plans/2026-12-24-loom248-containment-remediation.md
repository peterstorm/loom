# loom#248 containment remediation

- Branch: feat/248-bash-containment (PR #447). Scope: the files this branch changes against main, kind `all`.
- Review run: `.claude/reviews/review-and-fix-runs/bash-containment-1`. Seven reviewers, 1 surviving critical, 30 advisories.
- Policy run: `.claude/reviews/review-and-fix-runs/bash-containment-policy-1`, disposition digest `58857a8d82104155f67968b2ec83ecb875ee165d848ede827631deb8c2603bc0`. First Fix Round.

## Criticals (DECLARED)

- `group.unreported-session`: `silent-failure-hunter-1`. The start hook told of its failure on stderr, which nobody sees, and the spawn looked only at the sandbox. The hook now answers with an operator message, and records the session's environment file; a spawn reads both back and reports a session whose shells skip the script. Selected check: `project:session-containment-repair`. Historical RED: "tells the operator, where Claude Code shows it, that commands are not confined".
- Siblings: none. Pi sets `BASH_ENV` in the child's own process, with no hook between.

## A critical the review lost

code-reviewer's first answer was malformed JSON and refused. It named a second critical that its retry left out: a main tree that is itself a linked worktree keeps its index and HEAD in Git's `worktrees` directory, which was writable. It holds. `attemptLimits` seals that entry, and "cannot change a main tree that is a linked worktree itself" tests it. (loom#433 makes the engine report such a loss.)

## Advisories

- `code-reviewer-1`: **accepted**. Every writable directory is kept in place on both sandboxes; the test renames each to a sibling and to the temporary directory.
- `code-reviewer-2`: **accepted**. Only dot-directories are filtered; .modules.yaml is linked, and tested.
- `silent-failure-hunter-2`: **accepted**. confineBash says confined or unconfined with the reason; each spawn reports the reason.
- `silent-failure-hunter-3`: **accepted**. The script ends with status 126 when the file does not replace the shell, and the file is renamed into place. Tested empty, cut short and unreadable.
- `silent-failure-hunter-4`: **accepted**. The value is expanded as bash expands it. Tested with a variable and with quotes in the path.
- `silent-failure-hunter-5`: **accepted**. Only a tree that shares the judged one's Git directory counts, and one whose root Git cannot name is an error.
- `pr-test-analyzer-1`: **accepted**. Two prepareAttempt tests with a sandbox of their own: one works, one refuses.
- `pr-test-analyzer-2`: **accepted**. A test fails where LOOM_REQUIRE_SANDBOX is set and none works; both workflows install bubblewrap.
- `pr-test-analyzer-3`: **accepted**. The check is injected; both answers are asserted.
- `pr-test-analyzer-4`: **accepted**. A case of its own covers a main tree that is a linked worktree itself: its files, index, HEAD, hooks and refs.
- `pr-test-analyzer-5`: **accepted**. A real process registers the extension in an agent's worktree and shows its BASH_ENV.
- `pr-test-analyzer-6`: **accepted**. Tested through the real extension, with and without worktrees.
- `pr-test-analyzer-7`: **accepted**. Tested in session-bash-environment.test.ts.
- `pr-test-analyzer-8`: **accepted**. Tested with a real zsh where one is installed; both workflows install it.
- `type-design-analyzer-1`: **accepted**. The pinned list is gone: writable means writable and in place, on both sandboxes.
- `type-design-analyzer-2`: **accepted**. confineBash returns BashContainment.
- `type-design-analyzer-3`: **accepted**. SandboxFault is not-installed or refused, read from the error code.
- `type-design-analyzer-4`: **accepted**. Only a tree of the same repository counts.
- `comment-analyzer-1`: **accepted**. The list and its comment moved to attemptLimits, which names what is sealed.
- `comment-analyzer-2`: **accepted**. True now on both sandboxes, and the ADR says what it covers.
- `comment-analyzer-3`: **accepted**. The row names the start hook's failure and the Pi without bash.
- `comment-analyzer-4`: **accepted**. The filter covers directories only, and the comment says what a dot-file is.
- `architecture-tech-lead-1`: **accepted**. attemptLimits is pure and has its own tests.
- `architecture-tech-lead-2`: **accepted**. The pinned list is gone: both adapters keep each writable directory in place.
- `architecture-tech-lead-3`: **accepted**. confineBash returns BashContainment.
- `architecture-tech-lead-4`: **accepted**. SandboxFault is not-installed or refused, read from the error code.
- `architecture-tech-lead-5`: **accepted**. The preparation names the State File in use, and the copy leaves it out wherever it is.
- `architecture-tech-lead-6`: **accepted**. Only a tree of the same repository counts.
- `code-simplifier-1`: **accepted**. SandboxFault is not-installed or refused, read from the error code.
- `code-simplifier-2`: **accepted**. The test uses quoteShellArgument.

## Validation

Typecheck, lint, the docs tests and the direct suites, a Claude Code session with the hook, then the Change Gate with `--base HEAD --fix`.
