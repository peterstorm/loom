# ADR-0173: A later Fix Round keeps its change small

## Status
Accepted (2026-12-24). Second part of loom#425, after [ADR-0166](ADR-0166-a-branch-is-reviewed-when-its-present-bytes-were-read.md).
Amends [ADR-0157](ADR-0157-fix-rounds-stop-at-the-noise-floor.md) (the advisory default while a critical survives, and what a
round's report counts), [ADR-0160](ADR-0160-the-disposition-records-its-fix-round.md) (a stored report has two schema versions)
and [ADR-0161](ADR-0161-the-convergence-report-carries-its-weak-evidence.md) (new recommendation and stop reason).

## Context
The convergence report measured advisories only. Four things were wrong with that:

- **A critical a fix caused looked like any other.** At least three earlier fix rounds introduced criticals that the next
  round found, and the report did not say so.
- **One surviving critical brought every advisory back.** A later round deferred its advisories by default only when no
  critical survived. So the round with the most dangerous repair to make was also the one told to accept advisories on merit.
- **A Fix Review distorted the trend.** It asks for criticals alone, so it reports about no advisories. The report compared
  the next full round with it: ten advisories after a Fix Review were `rising from 0` and stopped the branch at the Noise Floor.
- **An amended commit could block an honest first round.** Once Git pruned the head a review read, the engine refused the
  disposition as another repository's, and said on `resume` that a review on record had not been recorded.

## Options Considered
1. **Defer advisories in later rounds in the skill only.** ADR-0160 already moved that default into the engine, because a
   skill's default drifts.
2. **Leave Fix Reviews out of a report's rounds.** The trend would be right, but a critical found by a Fix Review starts the
   next Fix Round, and its disposition must end with that review.
3. **Give the Fix Review its own kind of round, and trace criticals as advisories are traced.** Chosen.

## Decision
- **Criticals are traced.** Each later round counts who wrote the line of each surviving critical its own roster found:
  `selfInflicted`, `earlier` or `untraceable`, by the rules advisories are traced by. `inherited` counts those a successor
  carries on from an earlier review. Their sum is the round's surviving criticals.
- **Every later round defers its advisories.** Also while a critical survives. Accepting one takes the operator's quoted
  instruction, as before. A first round still triages on merit.
- **A Fix Review is a `fix-review` round.** It has no trend and no share, and the next round's trend is taken against the
  latest round before it that was no Fix Review. Its `self-inflicted` lines are counted from that round's head too, so the
  lines a Fix Review read for criticals are still a fix's lines when a full roster first reads them.
- **The report says when the work is done.** A Fix Review with no surviving critical recommends `stop-fix-reviewed`. A later
  round with no critical and no advisories stops with the reason `no-advisories`, where it used to continue because its
  advisories "could not be traced".
- **Schema 2, with schema 1 still read.** New reports are `schemaVersion: 2`. A published disposition holding a schema 1
  report is rebuilt by schema 1's rules, so it reads back as it was published. No review is newly reported in schema 1, but a
  correction keeps the report of the revision it corrects (ADR-0160), its default included.
- **A pruned head is not another repository.** The ledger records a review only while its head is held. So when the head is
  gone and the ledger has the review, this is the repository, and the record is kept. A Git fault proves nothing and refuses. A first round over such a review is
  checked against the branch checked out now. If an earlier round is on it, the refusal asks for a new review, because a
  later round's lines can only be traced at its own head.

## Consequences
- A round that repairs a critical does only that, unless the operator says otherwise.
- `self-inflicted` says that the previous fixes last wrote the line, not that they caused the defect. A fix that breaks code
  elsewhere, which it did not touch, counts as `earlier`.
- When the Run Directories before a Fix Review are gone, it can only be declared as the first round. The next round is then
  measured against its few advisories, and may be told to stop too early.
- An engine from before this decision cannot read a disposition holding a schema 2 report.
- After history is rewritten, the branch that is checked out answers for the lost commit. On another branch the check for
  earlier rounds looks at the wrong commits, so an earlier round can be missed. The round stays a declared claim (ADR-0160).
- The ledger belongs to one local repository. A second clone has none of its records and still accepts a first round that
  the original refuses. Sharing it would need a store outside the machine, and nothing here needs one.
