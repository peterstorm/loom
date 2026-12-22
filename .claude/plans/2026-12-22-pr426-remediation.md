# PR #426 remediation, Fix Round 1

- Branch: `feat/425-fix-review`
- Scope: the PR diff against `origin/main` at `a909e449` (33 files, review kind `all`)
- Review Run Directory: `.claude/reviews/review-and-fix-runs/run.a425-r1-review`
  (result digest `be942e509435253103748fc0ea3b75d02449e0940b16a70371ba6de2188fc767`)
- Policy publication: `.claude/reviews/review-and-fix-runs/run.a425-r1-policy`, run `run.a425-r1-policy`,
  dispositionDigest `d8d418b46ddb76743804bef50b3f82f5ed3ad068eff2737024317b43677ea331`
- Fix Round: first on this branch (triage on merit). The next round names this policy publication in `round.previous`.

## Criticals

5 surviving, 0 refuted.  All statements here are DECLARED;
the engine observes only the check `project:branch-review-repair`.

### `group.critical-per-file`

- Findings, all repaired: `silent-failure-hunter-2`, `type-design-analyzer-1`, `architecture-tech-lead-1`
- Root cause: A record held only how many criticals survived, so a review that named another answered all of them, including one in a file its scope never contained.
- Invariant: A critical is answered only by a review that had its file in view, or by a successor, which assesses every critical it inherits. A record names the file of each surviving critical, and a Fix Review reads each one.
- Historical RED: The core test "leaves a critical standing when the Fix Review that names its review never had its file in view" fails on the reviewed code, which answers reviewed.
- Siblings:
  - `engine/src/core/branch-review.ts`: repaired. The judgment works per critical. A critical in a file the branch no longer changes is no longer dropped, and only the latest reading of a file vouches for it, so an undone repair is unread.
  - `engine/src/handlers/helpers/programs/branch-review-record.ts`: repaired. The record is projected from the same rows as the criticals the lens quotes.
  - `engine/src/handlers/helpers/programs/fix-review-start.ts`: repaired. Each answered critical adds its file to the scope, shown whole when the change left it alone.
  - `engine/src/orchestration/branch-review-ledger.ts`: repaired. Records are numbered, so a critical whose reviewed head was rewritten away stands until a later review clears those bytes.
  - `engine/src/handlers/helpers/programs/standalone.ts`: repaired. A named file the change left alone is shown whole, so a review that lists it as read was obliged to read it.
  - `engine/src/core/fix-review.ts`: repaired. The lens asks about each critical in the present code, its file changed or not.

### `group.no-branch-point-is-undecided`

- Findings, all repaired: `silent-failure-hunter-1`
- Root cause: Without a main branch to compare with, the derived change held no committed paths, and an empty change read as nothing to review.
- Invariant: When the branch point cannot be found the answer is undecided and names the references tried; it is never reviewed or unchanged.
- Historical RED: The integration test "cannot judge a branch that shares no known history with a main branch" fails on the reviewed code, which exits 0.
- Siblings:
  - `engine/src/handlers/helpers/programs/branch-review-judgment.ts`: repaired. One observation of the branch serves the answer and the Fix Review start; it refuses without a base.
  - `engine/src/handlers/helpers/programs/fix-review-start.ts`: repaired. It takes that observation, so the same absence refuses the start.
  - `engine/src/handlers/helpers/programs/changed-paths.ts`: repaired. An ordinary review start keeps its behaviour without a base. The change since a reviewed head keeps a file whose branch version a merge replaced with main's.

### `group.branch-point-reviews`

- Findings, all repaired: `code-reviewer-1`
- Root cause: A review whose head is the branch point was taken for a review of this branch, although every branch cut there shares that commit.
- Invariant: A review at the branch point counts for anything only while the change holds bytes it read, in the judgment and in the start.
- Historical RED: The core test "does not let a review of other work at the branch point stand in for the first full review" fails on the reviewed code, which asks for a Fix Review.
- Siblings:
  - `engine/src/core/branch-review.ts`: repaired. isOfThisChange filters every review before standing criticals, vouching and the next review are computed.
  - `engine/src/handlers/helpers/programs/fix-review-start.ts`: repaired. The start refuses to answer such a review.

## Advisory dispositions (DECLARED)

