# ADR-0218: A security run is complete only on its critic's current answer

## Status
Accepted (2026-12-29). Part of loom#332. Amends
[ADR-0203](ADR-0203-security-ledger-entries-name-only-what-exists.md). Extends
[ADR-0131](ADR-0131-advisory-and-spec-decisions-are-typed-records-that-close-only-on-what-they-name.md), whose closed
reasons a waiver uses too, and follows
[ADR-0214](ADR-0214-a-request-states-the-format-of-the-answer-the-engine-parses.md).

## Context
A coverage critic judges whether the hunters walked what the ledger says they walked. Its answer was merged into the
ledger and then forgotten, so the run could not say what the critic had said, or that there was one:

- `stop` could be left out, and was read as `false`.
- `stop: true` was accepted beside reassigned units, and `stop: false` beside no named work.
- A run no critic had judged was `complete` as soon as its units settled. So was one whose critic said that work
  remained without naming any.
- The report printed "Final coverage critic: not run" for every run, because nothing filled the field.

## Options Considered
1. **Keep the last answer in its own document, and derive its worth against the ledger (chosen).**
   - Pros: the ledger's bytes do not change, so ballots bound to its digest stay valid. A missing document is a fact
     with a name.
   - Cons: one more document in the run directory, written with the ledger in a fixed order.
2. **Keep it in `ledger.json`.** Rejected: ballots are bound to the digest of the ledger, and the vendored validator
   reads it as a list of units.
3. **Keep it in `run.json`.** Rejected: `run.json` is written by `start` and `publish` only, and is their commit point.
4. **Only require `stop`.** Rejected: a run whose critic was never spawned would still be `complete`.

## Decision
- **The answer is one of two** (`parseCriticResult`). `stop` is required. `no-work-remains` names no unit in
  `missingUnits` or `reassignIds`; `work-remains` names at least one. Every other combination is refused. The critic's
  spawn states the rule.
- **The record.** `merge-critic` writes `critic.json`: the answer, the units it named, and each hunt it judged (a unit
  id and its wave). A proposal for a cell the ledger already holds stays named. The record is written before the ledger.
  If the second write fails, the same merge can be repeated. Until then a unit the critic sent back or newly proposed,
  and an exclusion it confirmed, still hold the run open. A lead it resolved holds nothing open: the ledger only still
  lists it as unresolved.
- **The standing** (`core/security-critic-standing.ts`) is one pure function of the record and the ledger:

  | Standing | When | Effect |
  |---|---|---|
  | `never-merged` | the run holds no record | blocks `publish` |
  | `outdated` | a hunt settled that the last answer did not judge | blocks `publish` |
  | `work-remains` | the last answer named work | blocks until every named unit is `deferred`, then `incomplete` |
  | `no-work-remains` | the last answer named none, and judged every hunt | `complete`, or `incomplete` over a deferral |
  | `waived` | `waive-critic` | always `incomplete` |

  A deferral does not make an answer outdated: it adds no evidence to judge. The rules for the ledger's own gaps are
  unchanged, and apply as well.
- **The waiver.** `waive-critic --cause <token> --reason <text>` records that no critic will judge the coverage. The
  cause is one of the closed incomplete reasons, and becomes the run's reason. The report names the waiver and its
  reason. A critic's answer merged later replaces the waiver.
- **One projection.** `status`, `findings`, `publish` and the report read the same standing. A blocker names both ways
  on: `merge-critic` and `waive-critic`.

## Consequences
- An open run from before this record is `never-merged`. It is blocked until a critic's answer is merged or the critic
  is waived. A published run keeps its status and says that no answer was merged. Publishing it again is refused.
- Every published run now needs a critic's answer or a waiver, also when all its units were seeded as deferred. `start`
  records such a run as `in_progress`.
- After a critic names work and the work is hunted, a critic has to judge the run again.
- `start` refuses a directory that holds a `critic.json` and no `run.json` unless `--force` clears it. The old answer
  could otherwise count for the new run, because its units have the same ids.
- **Limit.** The record proves that an answer was merged, not that a critic was spawned. The parent could write the
  answer itself. Closing that needs an engine-issued critic whose answer the harness captures, as
  [ADR-0067](ADR-0067-security-ballots-are-bound-to-issued-verifier-spawns.md) does for ballots. That is later work.
- The rules are in the core that every harness calls, so Claude Code, Pi and agy behave the same.
