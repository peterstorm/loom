# ADR-0126: An omitted issued prior refuses attempt 1, and only the final attempt records it not assessed

## Status
Accepted (2026-12-04). Amends ADR-0110 (when an omitted prior Finding is admitted as `not_assessed`). Closes
loom#299.
Superseded by [ADR-0128](ADR-0128-an-issued-prior-closes-only-on-an-admitted-answer-and-exhaustion-blocks.md) (2026-12-05): no attempt admits an omitted issued prior, and a final attempt
that omits one fails its slot rather than recording `not_assessed`.

## Context
ADR-0110 made the engine own each Wave reviewer's Prior Assessment Ledger. An issued prior Finding the payload left
out of `prior_findings` was recorded as `not_assessed` and the payload was admitted on any attempt. The engine wrote
a wave-review-prior-not-assessed line to stderr and nothing else happened.

Only a Finding's owner (the role that raised it) can retire it. An owner's `not_assessed` vote keeps the Finding
active, whatever the rest of the roster judged. So an accepted omission by the owner leaves open a Finding that
other reviewers in the same run assessed `resolved_by_remediation`, and it returns at the next advisory pause as if
unfixed (loom#299):

- Wave Gate run wave18-20261202b, Task T49: the silent-failure-hunter was issued its own prior Finding and
  returned `"prior_findings":[]`. The payload was admitted. The comment-analyzer judged the Finding resolved, but
  its vote did not count. The operator re-verified the ADR by hand before approving.
- The alert-bridge stateless-noc run, Wave 2 (gates 6 to 12): on contract Task T6, the `type-design-analyzer` and
  `architecture-tech-lead` slots returned `"prior_findings":[]` against 10 to 19 issued priors in several runs.
  About half of every later advisory pause was reissued Findings (gate 8: about 21 of 47; gate 10: about 20 of 44;
  gate 12: about 22 of 37). The operator re-dispositioned the same IDs three times.

The stderr line is not a fix. Nobody reads `resume` stderr during a gate, and an omission looks like an unfixed
Finding at the pause.

ADR-0110 rejected refusing an omission, for two reasons that no longer hold:

- a refused payload lost its new findings. ADR-0110's own Rejected-Attempt Findings note now names every finding a
  refused attempt reported, in the diagnostic the retry reads;
- the retry heard only "every issued prior ID must be assessed exactly once in order", and often fixed the roster
  and left the findings out. A refusal can now name the omitted IDs and the findings together.

## Options Considered

1. **Keep admitting every omission (ADR-0110 as written).** Rejected: it is the defect above.
2. **Refuse every omission, on both attempts.** Rejected: a reviewer that cannot assess one prior would exhaust its
   slot and block the gate, and its findings would be lost with the final attempt.
3. **Refuse on attempt 1, admit on the final attempt (chosen).** The omission is a malformed payload while a retry
   remains. The retry is the ordinary Wave attempt 2, so no new request kind, packet or budget is added. Only when
   attempt 2 also omits an ID is it recorded as `not_assessed`, so a gate never deadlocks on it.

## Decision

- One pure decision, decidePriorCoverage in `engine/src/core/prior-assessment-ledger.ts`, takes the completed
  ledger and the issued request's attempt and returns:
  - `admit`, when the ledger is complete or the attempt is 2. The decision carries no IDs: the ledger's own
    `not_assessed` entries (notAssessedFindingIds) are the one source of the defaulted IDs;
  - `refuse` with the omitted IDs, in issued order, when attempt 1 omitted any.
- `resolveIssuedTaskReviewFindings` applies it after admission parses and binds the payload. A `refuse` returns
  `evidence-failed`, the same resolution every other malformed current payload returns. Its diagnostic is
  `priorOmissionMessage` at `/prior_findings`, which takes only the `refuse` variant (PriorOmissionRefusal), so the
  final-attempt sentence cannot be built for any other case. It states the count, the two judged verdicts and that
  the retry is the final attempt, where an ID omitted again is recorded as `not_assessed`, and only then lists the
  omitted IDs, capped at `PRIOR_OMISSION_ID_LIST_BYTES` with an "(and N more)" tail. A byte bound can therefore only
  cut the end of the list, never the guidance. The Rejected-Attempt Findings note (`refusalDiagnostic`, over the
  admitted drafts) follows it, so the retry and `review_error` name every finding the refused attempt reported.
- An attempt 1 refused for another defect (a schema, scope or ledger refusal, before the ledger is bound) is also told
  what it omitted. refusedPayloadAssessedPriorIds reads each `prior_findings` entry's `finding_id` leniently from
  the decoded payload, decideRefusedPayloadPriorCoverage applies the same attempt rule to the issued IDs it left
  out, and the omission sentence follows the payload's own diagnostic. A payload that does not decode to a JSON
  object adds nothing, because what it assessed cannot be told. Archived v1 refusals keep their exact wording.
- The retry needs no new path. The slot stays outstanding, `currentWaveTaskReviewRetries` reads the reason through
  `reviewerRejectionReason`, and `deriveWaveAttemptTwo` writes it into the attempt-2 packet's rejection section and
  appendix, exactly as for any other refusal.
- Ledger completion is unchanged: completePriorAssessmentLedger still records every omitted ID as `not_assessed`,
  and the stored shape, the retirement rule and the parse are unchanged. Only admission on attempt 1 changes.
- An admitted final-attempt omission is still reported as it happens: the Wave program's
  wave-review-prior-not-assessed stderr line and the evidence log note are unchanged.
- The reviewer guidance says so: the stamped Wave v4 wire section and the Wave task line state that an omission
  refuses the first attempt and is recorded as not assessed only on the retry. The schema description is digest-bound
  and unchanged (ADR-0110).

## Tests

- `engine/tests/core/prior-assessment-ledger.test.ts`:
  - decidePriorCoverage and decideRefusedPayloadPriorCoverage on examples, and as properties over arbitrary issued
    rosters and judged subsets: attempt 1 refuses exactly the omitted IDs in issued order, both deciders agree, attempt
    2 always admits, and a complete ledger is admitted on either attempt;
  - a 400-ID omission keeps the guidance and the first IDs within the refusal's first 4 KiB, with an "(and N more)"
    tail;
  - the lenient refusedPayloadAssessedPriorIds read.
- `engine/tests/core/wave-reviewer-transcript.test.ts`: an attempt-1 omission is `evidence-failed` naming the IDs and
  the attempt's findings, and `reviewerRejectionReason` returns that reason. An attempt 1 refused for a malformed
  finding also names its omitted prior, and its final attempt does not. The attempt-2 omission is admitted with the
  IDs reported.
- `engine/tests/handlers/helpers/programs/reviewer-protocol-wave.integration.test.ts`, through the real façade:
  - attempt 1 omitting a prior is refused and its retry's task names the omitted ID;
  - an attempt 1 with a malformed finding and an omitted prior retries naming both;
  - attempt 2 omitting it again is admitted as `not_assessed` and reported on stderr;
  - a complete payload is admitted on attempt 1.

## Consequences

- An owner that forgets its own prior gets one retry that names it. The gate's later advisory pause no longer
  carries Findings the roster resolved only because the owner skipped them on attempt 1.
- A Wave slot whose attempt 1 omits a prior costs one more reviewer spawn.
- A reviewer that omits a prior on both attempts still completes its slot. Its findings are recorded and the omitted
  Finding stays active, as under ADR-0110.
- A gate that captured an omitting attempt 1 before this change and accepted it keeps that evidence: accepted
  evidence is not re-resolved.
