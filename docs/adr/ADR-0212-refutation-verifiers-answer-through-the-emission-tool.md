# ADR-0212: Refutation verifiers answer through the emission tool, and capture alone selects

## Status
Accepted (2026-12-28). Amends
[ADR-0018](ADR-0018-one-observation-selection-decision-with-per-path-payload-construction.md) (the verdict selection) and
completes [ADR-0016](ADR-0016-all-three-producer-kinds-remain-in-scope.md) for the refutation verdict.

## Context
The registry has held a tool for the refutation verdict since ADR-0016, and the local route was probed with it, but no
request ever carried it. A verifier answered in its final message on every route. In the last partial calibration
window ([ADR-0023](ADR-0023-pi-runs-local-only-and-releases-per-route.md), decision 5) two refutation answers were
unreadable as JSON after both attempts.

Two parts of the engine stood in the way.

- **The panel had its own selection.** `submitRefutationVerdict` took an optional tool observation and chose between
  the call and the message itself. No caller ever passed one: a panel reads bytes that capture already stored, and at
  that point there is no transcript left to observe.
- **Pi selected in the adapter.** `pi/review-capture.ts` chose the payload and handed the runtime bare text, so the
  runtime could not know that a tool had delivered it. No Pi run ever got a `capture-sources` record. A verifier
  connected that way would have been recorded as `extraction` after answering through the tool.

## Options Considered
1. **Select once, at capture, for every producer kind, and record the source there (chosen).**
   - Pros: one selection and one record; the panel states what capture decided; the runtime reads the authority from the
     run directory, so an adapter cannot claim one.
   - Cons: a panel's drive reads one more small file for each captured verdict.
2. **Keep the panel's selection and store the observation beside the bytes.** Rejected: two selections over one
   transcript can disagree, which ADR-0018 exists to prevent.
3. **Register the verdict's schema in the review program, as the reviewer protocol is.** Rejected: the panel has one
   verdict contract, v1, whatever protocol its review registered. A new contract is a new version of the claim.

## Decision
- A `review-verifier-agent` request of a `refutation-panel` owes `refutation-verdict` v1. `emissionProducerOf` says so for
  the render and for capture, and the claim is made from the issued request alone. The route rules are the reviewers':
  the tool is issued only under a Pi parent, on the qualified route, when the child launches there. A verifier under
  Claude Code, or on another route, keeps the final-message contract.
- `selectCanonicalPayload` is the one selection, for every kind. The panel's own is deleted.
- Pi hands the runtime what it observed, calls and final message, as Claude Code does. The runtime selects, and writes
  a `capture-sources` record before the accepted bytes. The record is named by the request and by those bytes: when
  storing them fails and another child answers the attempt, what the first one left behind neither blocks nor describes
  the new answer.
- The source is a required argument of `submitRefutationVerdict`. A drive reads it from the record, and replay reads the
  same record, so both write the same event. Without a record the answer was extracted, which is true of every run
  before this one. A damaged record stops the drive and costs no attempt.
- Pi dispatches a request that has the tool only when its task is the engine's own render, as it always did for one
  without. Admission reads a task's markers and its descriptor, not its words, so a changed instruction or a damaged
  panel view would have reached a verifier with the tool, and did reach such a reviewer.
- A source never decides a verdict. The panel's parser still checks the lens and that every Finding is covered.
- A retry's closing words follow its route: the tool when the fresh verifier has it, the final-message contract when not.

## Consequences

**Positive:**
- Each verdict a tool delivered names the call, and so does the source record of each Pi reviewer's payload. An attempt
  that was never offered the tool gets no record.

**Negative:**
- *(Fixed 2026-12-28, see the amendment of
  [ADR-0019](ADR-0019-one-existing-request-slot-budget-no-same-spawn-correction-protocol.md).)* A tool call that failed in
  the child ended the attempt even when a good final message followed it, as it did for reviewers, although the
  instructions send the child to the final message then.
- A verifier that calls the tool twice loses the attempt, unless the second call corrects a failed one (ADR-0019), where two JSON objects in a message lost it before.
- The launcher can no longer hand a verifier that was issued the tool to `agy` or `claude` when the local route fails while
  it works; that launch fails, as a reviewer's does
  ([ADR-0180](ADR-0180-a-routing-target-may-list-backends-to-try-in-order.md)). A verifier routed there before it is issued
  gets no tool and answers in its message, as before.
- The architecture panel's judges still answer in their final message. They are spawned from the runbook and not from an
  issued request, and a tool may only be given to an issued one (FR-001). They need an issuing program first, which
  [ADR-0213](ADR-0213-the-architecture-panels-judges-are-an-issued-program.md) gives them.
