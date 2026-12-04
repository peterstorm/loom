# PR #324 remediation: refuse and retry a Wave reviewer payload that omits an issued prior Finding

- **Branch:** `fix/299-prior-not-assessed-retry`, reviewed at head a326b13c.
- **Review run `pr324-review-1`** (`.claude/reviews/review-and-fix-runs/pr324-review-1`): 0 criticals, 11 advisories.
- **Policy `pr324-policy-1`:** 10 advisories accepted, 1 deferred.
- No surviving criticals; defectFamily not-required.

## Scope

The PR's files:

- `engine/src/core/prior-assessment-ledger.ts`
- `engine/src/core/review-output.ts`
- `engine/src/core/reviewer-contract.ts`
- `engine/src/core/reviewer-protocol.ts`
- `engine/src/core/spawn-task-text.ts`
- `engine/src/core/wave-reviewer-transcript.ts`
- `engine/src/handlers/helpers/programs/wave-gate-submission.ts`
- `engine/tests/core/prior-assessment-ledger.test.ts`
- `engine/tests/core/wave-reviewer-transcript.test.ts`
- `engine/tests/handlers/helpers/programs/reviewer-protocol-wave.integration.test.ts`
- `references/reviewer-wire/wire-contract.md` and the seven stamped reviewer files under `agents/`
- `docs/adr/ADR-0126-an-omitted-issued-prior-refuses-attempt-one-and-only-the-final-attempt-records-it-not-assessed.md`,
  `docs/adr/ADR-0110-the-engine-owns-the-prior-assessment-ledger-and-a-refused-attempts-findings-reach-its-retry.md`,
  `docs/adr/README.md`
- `docs/engine-internals.md`, `docs/feature-guard-map.md`, `docs/operations.md`, `docs/standalone-review.md`,
  `docs/workflows.md`

Support path outside the frozen scope:

- `.claude/plans/2026-12-04-pr324-remediation.md`

## Advisory dispositions

| Advisory | Disposition | Reason and change |
|---|---|---|
| code-reviewer-1, pr-test-analyzer-1 | accepted | `refusalDiagnostic` cuts the diagnostic at 4 KiB, so a large roster lost the end of `priorOmissionMessage`: the final-attempt warning and the tail of the ID list. The message now states the guidance first and then lists the IDs, capped at `PRIOR_OMISSION_ID_LIST_BYTES` (1024 escaped bytes) with an "(and N more)" tail, so the whole message fits the budget. New test: 400 issued priors, asserting the refusal's first 4 KiB keeps the guidance, the first omitted IDs and the tail. |
| silent-failure-hunter-1 | accepted | An attempt 1 refused for another defect (admission failed before `decidePriorCoverage` ran) never named its omitted priors, so its retry could omit them again and be admitted as `not_assessed`. `refusedPayloadAssessedPriorIds` now reads the decoded payload's `prior_findings[].finding_id` leniently. `decideRefusedPayloadPriorCoverage` applies the same attempt rule, and the omission sentence is appended to every current attempt-1 payload refusal (`refusedPayloadOmissionNote` in `review-output.ts`). Core tests cover the lenient read, the agreement of both deciders as a property, and a malformed finding plus an omitted prior. A façade test checks that the retry text names both defects. |
| type-design-analyzer-1 | accepted | `priorOmissionMessage` takes `PriorOmissionRefusal = Extract<PriorCoverageDecision, { kind: "refuse" }>`, so the final-attempt sentence can only be built from an attempt-1 refusal. |
| comment-analyzer-1 | accepted | `docs/standalone-review.md`, "When a response is refused": the next sentence now reads "A refused response creates no synthetic Finding…", and the ADR-0126 sentence moved after the retry sentence. The text no longer reads as if the admitted final attempt records no findings. |
| comment-analyzer-2 | accepted | `docs/feature-guard-map.md` Why clause: a forgotten echo costs one retry, which names the attempt's findings, rather than the findings themselves. |
| comment-analyzer-3 | accepted | `wave-gate-submission.ts` comment: attempt 1 is refused during resolution and re-issued as attempt 2. Only a final attempt's omission reaches this point, as `not_assessed`. |
| code-simplifier-1 | accepted | The `admit` arm's `notAssessed` field was never read in production. It is dropped (`{ kind: "admit" }`), so the ledger (`notAssessedFindingIds`) is the one source of the defaulted IDs. Tests and the ADR-0126 decision bullet are updated. |
| code-simplifier-2 | accepted | `review-output.ts` comment above `completePriorAssessmentLedger`: it is scoped to the ledger parse. Attempt-based admission is `decidePriorCoverage` (ADR-0126). |
| code-simplifier-3 | accepted | `wave-reviewer-transcript.test.ts`: the duplicated `resolveWaveReviewerTranscript` call is bound once. |
| architecture-tech-lead-1 | deferred | Deepening the Wave admission seam around `parseReviewerEvidence` changes module interfaces beyond this fix's scope. It belongs to a separate `deepen` session. |

## Docs

- ADR-0126 decision and tests sections: the narrowed message parameter, the capped ID list, the other-defect refusal note and the `admit` arm without IDs.
- `docs/engine-internals.md`: the capped list and the other-defect note.
- `docs/feature-guard-map.md`: derived engine and test line counts restamped per `tests/docs/facts.test.ts` (~185.6k src, ~291.2k tests).

## Validation (from `engine/` unless noted)

- `LOOM_VERIFY_SLICE=static npm run verify` (repository root): typecheck and lint.
- `npm run test:unit`.
- `npm run test:smoke`.
