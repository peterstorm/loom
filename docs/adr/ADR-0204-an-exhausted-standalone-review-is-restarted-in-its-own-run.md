# ADR-0204: An exhausted standalone review is restarted in its own run

## Status
Accepted (2026-12-27). Closes loom#350. The standalone exception to ADR-0089, which restarts a Wave Gate into a new run.

## Context
A reviewer whose attempt 2 is refused ends a standalone review. Every accepted review of it was lost, and the operator
started a new one. A verifier whose attempt 2 is refused left the run unable to go on, and nothing said what to do.

ADR-0089 solves this for a Wave Gate with a new run that carries the accepted slots, and rejects reissuing a slot inside
the run. For a standalone review the new run does not work:

- A successor's `lineageDigest` hashes the run id, and every answer must repeat it. In a new run no accepted answer of a
  successor would be admitted.
- The packets, the publication, the capture receipts, the observed reading and the answers are all bound to one Run
  Directory, and the result is proved again from them. Copying them would make up receipts of things the new run never
  saw (ADR-0010, ADR-0022).

## Options Considered
1. **A fresh slot in the same run (chosen).**
2. **A new run that carries the accepted slots, as ADR-0089.** Rejected for the reasons above.
3. **A third attempt for the exhausted slot.** Rejected: attempt 2 would no longer be final, and the packets, the
   captures and the retry rules all know two attempts.

ADR-0089 gave four reasons against reissuing inside the run. Here they do not hold:

| Reason in ADR-0089 | For a standalone review |
|---|---|
| It needs an ordinal in the slot's identity | True, but only in the fresh slot's. No stored id changes |
| It breaks exact batch classification | That classification belongs to the Wave Gate |
| It weakens "attempt 2 is final" | The engine still never issues a third attempt. Only an operator's command gives a fresh slot, as for a Wave Gate, and every one is recorded and shown |
| It cannot be combined with a carry per Task | A standalone review has no Tasks |

## Decision
- **The command** is `orchestration restart --runs-root <root> --run <run>`. For a standalone review it takes no
  `--new-run`, and refuses one with the reason. For a Wave Gate `--new-run` stays required.
- **What it does:** each exhausted reviewer or verifier gets a fresh slot with its own two attempts, and the run goes on.
  The scope, the roster of roles, the protocol, the inherited Findings and the lineage are the run's own, so they cannot
  differ. Accepted answers stay where they are and are not asked for again.
- **When it is refused:** when no slot is exhausted. The command first does what `resume` does, so an answer that came in
  since is judged before anything is given again. So a second call right after a restart gives no second fresh slot.
  Two calls at once are kept apart by ADR-0201.
- **Identity.** The fresh slot and both its requests have the ids of the replaced ones with `:restart-<n>` after them,
  `n` counting the restarts of that slot. Who got a fresh slot, and how often, is readable from the ids.
- **The record** is `artifacts/slot-restarts/<k>.json`, one immutable file per fresh slot, written before anything of the
  slot is issued. The registration never changes. The roster in force is the registered one with the recorded restarts
  put in place. A crash after the record is written is completed by the next `resume`.
- **How often.** An operator may restart again when the fresh slot is exhausted too, at most 16 times for one slot and 32
  times for one run.
- **What the fresh slot is told.** Its packet asks the same work on the same bytes. A fresh reviewer's request also says
  why each earlier attempt was refused, with the findings those attempts reported (ADR-0110). A fresh verifier's does
  not: a refused ballot holds no finding, and a verifier judges on its own.
- **What the result says.** `restarted_slots` names each restarted slot, its role, a verifier's lens and how often, and
  the summary says the same. A result without a restart has no such field. Findings of refused attempts that the final answer does not account
  for stay in the unanswered report.
- **A verifier whose attempt 2 is refused** now leaves the run blocked with the diagnostic `refutation-verifier-exhausted`,
  where `resume` failed before. Both blocked diagnostics name the command.

## Consequences
- The run keeps its id, so branch review counts it once, when it completes, and dispositions and remediation read it as
  any other.
- An older engine cannot read a restarted run: it finds requests its registered roster does not have.
- A run without a restart is stored and replayed byte for byte as before.
- A review whose bytes have changed since is not helped by a restart: it goes on judging what it froze.
