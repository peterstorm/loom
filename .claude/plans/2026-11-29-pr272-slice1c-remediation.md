# Remediation plan — PR #272 (slice 1c), review run `rf-pr272-slice1c-1`

- **Branch**: `fix/258-slice-1c-appendix-observation` (worktree `~/dev/claude-plugins/loom-258-slice-1c`)
- **Review Run Directory**: `.claude/reviews/review-and-fix-runs/rf-pr272-slice1c-1` (result digest `0a024c34b2c9fcc76daf8a816b3c4846187aae34c97fec0be2da89b04ada1e01`)
- **Policy publication**: run `rf-pr272-slice1c-1-policy-2`, disposition digest `a7871784b4937db39a54a1135bef71656e3bd53c9834d560c43fac58b5bfc469` (revision: correction of `rf-pr272-slice1c-1-policy`, digest `962ae31bdbe06942f3e233595f54908257a79d1bc97d48c4d8f27245394f57ed`)
- **Counts (engine inspection, not arithmetic)**: 1 surviving critical, 0 refuted, 24 advisories (23 accepted, 1 deferred)

## Surviving critical — disposition

| Finding | Status | Repair group |
|---|---|---|
| `code-reviewer-1` (v2 Wave retry double-escape: the section parse returned the bounded JSON escape verbatim, so a re-observation escaped the reason twice and the words Pi derived never equalled the bytes the drive issued — every v2 extraction-only Wave reviewer attempt-2 dispatch refused) | `repaired` | `group.repair-wave-retry-roundtrip` |

## Declared Repair Group `group.repair-wave-retry-roundtrip`

- **Findings**: `code-reviewer-1` (exactly once, canonical result.json ID)
- **Root cause (DECLARED)**: `waveRetryDiagnostic` persists the attempt-1 rejection section as the bounded JSON escape of the raw parser reason, but `parseWaveRetryDiagnosticSection` returned that escape verbatim as the reason; a re-observation therefore re-encoded already-escaped text, the words Pi's dispatch check derived never equalled the appendix bytes the drive issued, and every v2 extraction-only Wave reviewer attempt-2 dispatch was refused at `issuedTaskForDispatch`. (Found along the same seam: the escape-then-truncate bound could cut mid-escape and store bytes no parse could invert; the bound now admits raw characters while their escape fits the budget and encodes the collected prefix whole.)
- **Invariant (DECLARED)**: parse is the encode's inverse — `parseWaveRetryDiagnosticSection` returns the raw reason whose re-render through the same frame reproduces the persisted section bytes exactly, so the appendix a re-observation composes is byte-identical to the words the discovering pass issued.
- **Siblings (DECLARED: none-declared)**: the section has exactly one reader (`parseWaveRetryDiagnosticSection`) and the encode one writer (`waveRetryDiagnostic`/`waveRetryDiagnosticFrame`), both in `engine/src/core/reviewer-retry.ts`; the spec-check arm observes `record.error` raw (never a parsed escape) and the security arm is frame-only, so no sibling path carries the same root cause.
- **Selected check**: `project:retry-appendix-roundtrip` (`engine/tests/retry-appendix-roundtrip-junit.ts` → `.loom/completion-reports/retry-appendix-roundtrip.xml`), newly enrolled in `.loom/verification-manifest.json`.
- **Historical RED (DECLARED)**: against the reviewed behavior, the regression test `tests/core/reviewer-retry.test.ts` → "a re-observed v2 retry composes the words the drive composed from the raw reason" fails: the parse returned the escaped slice, `parsed.reason !== raw`, and the words derived through `appendixText` differ from the drive-composed appendix.

## Advisory dispositions (24)

Accepted (23) — each with its implemented fix:

