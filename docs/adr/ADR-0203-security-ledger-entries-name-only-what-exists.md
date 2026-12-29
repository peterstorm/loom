# ADR-0203: Security ledger entries name only what exists

## Status
Accepted (2026-12-27). Closes loom#334. Amends
[ADR-0066](ADR-0066-security-audit-is-a-registered-program.md).
Amended by [ADR-0218](ADR-0218-a-security-run-is-complete-only-on-its-critics-current-answer.md): settled coverage is
complete only on the critic's current answer, so an open run is judged by its ledger and its critic's standing.

## Context
A security audit claims coverage from its ledger. The engine checked the ledger's own shape, but not whether the
things an entry names exist:

- A unit could cite a fingerprint nobody filed, and a filed record could belong to no unit. The report then printed
  its boundary as `unmapped`.
- An attack class and a lens block were free text. A misspelled class made a second cell for the same class. A
  misspelled block gave the hunter a brief with no lens behind it.
- A stack signal left out of the `start` payload counted as absent. A lens could go unselected because someone forgot
  a key.
- A cell seeded `not_applicable` with any sentence counted as settled, so a run could be complete over cells nobody
  hunted.

## Options Considered
For the `not_applicable` cell:

1. **It stays a gap until the coverage critic confirms it (chosen).**
   - Pros: a second agent, which did not seed the cell, has to agree. The ledger and the report show that the cell was
     never hunted, and who agreed.
   - Cons: a run with exclusions needs a critic, or a deferral, before it can publish.
2. **A typed exclusion reason.** Rejected: a token is as cheap to write as a sentence. The cell would still settle on
   the word of whoever seeded it, and the report would show a tidier reason for the same unchecked claim.

For the lens index: reading the headings from disk at `start` was rejected. The core is pure, and the classes could
not be types. The written table is held to the vendored documents by a test.

## Decision
- **Lens references** (`core/security-lens-index.ts`). An attack class is one a vendored lens defines: an entry of
  `ATTACK-CLASSES.md` or a class section of a companion lens. A block is `<lens>#<class>`, the class spelled as the
  heading without its `subagent_type` note, lowercased and hyphenated. A unit's ordinary block comes from
  `ATTACK-CLASSES.md`, a selected companion block from another lens, and an exclusion may name any. `start` and
  `merge-critic` refuse every other text and list what the field takes.
- **Signals.** `signals` and every key in it are required. A missing key is named, with the value to write when the
  signal is absent. `start` reports the defects of the signals and of the units together.
- **Submit** (`core/security-submission.ts`). Before anything is settled or written, fingerprints and units are checked
  in both directions, and every mismatch is reported at once:
  - a fingerprint a unit cites must be a record the run holds once the submit is filed;
  - a filed `confirmed` or `needs_validation` record must be cited by a unit of this submit or by one that filed it
    earlier;
  - a filed `rejected` record must arrive with at least one unit result. A `covered` unit cites nothing, so the record
    cannot be tied to it more closely.

  When consolidation absorbs a record into one the run keeps, a citation of the absorbed fingerprint is stored as the
  kept one. The report names the boundary of every unit that filed a record.
- **Exclusions.** A `not_applicable` unit holds `exclusion_confirmed_wave` once a critic confirmed it. Until then it
  awaits a decision, so the run is `in_progress` and `publish` names it. There are three ways on:
  - the critic lists it in `confirmedExclusions`, a required list of its document;
  - the critic lists it in `reassignIds`, and it is planned and hunted. There is no attempt to archive, so its reason
    is optional;
  - `defer --unit` records it as a gap with a cause, for a run with no budget left for the critic.

  In the last two the unit keeps a `former_exclusion`: what its seeder said, which critic had agreed, and why a critic
  sent it to a hunter. A reassignment reason the ledger could record nowhere is refused, not dropped.

  The report lists every unit that ended without a hunt result, with its reason: a `not_applicable` one with the
  critic's answer, a deferred one with the number of earlier attempts that hunted it.
- **Excluded blocks.** `start` and `merge-critic` refuse a new unit that excludes its own ordinary block. A stored
  ledger is not held to this, and upstream does not check it either.
- **Published runs** (`core/security-run-report.ts`). One projection decides what a run reports of itself, for
  `status`, `findings` and `publish`. An open run is judged by its ledger and told what to do, also when the one thing
  missing is a deferred unit's cause: `status` calls a run ready only if `publish` accepts its coverage. A published run reports
  what it committed, and is told facts only, because every operation that could act on them refuses it.

## Consequences
- **Stored ledgers still read.** `parseLedger` does not apply the lens index. What an old entry becomes:
  - An unknown attack class or block keeps its text. It can be assigned, settled and published. Only a new seed or
    proposal is refused.
  - A record no unit cites still prints `unmapped`. Filing it again is refused unless a unit of that submit cites it.
  - A `not_applicable` unit has no confirmation, so an open run is `in_progress` until one of the three ways above is
    taken. A run that was already published keeps its records and its recorded status, and says that nobody confirmed
    the exclusion. Publishing it a second time is refused.
  - A unit that excludes its own ordinary block keeps both entries, and is hunted under that block.
- A result that only files findings is refused, unless a unit already cites them. A late finding needs its unit
  reassigned and hunted again.
- A critic's document without `confirmedExclusions` is refused. An empty list says that it confirmed none.
- `out_of_scope` still settles on a sentence. It is the operator's choice of what to audit, not a claim about the
  target, and the report lists it.
- The engine checks that a named thing exists, not that the choice was right. What a hunter read is loom#333.
- The rules are in the core that both harnesses call, so Claude Code and Pi behave the same.
