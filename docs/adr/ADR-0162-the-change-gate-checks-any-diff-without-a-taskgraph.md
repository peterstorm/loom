# ADR-0162: The Change Gate checks any diff, without a TaskGraph

## Status
Accepted (2026-12-21). First slice of loom#420. Amended by ADR-0163, which makes a remediation require the gate, by
ADR-0165, which makes a pull request require it, and by ADR-0208, which asks a mutated file's own tests before the
whole affected run.

## Context
Loom's implementation checks (red-then-green, changed-line mutation, owner verification) run at the stop of a Task in
a TaskGraph. A change made outside `/loom` meets none of them. That includes this repository's own pull requests and
every `/review-and-fix` round with no surviving critical, where the engine runs no check on the fix. Reviewers then
find what a check could have named: about 20% of the advisory rows in this repository's remediation plans since
2026-11-18 are missing or weak tests, and loom#412 traced 73% of one round's advisories to lines the previous round's
fixes wrote.

## Options Considered
1. **Require `/loom` for every change.** The gates exist there. The ceremony costs more than most changes, and a fix
   round is not a feature.
2. **Tell the agent to run the checks.** The review-and-fix skill does. Nothing records whether it happened, or over
   which bytes.
3. **One engine run over the diff.** Chosen. It needs a base commit and the working tree, and nothing else.

## Decision
`helper change-check [--base <ref>] [--fix]` runs the **Change Gate** over everything that differs from the base,
committed or not. The base is the merge base of HEAD and the named ref, or the main branch. Five steps run in order:

| Step | Passes when |
|---|---|
| `lint` | every changed file is clean at the full tier |
| `typecheck` | every TypeScript project that compiles a changed file compiles whole |
| `affected-tests` | the manifest's `affectedRunner` passes over the changed source and tests |
| `mutation` | no selected mutant of a changed implementation line survives (the Task mutation check's own run) |
| `fix-proof` | with `--fix`: a changed test fails once the changed implementation is taken back to the base |

- **Four answers.** A step passed, failed, was not owed, or was undecided, and the last two carry their reason. An
  undecided step never counts as a pass: the gate exits 0 only when every owed step passed, 2 when one failed and 1
  when one could not decide.
- **The whole project compiles, not only the changed files.** loom#420 proposed errors in changed files. Changing a
  type breaks its callers, which are usually unchanged, so that rule would miss the common failure. The cost is that a
  project that does not compile at its base cannot pass.
- **No answer is not a pass.** Three cases looked like one and are undecided or run wider instead. A `tsconfig.json` that
  does not compile the changed file proves nothing about it, so `tsc` is asked which project does, and a file none
  compiles is undecided. A runner that exits as failed while every reported test passed is undecided. A deleted module
  cannot be handed to a runner, so every test beneath the runner's cwd runs; that is slow, and a deletion is rare.
- **A fix proof needs an assertion.** Changed tests that only fail to load against the base, or that hang, asserted
  nothing, so the step is undecided.
- **Isolation.** Test steps run in a detached worktree holding the working tree's bytes. They write no report in the
  repository and need no runner lock. A run may take 45 minutes: the manifest's own limit fits the stop hook's budget.
  (Amended 2026-12-28, from 30: a change that affects most tests normally takes 20 to 27 minutes in CI, and three such
  runs were cut off at 30, with no answer.)
- **The receipt.** Each run leaves one JSON receipt with the base, a digest of the base and every changed file's
  bytes, and each step's verdict and duration. A change edited while the gate ran gets no receipt. Receipts live under
  `$XDG_STATE_HOME/loom/change-gate`, outside the repository, because a file inside it would be part of the next diff.
  They are kept, since they are how a step that never catches anything is found and removed.

## Consequences
- The strongest checks reach code that no Task wrote.
- This slice requires the gate nowhere. The later slices of loom#420 do: a remediation (ADR-0163) and every pull
  request (ADR-0165).
- The receipt is not proof against an agent that wants to forge one: it is a file. A slice that depends on the answer
  must have the engine run the gate itself.
- There is no waiver for an equivalent mutant, so one fails the `mutation` step. A slice that blocks on the gate has
  to settle that first.
- A mutant run keeps its 60 s limit. A mutated file that most of the tests import cannot be judged in that time, so
  its step stays undecided. A blocking slice needs a cheaper order first, such as the changed tests before every related
  one.
- At most 8 mutants are run for the whole change, as for a Task. A large change is sampled thinly.
- A project with no `affectedRunner` gets lint and typecheck only, and the report says why.