1. `code-reviewer-2` — dispatch refusals quote the first non-empty content line of the tail (`firstContentLine`), not the separator newline (`spawn-task-text.ts`).
2. `code-reviewer-3`, `pr-test-analyzer-2`, `type-design-analyzer-1`, `architecture-tech-lead-2`, `code-simplifier-1` (one defect, one fix) — `securityVerifierRetryAppendixFrame` encodes its diagnostic through the single-line-safe bounded JSON encode; the exact-bytes golden is updated deliberately (the only issued-byte change, confined to the security-verifier retry arm); a new test pins that a multi-line diagnostic stays one line.
3. `silent-failure-hunter-1` — the checkpoint parser keeps the fail-closed shape checks on the legacy `rejectionDiagnostic` field (non-string refuses; diagnostic beside an attempt-1 expectation refuses) while still never using its value.
4. `pr-test-analyzer-1` — the standalone re-open test also asserts the composed words contain the journal's diagnostic.
5. `pr-test-analyzer-3` — the attempt-2 verifier task test pins the facts line: exactly the admission's diagnostic, single-line, inside the licensed frame (`tests/handlers/security-verification.test.ts`).
6. `pr-test-analyzer-5` — `appendRefutationRejection` idempotency pinned: two appends, one record (`tests/handlers/helpers/programs/refutation-verifiers.test.ts`).
7. `type-design-analyzer-2` — `appendixText` refuses an empty diagnostic at the one composition, so the generic-notice shape is unrenderable.
8. `comment-analyzer-1` — the orphaned doc block of the deleted `standaloneRetryAppendix` is deleted.
9. `comment-analyzer-2` — the module header scopes the equality claim to the words-licensed programs and names the frame-only exception.
10. `comment-analyzer-3` + `architecture-tech-lead-1` + `code-simplifier-4` (one move) — `appendixWords` is module-private (one caller), its doc states the words path and that frame-only readers take frames from the constructors.
11. `comment-analyzer-4` — `extractionOnlyDispatch`'s doc states the frame-only case.
12. `comment-analyzer-5` — the spec-check comment limits the transcript proof to the `transcript` cause.
13. `code-simplifier-2` + `code-simplifier-3` (one move) — both drives re-observe one retry through `observedRefutationRetryDiagnostics` instead of hand-building a singleton Map.
14. `code-simplifier-5` — the inline comment restating `waveReviewerRetryAppendixFrame`'s JSDoc is deleted.
15. `code-simplifier-6` — the words branch compares against `renderedTail(licensed.text)`, the shape defined once.
16. `code-simplifier-7` — the collapsed `describe`/`it` line in `wave-attempt-two-stored-authority.test.ts` is split.

Deferred (1):

- `pr-test-analyzer-4` — the standalone/wave dispatch mirror in `tests/pi/spawn-correlator-admission.test.ts`: the words-equality mechanics are pinned end-to-end by the refutation arm and the observation arms by the observation suite, but the standalone arm needs a parsed standalone-review registration (a full frozen authority with minted roster identities — no lightweight fixture exists) and a reserved attempt-1 request; the mirror lands with slice 1d, which reworks the standalone registration seam and its fixtures.

## Refuted findings audit

None — the Refutation Panel returned reproduction `upheld`, intent `upheld`, security `uncertain` for `code-reviewer-1`; nothing was refuted and nothing is reported as fixed.

## Remediation support paths (outside the frozen review scope)

- `.claude/plans/2026-11-29-pr272-slice1c-remediation.md` (this plan)
- `engine/tests/fixtures/junit-report.ts` (new shared JUnit-report fixture)
- `engine/tests/retry-appendix-roundtrip-junit.ts` (new repair-check wrapper)
- `engine/tests/issued-request-binding-junit.ts` (refactored onto the shared fixture; behavior-preserving)
- `.loom/verification-manifest.json` (enrols `project:retry-appendix-roundtrip`)
- `engine/tests/handlers/security-verification.test.ts` (facts-line pin for `pr-test-analyzer-3`)

## Validation commands

- `cd engine && bun scripts/typecheck.ts` (filter the pre-existing `java-parser|java-syntax` noise)
- `bun scripts/lint-project.ts` (from the worktree root; no violations expected)
- `cd engine && env -u PI_CODING_AGENT npx vitest run tests/core/reviewer-retry.test.ts tests/core/spawn-task-text.test.ts tests/core/issued-request-task.test.ts tests/handlers/retry-appendix-observation.test.ts tests/handlers/wave-attempt-two-stored-authority.test.ts tests/handlers/helpers/programs/refutation-verifiers.test.ts tests/core/issuance-text-composition.test.ts` — 103 passed
- `cd engine && env -u PI_CODING_AGENT npx vitest run tests/handlers/helpers/programs tests/security/security-verification.test.ts tests/handlers/security-verification.test.ts` — 473 passed
- `cd engine && env -u PI_CODING_AGENT npx vitest run tests/pi` — 1157 passed
- `cd engine && env -u PI_CODING_AGENT npx vitest run tests/docs` — 123 passed (guard-map counts re-derived: 973 TS files / ~268.4k lines; 849 executed)
- Registered remediation freshly runs `project:retry-appendix-roundtrip`.

Outcome will be reported as `repair-checked`.
