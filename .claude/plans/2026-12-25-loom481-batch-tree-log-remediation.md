# Remediation: a batch tree is named by its number, not by a request (loom#481)

Source review: `rf-481`. Surviving critical: `pr-test-analyzer-1`.

## Root cause
A batch had no identity of its own. Its record was named by its first request, but two batches may share requests: a
retry is printed together with the reviewers that are still out. The second record then met an occupied write-once slot
and was refused. The in-memory run of the store's tests overwrote such a slot, so no test could show it.

## Fix
- The records are a log. An entry is named by its number, in the order the batches were printed.
- One operation, `settleBatchTree`, reads the log and the tree once, compares, and adds the entry. The decision is pure (`settleTree`).
- The in-memory run refuses different bytes in an occupied slot, as a Run Directory does.

## Siblings, repaired with it
- The order of two records was a count of issued requests, which a repeated batch does not raise.
- A tracked file deleted while a batch was out was named `changed`.
- Runs kept in an unusual directory of the repository, and nested agent worktrees, were read as project files.
- A Run Directory whose registration cannot be read silently gave the caller's directory as the repository.
- A first record that could not be kept was said only on stderr.
- A list drift printed every path of the repository.

## Regression
`tests/handlers/helpers/batch-tree.integration.test.ts` > "are counted anew from a retry that goes out with a reviewer still at work", run by `project:branch-review-repair`.