| Finding | Decision | Reason |
| --- | --- | --- |
| code-reviewer-2 | accepted | The claim holds on the reviewed code, and the fix is inside this change. |
| code-reviewer-3 | accepted | The claim holds on the reviewed code, and the fix is inside this change. |
| code-reviewer-4 | accepted | The claim holds on the reviewed code, and the fix is inside this change. |
| code-reviewer-5 | accepted | The claim holds on the reviewed code, and the fix is inside this change. |
| silent-failure-hunter-3 | accepted | The claim holds: a Git fault inside a repository must not read as 'no earlier round'. |
| pr-test-analyzer-1 | accepted | The behaviour is documented and nothing pins it; the test is cheap. |
| pr-test-analyzer-2 | accepted | The behaviour is documented and nothing pins it; the test is cheap. |
| pr-test-analyzer-3 | accepted | The behaviour is documented and nothing pins it; the test is cheap. |
| pr-test-analyzer-4 | accepted | The behaviour is documented and nothing pins it; the test is cheap. |
| pr-test-analyzer-5 | accepted | The behaviour is documented and nothing pins it; the test is cheap. |
| pr-test-analyzer-6 | accepted | The behaviour is documented and nothing pins it; the test is cheap. |
| pr-test-analyzer-7 | accepted | The behaviour is documented and nothing pins it; the test is cheap. |
| pr-test-analyzer-8 | accepted | The behaviour is documented and nothing pins it; the test is cheap. |
| pr-test-analyzer-9 | accepted | The behaviour is documented and nothing pins it; the test is cheap. |
| type-design-analyzer-2 | accepted | The type can carry the rule, and every caller is inside this change. |
| type-design-analyzer-3 | accepted | The type can carry the rule, and every caller is inside this change. |
| type-design-analyzer-4 | accepted | The type can carry the rule, and every caller is inside this change. |
| type-design-analyzer-5 | deferred | The symlink arm is real, but the bare digest-or-null is the shape the stored lineage snapshot and the frozen diff use too; changing it means changing those contracts. This round documents that a changed symlink cannot be reviewed (a review refuses to start on one already). |
| comment-analyzer-1 | accepted | The text says something the code does not do; corrected against the repaired rule. |
| comment-analyzer-2 | accepted | The text says something the code does not do; corrected against the repaired rule. |
| comment-analyzer-3 | accepted | The text says something the code does not do; corrected against the repaired rule. |
| comment-analyzer-4 | accepted | The text says something the code does not do; corrected against the repaired rule. |
| comment-analyzer-5 | accepted | The text says something the code does not do; corrected against the repaired rule. |
| comment-analyzer-6 | accepted | The text says something the code does not do; corrected against the repaired rule. |
| comment-analyzer-7 | accepted | The text says something the code does not do; corrected against the repaired rule. |
| comment-analyzer-8 | accepted | The text says something the code does not do; corrected against the repaired rule. |
| comment-analyzer-9 | accepted | The text says something the code does not do; corrected against the repaired rule. |
| comment-analyzer-10 | accepted | The text says something the code does not do; corrected against the repaired rule. |
| comment-analyzer-11 | accepted | The text says something the code does not do; corrected against the repaired rule. |
| comment-analyzer-12 | accepted | The text says something the code does not do; corrected against the repaired rule. |
| architecture-tech-lead-2 | accepted | The claim holds on the reviewed code, and the fix is inside this change. |
| architecture-tech-lead-3 | accepted | The claim holds on the reviewed code, and the fix is inside this change. |
| architecture-tech-lead-4 | accepted | The claim holds on the reviewed code, and the fix is inside this change. |
| architecture-tech-lead-5 | accepted | The claim holds on the reviewed code, and the fix is inside this change. |
| architecture-tech-lead-6 | deferred | One owner of path identity would replace the snapshot, the frozen diff and the task-file observation together, which reaches well past this change. This round documents the symlink case that motivates it. |
| architecture-tech-lead-7 | accepted | The claim holds on the reviewed code, and the fix is inside this change. |
| code-simplifier-1 | accepted | Every caller is inside this change, and the result is smaller with the same behaviour or fixes the noted fault. |
| code-simplifier-2 | accepted | Every caller is inside this change, and the result is smaller with the same behaviour or fixes the noted fault. |
| code-simplifier-3 | accepted | Every caller is inside this change, and the result is smaller with the same behaviour or fixes the noted fault. |
| code-simplifier-4 | accepted | Every caller is inside this change, and the result is smaller with the same behaviour or fixes the noted fault. |
| code-simplifier-5 | accepted | Every caller is inside this change, and the result is smaller with the same behaviour or fixes the noted fault. |
| code-simplifier-6 | accepted | Every caller is inside this change, and the result is smaller with the same behaviour or fixes the noted fault. |
| code-simplifier-7 | accepted | Every caller is inside this change, and the result is smaller with the same behaviour or fixes the noted fault. |

## Independent review of these repairs

An agent that did not write them read the repairs five times and ran real histories against
them. It is not a Loom review: the installed engine has no `fix` kind yet. Repaired from it,
each with a test:

- An undone repair read as reviewed: reverted, discarded before it was committed, or replaced by main's version in a merge.
- A critical vanished when its reviewed commit was amended away.
- A review of named files listed an unchanged one as read without obliging anyone to read it.
- The answer asked for a Fix Review that `start` refuses, in four states.

The limits it left are in `docs/standalone-review.md`.

## Mutation

The gate's mutation step ran out of time on `branch-review-record.ts`: its affected tests take
longer than the step's limit for one run. So each changed source file was mutated alone, by the
same runner and the same eight-mutant sample, against the tests written for it. That found
thirteen survivors. Eleven are now killed, by new tests or by removing the redundant code. The
last two are one check (`branch-review-judgment.ts`, a path the branch still changes is never undone), which only saves
work: `undone` is read for no such path.

## Validation

- `cd engine && npm run typecheck && npm run lint`
- `helper change-check --base HEAD --fix`
- the three unit slices: `LOOM_VERIFY_SLICE=unit:N/3 npm run verify`
- `bun ../scripts/smoke-orchestration-facades.ts`
