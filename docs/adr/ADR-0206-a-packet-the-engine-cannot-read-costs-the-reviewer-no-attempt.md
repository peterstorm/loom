# ADR-0206: A packet the engine cannot read costs the reviewer no attempt

## Status
Accepted (2026-12-27). Part of loom#489. Amends
[ADR-0182](ADR-0182-a-reviewers-citation-is-typed-and-checked-at-admission.md).

## Context
Admission checks a v6 reviewer's citations against the frozen source and the requirement IDs of the reviewer's own
packet (ADR-0182). It read both only when an answer came in. When one could not be read, it answered
`authority-unavailable`, but no caller looked at the code. A Wave Gate stored the answer as `evidence-failed`, or as
`prior-unassessed` on the last attempt. A standalone review stored it as a rejected transcript.

So a fault of the engine used an attempt. The retry was told to correct an answer that had nothing wrong with it, and
it then met the same packet.

## Options Considered
1. **Read them when the request is joined to its packet (chosen).**
   - Pros: the join is the one place that already refuses a request the engine cannot prove, and no caller takes its
     refusal for an answer. An issued v6 protocol holds the parsed source, so admission has no such case left.
   - Cons: a pass that joins requests without judging their answers now reads the frozen source too.
2. **Give admission a third outcome and handle it in every caller.** Rejected: the Wave Gate, its retry, its restart
   and the standalone review would each need the same branch, and a new caller could forget it.

## Decision
- `parseIssuedReviewerProtocol` reads what a v6 packet's citations are checked against, and refuses with
  `authority-unavailable` when it cannot. The issued protocol carries the result as `citable`.
- The run stops with the reason, which names the request, its role and the Context Packet. No attempt is used, no Finding changes, and the captured answer stays for a resume.
- The task text is not rendered for such a request, so no reviewer is sent out over it.
- A restart of an exhausted standalone reviewer ([ADR-0204](ADR-0204-an-exhausted-standalone-review-is-restarted-in-its-own-run.md))
  makes the same join first. The fresh slot would be asked with the same source, so the restart is refused before
  anything is recorded, and none is spent.
- A reviewer's stop does not judge the packet. It stores the answer and succeeds in Claude Code as in Pi, and the
  resume gives the refusal. The Claude Code stop therefore takes the version from the registration, not from the join.
- Versions 1 to 5 carry no `citable`. They have no citation to check.

## Consequences

**Positive:**
- A retry is only ever asked to correct what the reviewer wrote.
- The type says which requests have citations. No code asks for the version and then trusts that a source is there.

**Negative:**
- A run whose packet is damaged stays blocked until the packet is repaired or the run is started anew.
