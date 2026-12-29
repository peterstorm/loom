# ADR-0170: A contract is reviewed before its Wave Gate

## Status
Accepted (2026-12-24). The review half of loom#250.
Amended by [ADR-0222](ADR-0222-a-contract-review-compares-the-types-with-the-plans-lifecycles.md): a revised contract may be
reviewed too, and the lens shows the plan's lifecycles.

## Context
A contract Task's types and acceptance tests freeze when its Wave Gate completes. That gate is also the first time anybody
reviews them. Three runs needed two to six gate rounds each before a contract froze, almost all for type design and
missing tests: a representable illegal state, a public constructor that bypasses a parser, no test at a boundary. Two
frozen tests could not pass with any implementation. After the gate has started, each such fix costs an abandoned run, a
reopened Task and a fresh gate with the whole suite and roster. Before it, it costs the reopened Task.

## Options Considered
1. **Run the reviewers from the contract Task's stop hook.** A hook cannot spawn an agent through the harness, and Claude
   Code and Pi would need different ways around that.
2. **Refuse the Wave Gate until the contract was reviewed.** The gate reviews the same files with a larger roster, so
   refusing it protects nothing. loom#250 asks for findings, not a gate.
3. **Owe a review for every version of the files.** A review of changed files finds new advisories in the change, and
   that does not end by itself ([ADR-0157](ADR-0157-fix-rounds-stop-at-the-noise-floor.md)).
4. **A review kind, and status that says when one is owed.** Chosen.

## Decision
- **A Standalone Review of kind `contract`.** Its roster is fixed: `type-design-analyzer` and `pr-test-analyzer`. They
  read the files whole. `files` must be exactly one Acceptance Contract's files, once its contract Task is `implemented` in
  the current Wave and before the freeze. A start is refused before it claims a Run Directory: other files with the
  declared contracts named, a contract that is not written yet or already frozen by its own name.
- **The engine tells the reviewers what they read.** The lens carries the contract's statement, which file decides which
  Requirement, the type questions a Wave review asks of a contract surface
  ([ADR-0069](ADR-0069-the-contract-task-wave-review-judges-the-contract-surface.md)), and four questions about the tests: what
  wrong implementation passes, which Requirement is undecided, which test no implementation can pass, and what a test fixes
  that the contract leaves open. It says that failing tests and stubs are expected.
- **Status says when it is owed.** While a contract is unfrozen and its contract Task is `implemented` in the current
  Wave without a live Wave Gate, `helper orchestration status` adds the reason `contract-review-owed` with the exact start
  input. It blocks nothing and changes no recovery.
- **Once per contract and orchestration.** The Branch Review ledger
  ([ADR-0166](ADR-0166-a-branch-is-reviewed-when-its-present-bytes-were-read.md)) records what a completed review read. One that
  read all the contract's files, at the commit the contract Task was populated at or a later one, settles it, whatever the
  files hold now. The Wave Gate reads what was changed afterwards.
- **It vouches for no code.** Like a `types` or `tests` review it does not make a branch reviewed.
- **The same on both harnesses.** The review is an ordinary Standalone Review and status is engine output, so Claude Code
  and Pi need nothing of their own.

## Consequences
- A contract Wave costs two more reviewers per contract, and a Refutation Panel when they report a critical.
- An orchestrator can ignore the reason. The Wave Gate then finds what it finds today.
- A review is placed by the commit it read alone. One that an orchestration populated at the same commit left behind counts.
  One whose commit was amended away counts for as long as Git holds that commit, and is owed again once it does not.
- An unreadable ledger, a population commit that is no commit name, or a Git run that fails is reported as such in the
  reason, never as a review that happened or one that did not.
- A contract without a types file still gets both reviewers.
