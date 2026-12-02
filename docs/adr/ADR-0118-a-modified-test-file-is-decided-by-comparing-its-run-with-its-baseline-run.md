# ADR-0118: A modified test file is decided by comparing its run with its baseline run

## Status
Accepted (2026-12-02). Amends ADR-0112.

## Context
ADR-0112 decided the `new-tests` Proof Obligation from the run for a test file the Task created, and from source text
for one that existed at the Task's baseline. The source-text rule is a list of declaration forms, so it errs both ways
(loom#297): a test in a form the list does not know costs a semantic attempt, and a line that only looks like a
declaration (a disabled test, a string, a class the runner never collects) counts as a new test.

ADR-0112 called the root fix "the residual gap": testcase identities and a run of the baseline bytes. It rejected the
two ways it saw: recording every testcase of every run (ledger growth, and display names that cannot be matched to
source), and taking an earlier run as the baseline (a subset run before the edit reads as new tests after it). Nothing
ran the baseline, and a run inside settlement would sit in the SubagentStop budget under the State File lock.

The engine already has every piece a baseline run needs: `helper run-tests`, whose receipt is the trusted channel from
an engine run into the Evidence Ledger; the isolated workspace Owner Verification and the Task Mutation Check run in
(`withMutationWorkspace`), which differs from the real workspace in exactly one rewritten file; and `ownerAtBase`, which
reads a file at a revision.

## Options Considered
1. **Run the baseline at settlement.** Cons: a build inside the stop budget and under the State File lock, for every
   settlement.
2. **Run the baseline in the stop checks.** Cons: they fail open, share the 300 s budget, and nothing they observe may
   reach settlement (INV-3 of `stop-checks.ts`).
3. **A separate helper the agent runs once.** Cons: the baseline and the current run happen at different times over
   different bytes of every other file, and an agent that forgets it loses the comparison.
4. **Pair the baseline with the engine run that passes the file (chosen).**

## Decision
**When `helper run-tests` passes a test file that the one executing Task declaring it modified since its `start_sha`,
and that Task owes new tests, the helper runs that file again at its `start_sha` bytes in an isolated worktree, and the
receipt records the testcase identities of both runs. Settlement compares them.**

- **The baseline arm.** `baselineArmPlan` (`engine/src/core/baseline-arm.ts`) names the files that get one: the file
  is declared by exactly one Task holding an implementation attempt, that Task's Verification Policy requires new tests
  and it records a `start_sha`. The helper (`engine/src/handlers/helpers/run-tests.ts`) runs one only for a file the run
  it just made passed (`armsTheRunPassed`, by the rule `passingTestFilesRun` applies, ADR-0106), that exists at the
  `start_sha`, and whose bytes changed. The arm is the frozen `affectedRunner` over that one file, at the runner's own
  timeout, in `withMutationWorkspace` with the file rewritten to its baseline bytes, so the two arms differ in that file
  only. It runs after the runner lock is released and writes its report inside its own worktree. A red run, a created
  file and a Task that owes no new tests pay for nothing; an arm that cannot run is recorded `run-failed`.
- **Identities.** One projection of the bytes each arm's runner wrote (`reportedTestcases`, `armObservationOf` in
  `engine/src/core/baseline-arm.ts`): a JUnit entry of kind `test` is its classname, `#` and its name, the
  classname made relative to the arm's root when absolute; a Vitest JSON assertion is its `fullName`. Each reaches the
  file only through `attributeReportedFile`. A name over 200 characters is bounded with a digest of the whole name
  (`testcaseIdentity`, on the helper's side; `testcase-comparison.ts`, which the Guarded Skill Machine's reducer
  imports, only re-reads a recorded identity and hashes nothing).
- **The fact.** The receipt (schema 2) and the `engine-run` TestRun fact carry `testcases`: per compared file, the
  revision and each arm as `observed` (its identities and outcomes) or `unobserved` with a reason (`run-failed`,
  `not-collected`, `not-attributed`, `identities-unreported`, `over-budget`). At most 1000 identities per arm. Nothing
  else of any run is recorded, and the field on an `agent-command` line is dropped.
- **The rule.** `compareArms`: `newRan` is the identities the current arm ran beyond their count in the baseline arm,
  `growth` the change in the file's testcase count, and the run credits `min(|newRan|, growth)`. A new testcase grows
  the count; a renamed or replaced one, a parameter row's shifted display index and a test enabled after the baseline do
  not; a skipped one never ran.
- **The decision.** `decideNewTestEvidence` takes the Task's `start_sha` and the files the diff modified
  (`modifiedDiffFiles`, the brand `ModifiedFile`). For each, the first run `passingTestFilesRuns` finds passing it after
  the epoch's last write to it, and that carries a comparison for it, decides: credited at least one, the run observed
  new tests; none, the run refuted them. A file a run decided, created or modified, is judged by the run alone: its
  added lines leave the source-text count. Every other modified file falls back to source text, with a typed reason
  (`ModifiedFileFallback`): `no-trusted-passing-run` (which covers an unattributable runner, such as pytest naming a test
  class by its dotted classname), `no-baseline-arm`, `no-baseline-revision`, `baseline-revision-mismatch` or
  `arm-unobserved`. A verdict that observes nothing names each refuted file and each fallback but the first, which
  every modified source file has. The stub guard is unchanged.

## Consequences
- A test added to an existing file counts when the runner executed it, whatever declared it; a declaration-looking line
  the runner never executed does not.
- Settlement runs nothing. The cost is one isolated runner execution per compared file, on a green engine run of a Task
  that owes new tests, paid inside the agent's own tool call: such a call takes up to twice the runner's timeout plus a
  worktree checkout (for a JVM project, a full build).
- Identities are compared only between two runs of one runner over one file in one invocation, never against source
  and never against an earlier run, so a subset run before the edit plays no part.
- A replaced test (one deleted, one written) is not credited by the run; the verdict says the count did not grow.
- A baseline file that no longer collects against the current code (a changed API) leaves the arm `not-collected`, and
  the file falls back to source text.
- A graph without `helper run-tests`, and an agent's own commands, keep the source-text rule, now named as a fallback.
