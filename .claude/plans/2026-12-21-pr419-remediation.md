# PR #419 remediation — Fix Round 1

- Branch: `fix/415-convergence-advisories` (worktree `loom-415-convergence`)
- Scope: the PR diff, 14 files (ADR-0157, ADR-0160, ADR-0161, ADR README, review CONTEXT.md, feature-guard-map,
  standalone-review.md, core/fix-round-convergence.ts, helpers/orchestration.ts, programs/fix-round-evidence.ts,
  the core unit and property tests, the standalone-disposition-publication fixture, the fix-round-evidence
  integration test)
- Review Run Directory: `.claude/reviews/review-and-fix-runs/pr419-review-1` (result digest
  `d335debafddf064e8683fddbcb3175592ad9a39c76bd930c267e2e30ab2e8642`)
- Counts: 0 critical emitted, 0 surviving, 0 refuted; 10 advisory
- Policy publication: `pr419-policy-1`, disposition digest
  `a3d7a34f93c027751ffa8fc48fa8e249ca83c5c19f1e728892247715ef9dc6af`; round `first`; convergence
  "round 1: 0 surviving criticals, 10 advisories; continue: first round; advisory default: triage-on-merit"

## Surviving criticals and repair groups

None. `defectFamily: {"kind":"not-required"}`.

## Advisory dispositions (DECLARED)

| Finding | Decision | Reason |
| --- | --- | --- |
| pr-test-analyzer-1 | accepted | The working-directory default of `fixRoundRepository` lost its test; an integration test runs `inspect --convergence` in the repository without `--repo` and asserts the same report. |
| type-design-analyzer-1 | dismissed | The schema-parsed path already carries the witness: `fixRoundConvergenceReportSchema` returns `rebuilt`, the constructor's own output. A cast elsewhere is closed by the pin for architecture-tech-lead-3. |
| type-design-analyzer-2 | accepted | `HeadReader.blame` takes an `AsReviewedFile` only `blameAtHead` mints after `compareWithHead` answers `as-reviewed`. |
| comment-analyzer-1 | accepted | The `start standalone-disposition --repo` usage text names the repository the chain's Fix Rounds are read and blamed in. |
| architecture-tech-lead-1 | dismissed | `readRound` passes `lineage.snapshot` to `RecordedRound.snapshot`, so any drift in the contract's closed union fails typecheck there; a leaf module would add a hand-written definition the zod schema must satisfy. |
| architecture-tech-lead-2 | accepted | `headBytes` and `blameLines` answer `DomainResult<_, GitRefusal>` directly; the `answered` adapter is gone. |
| architecture-tech-lead-3 | accepted | A test pins that the only `as ConvergenceReport` / `as AsReviewedFile` casts in `engine/src` are in the core that mints them. |
| code-simplifier-1 | accepted | `mostlyUnmeasured(share, untraceable)`: the null test happens once. |
| code-simplifier-2 | accepted | `fileBlame` holds the read-once step; `attributeRound`'s loop is flat with identical read and refusal order. |
| code-simplifier-3 | accepted | Same fix as architecture-tech-lead-2. |

## Accepted fixes

- `engine/src/core/fix-round-convergence.ts`: `AsReviewedFile` brand on `HeadReader.blame`; `fileBlame` helper;
  `mostlyUnmeasured(share, untraceable)`.
- `engine/src/handlers/helpers/programs/fix-round-evidence.ts`: `gitRefused`; `headBytes`/`blameLines` return the
  core's result type; `answered` removed.
- `engine/src/handlers/helpers/orchestration.ts`: `--repo` usage wording.
- `engine/tests/core/fix-round-convergence.test.ts`: the cast pin; the `@ts-expect-error` proof that a bare review
  path cannot be blamed.
- `engine/tests/handlers/helpers/programs/fix-round-evidence.integration.test.ts`: the working-directory default test.
- `docs/adr/ADR-0161-…`: the `AsReviewedFile` rule, the one shell conversion, the pin.

## Refuted-finding audit

None refuted.

## Validation

- `cd engine && bun run typecheck`
- `bun run lint`
- `npx vitest run tests/core/fix-round-convergence.test.ts tests/core/fix-round-convergence.property.test.ts tests/handlers/helpers/programs/fix-round-evidence.integration.test.ts`
- `bun run verify` (full)
