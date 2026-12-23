# PR #407 remediation

- Branch: feat/agy-answer-capture. Scope: the files this branch changes against main, kind `all`.
- Review run: `.claude/reviews/review-and-fix-runs/pr407-r1`. Seven reviewers, 1 surviving critical, 12 advisories.
- Policy run: `.claude/reviews/review-and-fix-runs/pr407-policy-1`, disposition digest `e207260099ae04dc42ad8541bcbf729b2034be07a336b43a726a7f194020d48e`. First Fix Round.

## Critical (DECLARED)

- `group.agy-brief`: `code-reviewer-1`. An agy verifier could not read its brief: the task names a shell command and a path in the run directory, and agy may use neither. The digest-checked Context Packet is now copied into the worker's worktree and the prompt names each file. Selected check: `project:agy-worker-brief-repair`. Historical RED: "gives a security verifier its brief, and the audit accepts the answer agy read from it".

## Advisories

- `code-reviewer-2`: **accepted**. One function, agyWorkerRequestRefusal, says which issued requests agy can do. The spawn lifecycle asks it before anything is claimed. Tested over the whole agent catalog.
- `code-reviewer-3`: **accepted**. Behaviour now matches the text: only the two verifier roles are admitted, and the prompt and commands/loom.md say so.
- `silent-failure-hunter-1`: **accepted**. One function, agyWorkerRequestRefusal, says which issued requests agy can do. The spawn lifecycle asks it before anything is claimed. Tested over the whole agent catalog.
- `pr-test-analyzer-1`: **accepted**. The end-to-end test drives a run-bound verifier through the real extension, once answering and once denied. The read-obligated case was already covered in standalone-read-coverage.
- `type-design-analyzer-1`: **accepted**. Messages and what they can prove are one required value, WorkerMessages, with no default.
- `type-design-analyzer-2`: **accepted**. transcriptApplier matches every applier kind exhaustively.
- `comment-analyzer-1`: **accepted**. The file is gone: the end-to-end test covers its case with a worker that has to read the brief.
- `comment-analyzer-2`: **accepted**. Same repair as code-reviewer-3.
- `comment-analyzer-3`: **accepted**. Reworded.
- `architecture-tech-lead-1`: **accepted**. One function, agyWorkerRequestRefusal, says which issued requests agy can do. The spawn lifecycle asks it before anything is claimed. Tested over the whole agent catalog.
- `architecture-tech-lead-2`: **accepted**. Same repair as type-design-analyzer-1.
- `architecture-tech-lead-3`: **accepted**. Same repair as pr-test-analyzer-1.

## Validation

Typecheck, lint, the docs tests and the direct suites, then the Change Gate with `--base HEAD --fix`. No live agy run: agy is signed out on this machine.
