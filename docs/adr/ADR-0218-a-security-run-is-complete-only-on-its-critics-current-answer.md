# ADR-0218: A security run is complete only on its critic's current answer

## Status
Accepted (2026-12-29). Part of loom#332. Amends
[ADR-0067](ADR-0067-security-ballots-are-bound-to-issued-verifier-spawns.md) D6, the operations a subagent may run, and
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
- **The answer states its brief.** The hunts a critic judged are those it was given, not those the ledger holds when its
  answer arrives. `critic-brief` prints what the critic is spawned with: the run, each hunt to judge, and an id derived
  from the run and every hunted unit whole. The critic copies the id into `brief`. `merge-critic` derives the id again
  from the ledger it reads and refuses an answer that states another one, before it writes anything. So a hunt that
  settles between the spawn and the merge is never recorded as judged. An assignment or a deferral leaves the id as it
  is. The refusal does not print the current id.

  The engine makes the comparison, so the critic is trusted with nothing but copying a short token. These forms were
  rejected:
  - A list of judged hunts in the answer: it is the critic's own claim, and an incomplete or invented list is no better
    than the ledger's.
  - The ledger's digest: an assignment or a deferral would refuse a good answer, and 64 characters invite a wrong copy.
  - An id the parent passes as a flag: it says what the parent printed, not what this answer is about.
  - A stored brief: a new document and a new write order, for a value the ledger already determines.
- **The record.** `merge-critic` writes `critic.json`: the answer, the units it named, and each hunt it judged (a unit
  id and its wave). A proposal for a cell the ledger already holds stays named. The record is written before the ledger.
  If the second write fails, the refusal says that the answer is recorded and that the same merge must be run again; the
  ledger did not change, so the brief still matches. Until then a unit the critic sent back or newly proposed,
  and an exclusion it confirmed, still hold the run open. A lead it resolved holds nothing open: the ledger only still
  lists it as unresolved.
- **The standing** (`core/security-critic-standing.ts`) is one pure function of the record and the ledger:

  | Standing | When | Effect |
  |---|---|---|
  | `never-merged` | the run holds no record | blocks `publish` |
  | `outdated` | a hunt settled that the last answer did not judge | blocks `publish` |
  | `work-open` | the last answer named work, and a named unit is not `deferred` with a cause | blocks `publish` |
  | `work-deferred` | the last answer named work, and every named unit is `deferred` with a cause | `incomplete` |
  | `no-work-remains` | the last answer named none, and judged every hunt | `complete`, or `incomplete` over a deferral |
  | `waived` | `waive-critic` | always `incomplete` |

  A deferral does not make an answer outdated: it adds no evidence to judge. The rules for the ledger's own gaps are
  unchanged, and apply as well.
- **The waiver.** `waive-critic --cause <token> --reason <text>` records that no critic will judge the coverage. The
  cause is one of the closed incomplete reasons, and becomes the run's reason. The report names the waiver and its
  reason. A waiver over an answer that named work keeps the named units, also through a second waiver, and its output,
  `status` and the report show them. So a waiver never hides that a critic had asked for work. A critic's answer merged
  later replaces the waiver.
- **One projection.** `start`, `status`, `findings`, `publish` and the report read the same state (`runStateOf`): what
  holds the run back, or the status it can be published with. A blocker names both ways on: `merge-critic` and
  `waive-critic`.

## Consequences
- An open run from before this record is `never-merged`. It is blocked until a critic's answer is merged or the critic
  is waived. A published run keeps its status and says that no answer was merged. Publishing it again is refused.
- Every published run now needs a critic's answer or a waiver, also when all its units were seeded as deferred. `start`
  records such a run as `in_progress`.
- After a critic names work and the work is hunted, a critic has to judge the run again.
- A proposed cell the ledger already holds adds no unit. When the ledger holds that unit and `defer` cannot take it
  (it is neither planned, an unconfirmed exclusion, nor deferred without a cause), only hunting it where it is in
  flight, a new answer or a waiver clears it.
- A hunt submitted while a critic works costs that critic's answer. The parent submits nothing until it is merged.
- `start` refuses a directory that holds a `critic.json` and no `run.json` unless `--force` clears it. The old answer
  could otherwise count for the new run, because its units have the same ids.
- **Limit.** The record proves that an answer to the brief of these hunts was merged, not that a critic was spawned or
  read them. The parent could print the brief and write the answer itself. The hunts it judges have the same limit: the
  parent hands each hunter's answer to `submit`, and the engine checks its form, its references and the receipts of its
  local checks, not that a hunter gave it. Only a verifier's ballot comes from a spawn the engine issued
  ([ADR-0067](ADR-0067-security-ballots-are-bound-to-issued-verifier-spawns.md)). `complete` rests on both answers, so
  closing this needs both to be answers to issued requests that the harness captures, as ballots are. That is later
  work: the critic first, then the hunters.
- The rules are in the core that every harness calls, so Claude Code, Pi and agy behave the same.
