# ADR-0181: What changed while a batch was out is named

## Status
Accepted (2026-12-25). Closes loom#481.

## Context
Reviewers, verifiers and the other agents of an engine-issued batch only read the repository, but they have a shell. In
two pull requests a reviewer left an empty file in the worktree it reviewed. The next Wave Gate then refused with "suite
evidence is stale" and did not say which file had changed. The operator had to find it by hand, and could just as well
have committed it.

## Options Considered
1. **Keep the repository's files as a batch goes out and name what differs on the run's next action (chosen).**
   - Pros: one place, `emitRunAction`, which every batch of every program passes on every harness, so Claude Code, Pi
     and a worker with neither's hooks are covered alike. It sees a write however it was made.
   - Cons: it says which batch was out, not which agent wrote. It reads every file once more per action.
2. **Name the paths in the Wave Gate's refusal only.**
   - Cons: a standalone review has no such refusal, and its reviewers leave files too.
3. **Refuse a reviewer's writes in the shell guard.**
   - Cons: a reviewer's command can write through any program it runs, which the guard cannot see, and each harness has
     its own guard. It would prevent some cases and report none.
4. **Delete what a batch left.**
   - Cons: an operator or another session may work in the same tree. The engine cannot tell their file from a stray one.
5. **Run each reviewer in a worktree of its own.**
   - Pros: nothing could be left behind.
   - Cons: it changes how every harness spawns a reviewer. loom#248 may bring it; this report is still true then.

## Decision
- **The record.** When a run prints a `spawn-batch`, the engine keeps a **Batch Tree** in the Run Directory: the
  repository's root, the batch's requests, and a digest of every file Git shows (`core/batch-tree.ts`,
  `orchestration/batch-tree-store.ts`). It is written once per batch, among the run's artifacts.
- **The same batch printed again keeps its first record**, so a file stays named by every resume until it is gone or put
  back. A batch with a new request, such as a retry or a Refutation Panel, is compared from its own start.
- **The comparison.** Every later action of the run, whatever its kind, is compared with the run's latest Batch Tree. When
  files differ the action carries `treeChanges`: each path with `added`, `changed` or `removed`, the requests in
  `whileOut`, and what to do. It names at most 50 paths and counts the rest in `notListed`.
- **What is not named.** Paths the engine owns and agents' own worktrees change while a batch is out by design. Files Git
  ignores are not observed. A commit of the same bytes is no change.
- **It reports and never refuses.** The checks that decide are the ones that already bind a result to the bytes it read.
  The report says after which batch the files changed, not that its agents changed them.
- **A Wave Gate's repository is the one its Run Directory lies in**, because a gate may be resumed from anywhere. Any
  other program's is the working directory its command runs in.
- **A finished run compares nothing more.** The first `done` closes its records: what changes later is somebody's work.
- **A failure is said.** A tree or record that cannot be read gives `treeChanges` of kind `not-compared` with the
  reason. A record that could not be kept is a `batch-tree-not-recorded` line on stderr. The action stands in both cases.

## Consequences
- An operator who edits the reviewed tree while a batch is out sees those edits named too. That is right: the reviewers
  did not all read the same bytes.
- An action costs one more read of the repository, and a new batch two: about two seconds for three thousand files.
- A run started before this decision has no Batch Tree and reports nothing until its next new batch.
