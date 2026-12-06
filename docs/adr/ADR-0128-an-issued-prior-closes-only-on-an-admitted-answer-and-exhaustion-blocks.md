# ADR-0128: An issued prior closes only on an admitted answer, and exhaustion blocks

## Status
Accepted (2026-12-05). Supersedes ADR-0126 and ADR-0110's prior roster decision (the engine-written `not_assessed`
default); keeps ADR-0110's carry of a refused attempt's findings. Refines loom#299.

## Context
A Wave reviewer is issued the Task's prior Findings and must judge each one. ADR-0110 let the engine complete a
partial `prior_findings` by writing `not_assessed` for each omitted ID. ADR-0126 refused the omission on attempt 1 but
still admitted it on attempt 2, "so a gate never deadlocks", with one stderr line as the only trace.

That second half is the same defect one attempt later. The record then holds a vote the reviewer never cast, the
Finding comes back at the advisory pause as if unfixed, and nothing stops the gate. LLM reviewers omit priors often
(loom#247, loom#299): an empty `prior_findings` beside real findings, or the owner of a Finding skipping its own.
The engine is the deterministic half of the system. It should make up for the nondeterminism of the reviewer, not
settle on a default when the reviewer fails twice.

Two things made the omission easy to make. The v4 roster is an array the reviewer builds by recalling IDs, so
ordering, unissued IDs and repeats are all failure classes. And the schema bytes say "exactly once in packet order"
while the engine accepted anything, a wording ADR-0110 could not change without a new protocol version.

## Options Considered

1. **Keep ADR-0126.** Rejected: an attempt-2 omission is still admitted as an engine-written verdict.
2. **Default an omission to `still_present`.** Rejected (as ADR-0110 already did): a recorded judgement no reviewer made.
3. **Refuse on every attempt, keep the v4 array.** The rule is right, but the reviewer still recalls IDs into an
   array, and the request's own schema says nothing about which IDs it owes.
4. **Encode the obligation in a new wire shape, refuse on every attempt, and block on exhaustion (chosen).**

## Decision

**An issued obligation closes only on an admitted, specific answer from the agent it was issued to. Exhaustion
blocks; the engine never writes a default.**

- **Wave Reviewer Protocol v5.** `prior_findings` is an object keyed by issued prior Finding ID, each value
  `{verdict, reason}`. The descriptor `WAVE_REVIEWER_PROTOCOL_V5` binds the generic family schema
  (`WAVE_REVIEWER_PAYLOAD_SCHEMA_V5`, keys unconstrained); every new Wave Gate and every restart registers it.
- **The request carries its own obligation.** A v5 request is issued under `WaveRequestProtocolV5`, the descriptor
  together with the issued prior Finding IDs, which `waveRequestProtocol` builds from the registration's descriptor
  and the request's roster. It is the only way to build or read a v5 packet, so the roster has one owner. v2 and v4
  take no roster. The v5 packet carries the roster as a typed, digested `priorRoster` field. Its
  `reviewer-payload-schema` section is `waveReviewerPayloadSchemaV5For(priorRoster)`: every issued ID a required
  key, `additionalProperties: false`. The packet parse checks the section's bytes against the schema over the
  roster the packet carries. A v5 packet without a well-formed roster is refused, and so is a v2 or v4 packet that
  carries one. v2 and v4 packet identities and digests are unchanged. Issued authority requires the packet's roster
  to be the subject's. The task text carries a pre-filled skeleton with every issued ID present, so the reviewer
  fills in verdicts and recalls nothing.
- **The parse decides completeness.** `parseWaveReviewerPayloadV5` runs the request's schema. Order is no
  longer a failure class of the shape, and an unissued key is refused like any key the schema does not name. A
  duplicate key is refused by the byte parse (`parseBoundedReviewerJson`), never resolved to its last value. A
  payload missing an issued ID is never admitted, whole or in part, on any attempt. When omission is a payload's
  only defect, the refusal is the typed `PriorRosterOmission` arm of `ReviewerProtocolFailure`. Its code is
  `omitted-prior-findings`, and it carries the omitted IDs in issued order. Any other defect is refused as itself,
  first. Admission matches on the code, never on the refusal's wording.
- **v4 follows the same rule.** A live v4 run's array is bound by `bindPriorAssessmentLedger`, which now refuses an
  omission as a defect beside an unissued or repeated ID. The omission becomes the same `PriorRosterOmission`. The engine-written `not_assessed` is no longer minted
  anywhere. Only `parseStoredPriorAssessments` still reads it, so stored v4 evidence and Remediation Resolutions
  that hold it load unchanged, and retirement still weighs it as before.
- **A targeted retry.** Attempt 1 that omits is refused at `/prior_findings`; the refusal names exactly the
  omitted IDs, says the retry is final and what happens if it omits again. The retry is the ordinary Wave
  attempt 2: it carries the skeleton again (the delivery bootstrap), the rejection reason, and the refused
  attempt's findings (ADR-0110's Rejected-Attempt Findings note, unchanged).
