# ADR-0222: A contract review compares the types with the plan's lifecycles

## Status
Accepted (2026-12-29). Closes loom#250. Amends
[ADR-0170](ADR-0170-a-contract-is-reviewed-before-its-wave-gate.md): a revised contract may be reviewed too, and the lens
shows the plan's lifecycles. Amends
[ADR-0197](ADR-0197-a-revised-contract-judges-what-completed-waves-settled.md): a revision of a lifecycle's types owes a review.

## Context
A contract's types file may hold the states of a lifecycle the plan declares. A Contract Revision may change that file, and
the engine then checks two things: that the tests load, and that the code still conforms to the types. Neither knows the
lifecycle. In one run a revision corrected a state type, and a retry then led back to a state that no longer carried the
number of attempts. Every type was sound by itself. Only the transition table, read beside the types, shows the loss, and
no reviewer was given both. An implementer caught it, which cost a second revision and a reopened Task.

The contract review of ADR-0170 would have been the place. It did not show the table, and it refused a contract once frozen.

## Options Considered
1. **The plan names which contract holds a lifecycle's states, and a revision returns the machine's Task to revalidation.**
   - Cons: it adds plan grammar that existing plans lack. It reaches a machine Task only in the current Wave, and a claimant
     there is returned already; completed Waves stay closed (ADR-0197). The table names states and events but not the data a
     state carries, so the machine's own tests can pass over the loss. It would return work without saying what to look for.
2. **The engine checks the types against the table.**
   - Cons: the table is prose for readers. What a later transition needs is a judgement.
3. **Refuse the next Wave Gate until the review ran.**
   - Cons: ADR-0170 decided against that for the first freeze, for reasons that hold here.
4. **Show the reviewers the lifecycles, and say when a revision owes a review.** Chosen.

## Decision
- **The lens shows every `LC-N` block of the plan, word for word**, to both reviewers of a contract that has a types file,
  before the first freeze as after a revision. It asks of each lifecycle whose states the types hold: follow every
  transition; does the target state carry what later transitions need; is each state and event representable, and no other?
  A plan without lifecycles adds no text.
- **A `revised` contract may be reviewed.** `frozen` stays refused. The lens gives the revision's number and reason, and says
  that code may already be built against the contract as it was.
- **A revision that changed the types file owes one review** while the contract is `revised`, the plan declares a lifecycle,
  and no recorded contract review compared the types file at its present digest with one. A later revision of the tests
  alone neither owes one nor cancels it. `helper orchestration status` gives the reason `contract-review-owed`; `helper revise-contract`
  prints the same line, with and without `--apply`, and again when a recorded patch is repeated. Both hold the exact start
  input.
- **Settled by two digests.** The Branch Review ledger already records the bytes a review read. A contract review whose lens
  put lifecycles to its reviewers also registers the digest of that plan, and its record keeps it as `lifecyclePlan`. A
  record settles a revision when it read the types file at its present digest and names such a plan. One without it
  compared nothing: the plan was unread or declared no lifecycle, or the record is older than this decision. Unlike the
  review before the first freeze, any change of the types owes a new one: a revision is rare, deliberate, and frozen by
  the next gate.
- **The plan shown is its file as the start reads it.** The engine binds no plan text to a run: it stamps bindings and
  obligations, and records the digest a plan design review accepted. The packet freezes the text that was read, and names
  its digest. When that is not the accepted digest, the lens says that the plan changed. An operator may correct the table
  together with the types, so refusing the new text would judge the correction by the error.
- **Lifecycles longer than 40,000 characters together are not shown.** That is about ten pages of the context reader, and far
  below what a packet may hold. A cut table would look like a whole one. The lens names them and sends the reviewers to that
  section of the plan, so such a review settles a revision too.
- **It blocks nothing, and says what it cannot tell.** An unreadable plan or ledger is given as the reason in the same line,
  never as "nothing owed". A plan with a heading, label or open fence that may hide a lifecycle is unread, and the reason
  names it. The revision stays recorded, and the review can still be started; its start then says on stderr that the
  lifecycles are unread.

## Consequences
- A revision of lifecycle types costs two reviewers when the line is followed. An orchestrator can ignore it.
- The engine does not know which types hold a lifecycle's states. In a plan with lifecycles, a revision of any contract's
  types owes the review; the lens tells the reviewers that a lifecycle the types do not hold asks nothing.
- A types file put back to bytes a contract review compared earlier owes nothing, also when the plan changed in between.
- An engine older than this decision refuses a ledger that holds a record with `lifecyclePlan`, as it refuses every key it
  does not know.
- A types revision whose review was never run is named again when a later revision changes only the tests, even if a gate
  froze those types in between.
- Lifecycles too long to show are read from the repository, where the text may have changed since the start.
