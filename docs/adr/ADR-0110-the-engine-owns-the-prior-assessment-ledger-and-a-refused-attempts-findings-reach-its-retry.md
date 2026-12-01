# ADR-0110: The engine owns the Prior Assessment Ledger, and a refused attempt's findings reach its retry

## Status
Accepted (2026-12-01). Amends ADR-0009 and ADR-0084 (the prior roster rule and the Wave retry reason bound).

## Context
A Wave reviewer's payload assesses the Task's prior Findings in `prior_findings` and reports new ones in
`findings`. Admission required the prior roster to be exact: every issued prior Finding ID, exactly once, in packet
order. Anything else refused the whole payload at `/prior_findings`, and a refused payload records nothing. Its new
findings were dropped with it.

Reviewers miss this rule often (issue #247). One gate took seven retries. In another, 4 of 11 first attempts sent
`prior_findings: []` beside real findings. The retry heard only the parser's complaint, "every issued prior ID must
be assessed exactly once in order", so it often fixed the roster and left the findings out. A real finding could
then exist only in a refused transcript, which no gate, status or operator reads.

The same loss had other causes too:

- A schema refusal for any other reason. The live case was an advisory with `"basis": null`, refused as
  `expected object` (issue #247, comment). It cost a final-attempt slot.
- A payload admitted by the parse but refused by the Review Run transition, for example a reviewer that resolves a
  prior and re-emits it identically.
- A standalone attempt refused for its scope or its read coverage (issue #276, item 4).

A Wave retry reason was also bounded at 2048 escaped bytes. Even a refusal that named the findings would have lost
most of them to that bound.

## Options Considered

### The prior roster

1. **Re-request only the missing assessments (Option B).** Refuse the payload as before, and issue a narrower retry
   that asks only for the omitted IDs.
   - Pros: every recorded verdict is the reviewer's own.
   - Cons: a new kind of request outside the two-attempt budget, with its own packet, appendix, capture and replay.
     A retry that omits again still costs the slot. The payload's new findings are still refused in the meantime.
2. **Default an omitted ID to `still_present` (Option A as written in the issue).**
   - Pros: no new verdict. The retirement rule already keeps a Finding active on `still_present`.
   - Cons: the stored record says the reviewer judged a Finding it never looked at. An auditor reading the Review
     Run or a Remediation Resolution cannot tell a judgement from a default.
3. **Record an omitted ID as `not_assessed`, a verdict only the engine writes (chosen).** This is Option A with the
   default made visible: the record says what happened.
   - Pros: the payload is admitted and its findings are recorded. No verdict is invented. Retirement needs no new
     logic, because `not_assessed` is neither a resolution nor counter-evidence.
   - Cons: one more stored verdict, which the State File parser must hold to a fixed shape.

### A refused payload's findings

1. **Admit the findings of a refused payload anyway.** Rejected, because a refusal means the engine could not bind
   the payload. Recording part of it would make admission partial, which ADR-0009 rules out.
2. **Store the refused findings in a new State File field.** This adds a new persisted shape and a new status
   section for evidence that is, by definition, unadmitted.
3. **Name them in the refusal's own diagnostic (chosen).** The diagnostic is already the one sentence that reaches
   both the attempt-2 retry and the operator's status (`review_error`). Naming the findings there cannot drift from
   either.

## Decision

### The Prior Assessment Ledger
- The engine owns the ledger. `completePriorAssessmentLedger` in `engine/src/core/prior-assessment-ledger.ts` is
  pure. It takes the issued prior IDs and the payload's judged assessments, and returns one entry per issued ID, in
  issued order. A judged entry is kept as written. An omitted ID becomes
  `{ finding_id, verdict: "not_assessed", reason: NOT_ASSESSED_REASON }`, and the reason is a fixed engine sentence.
- A partial, empty or reordered `prior_findings` is admitted. Order carries no meaning, because the ledger is
  rebuilt in issued order.
- Two defects still refuse, at `/prior_findings/<index>/finding_id`, because neither can be bound to a verdict:
  - an ID that was not issued to this review. A guessed ID is not an assessment of anything;
  - an ID assessed twice. The two verdicts may disagree, and the engine would have to pick one.
  The refusal names the defect, the issued IDs, and that an omitted ID is recorded as not assessed.
- The wire schema is unchanged. Its bytes are digest-bound in the Reviewer Protocol descriptors, so a reviewer
  still cannot write `not_assessed`: only the engine writes it.
- Stored evidence takes the new verdict only under the current protocol. `parseStoredPriorAssessments` admits an
  exact wire assessment, or exactly the engine's `not_assessed` record with `NOT_ASSESSED_REASON`. A different
  reason, an extra field, or a `not_assessed` entry in a historical run is refused at load.
- Retirement (`priorFindingRetires`) needs no new logic:
  - an owner's `not_assessed` vote keeps its Finding;
  - another reviewer's `not_assessed` vote never blocks the owner, because it is not counter-evidence;
  - an owner-less Finding on a whole roster needs every vote to be a resolution, so `not_assessed` keeps it.
- A Remediation Resolution keeps the `not_assessed` votes in its assessments, so the audit shows who did not
  assess the retired Finding.

### A null advisory basis
- An advisory's `basis` is optional, and a null one says "none" as plainly as an absent key. The v2, Wave v4 and
  successor v3 decoders drop an advisory's null `basis` before the schema runs. The transcript bytes stay the
  immutable record of what the reviewer wrote.
- A critical's basis is its evidence, so a critical's null basis is still refused at `/findings/<index>/basis`.

### Rejected-Attempt Findings
- `engine/src/core/rejected-attempt-findings.ts` reads every finding a refused attempt reported:
  - from its bytes, for a payload refusal. The read decodes the bytes as admission does and reads each `findings`
    entry, or each successor entry's `draft`, that has a claim. Severity and location are kept as far as they can
    be read: an unreadable severity is `unstated`, an unreadable location is null;
  - from its admitted drafts, for a Review Run transition refusal.
- The refusal's diagnostic is followed by a note:
  - the count of findings, by severity;
  - each finding on one line, as `[severity] file:line — claim`, with control characters flattened and the claim
    cut at 200 characters;
  - how many more were not listed, when the 4096-byte budget runs out;
  - that a retry must re-emit in `findings` each one that still holds, because only an admitted payload's findings
    are recorded.
- The note is added to:
  - a current Wave payload refusal (`resolveIssuedTaskReviewFindings`);
  - a current Wave transition refusal, and a current result that lacks its issued slot (`applyReviewResolution`);
  - every current standalone refusal: payload, successor and read coverage (`admitStandaloneReviewerResult`).
- Archived v1 refusals keep their exact historical wording.
- With a note, the diagnostic keeps at most 3072 escaped bytes and the note at most 4096, so the note is never the
  part a bound cuts.
- The current Wave retry reason's bound rises from 2048 to 8192 escaped bytes
  (`WAVE_REVIEWER_RETRY_REASON_BYTES`). Every other retry frame keeps 2048. A section an earlier engine bounded at
  2048 bytes is still canonical, because its decoded reason re-encodes to the same bytes.

### An issued retry is re-observed, not re-derived
- `currentWaveTaskReviewRetries` re-derives each outstanding slot's retry and, before this change, threw whenever
  a stored current retry carried a different diagnostic.
- The derived diagnostic can differ legitimately:
  - an attempt 1 refused at the transition re-reads differently once its slot binds attempt 2. This was a latent
    defect before this change: the next resume threw;
  - an engine upgrade words or bounds a diagnostic differently, as this change does.
- When protected state binds the slot to exactly the stored attempt-2 request (`attempted: 2`, with the same
  request ID and context digest), that retry is the engine's own recorded decision. It is re-observed, and its
  reason is read from its packet's canonical rejection section (`observeWaveReviewerRetry`). In every other case a
  stored retry with a different diagnostic still throws.

## Consequences
- A reviewer that omits prior assessments no longer loses its findings or a retry. An omitted Finding is visibly
  not assessed, and it is never retired on that reviewer's vote.
- A refusal can no longer make a finding vanish. The retry and the operator's status both name every finding the
  refused attempt reported. A finding the retry does not re-emit is still not recorded: the engine records only
  what an admitted payload carries.
- Reviewer guidance says what an omission means: the stamped Wave v4 section and both Wave task lines. The rubric
  and the schemas are digest-bound and unchanged.
- Stored state gains one verdict, held to one exact shape. A State File written before this change has no
  `not_assessed` entries and loads unchanged.
- A Wave retry prompt can be up to about 6 KiB longer.
- A stored retry that was published but not yet recorded on its slot (a crash between publication and the
  issuance write) still throws on resume if a newer engine words its diagnostic differently. Adopting it without
  the slot's record would trust a stored diagnostic that protected state never bound.