- **Exhaustion blocks.** A final attempt that still leaves an issued ID out resolves to `prior-unassessed`, a
  typed `ReviewResolution` arm carrying the Task, agent, slot and omitted IDs (`PriorUnassessed`). It takes the
  existing failed-slot path: the slot stays outstanding with `review_status: evidence_capture_failed`, so
  `checkReviews` fails and the Wave Gate cannot pass. The failure stays typed on the Task as
  `review_prior_unassessed`, one versioned record (`StoredPriorUnassessed`, `schemaVersion: 1`) per reviewer.
  Each record names a reviewer of `review_evidence_failures` and leaves with that failure. The load boundary
  proves both, and a State File written before the field existed loads unchanged. `review_error` holds the slot's
  sentence: the slot, the Findings, and that the gate cannot pass. That sentence names no shell location, because
  the core does not know one. The exact remedy is the existing exhausted-reviewer restart
  (`helper orchestration restart --runs-root … --run … --new-run <fresh-run-id>`, ADR-0089), which re-issues that
  slot under v5. It is rendered from the typed record where the run's location is known:
  - Resume's `attempt 2 exhausted` diagnostic renders it from the run directory the shell holds.
  - The Gate's review check and `orchestration status` render it from the Wave Gate registration the State File
    records for the Task's Wave, which is data the core reads.
  A registration made before it recorded a runs root yields a placeholder, never a guessed path.
- **Standalone review has no omission default.** A standalone successor (v3) already refuses a roster missing an
  origin on every attempt, its `not-assessable` verdict is one the reviewer writes, and an exhausted standalone
  slot stays blocked. Nothing there changes.
- **The emission tool registers the family schema.** Its parameters are bound to the descriptor digest. The tool
  edge parses the family schema, which refuses malformed entries. Completeness is decided by the admission parse
  every payload passes through.

  Applying the per-request parse in the tool's execute step alone was considered and rejected as unsound. The tool
  edge and canonical-payload selection run one admission, `admitIssuedEmissionArguments`, against one minted binding.
  Selection runs it again in the engine's harness capture and in the Pi parent's review capture. A refusal at the
  edge sends the model to its final-message fallback (ADR-0019). If only execute knew the roster, selection would
  still admit the call the edge refused and pick it over the corrected fallback, breaking the law that the two
  agree.

  A sound version would put the roster into the minted `IssuedEmissionBinding` identity at every place it is
  minted:
  - the six-field descriptor line in the task text;
  - the `LOOM_EMISSION_BINDING` claims;
  - the readiness and registration identity;
  - both capture paths.

  Roster IDs are arbitrary bounded text, not whitespace-free descriptor fields, so that is a wire change to the
  emission capability of its own, out of this decision's scope. Until then an incomplete tool call is acknowledged
  at the edge and refused at admission with the same omission diagnostic and retry as any other payload.

## Consequences

**Positive:**
- No stored vote is one the reviewer did not give, and no Finding stays open because its owner skipped it.
- A reviewer copies IDs from a skeleton instead of recalling them; ordering and unissued IDs stop costing attempts.
- A slot that cannot answer stops the gate with one named remedy, instead of returning as a stale advisory.

**Negative:**
- A reviewer that omits a prior twice now costs a restart of that slot, where ADR-0126 cost nothing.
- Each v5 packet's schema section is per request, so sibling packets of one Task share it but packets of different
  Tasks do not.
- A duplicate key inside tool-call arguments is collapsed by the harness's JSON decoding before the engine sees
  them; the engine refuses every duplicate it receives as bytes.
- A Task gains one State File field, `review_prior_unassessed`, and every transition that clears an evidence-capture
  failure clears it too.
- An emission tool call that omits a prior is acknowledged by the tool and only refused at admission, so the
  reviewer learns of it one turn later than of a malformed entry.
- A v4 run in flight during the upgrade refuses an omission it would have admitted, and can block where it would
  not have. Its restart re-issues each reviewed Task in full under v5, since accepted evidence carries only under
  the same protocol (ADR-0089).
