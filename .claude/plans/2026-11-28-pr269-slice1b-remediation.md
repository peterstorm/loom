# Plan — PR #269 (slice 1b) remediation: accepted advisories

Branch: `fix/258-slice-1b-one-composition` (worktree `~/dev/claude-plugins/loom-258-slice-1b`).
Source review run: `.claude/reviews/review-and-fix-runs/rf-pr269-slice1b-1` (0 surviving criticals, 0 refuted, 23 advisories).
Policy publication: `.claude/reviews/review-and-fix-runs/rf-pr269-slice1b-1-policy` (16 accepted, 7 deferred, 0 dismissed).

## Surviving-critical dispositions

None — zero surviving criticals. `defectFamily: {"kind":"not-required"}`.

## Accepted advisories (implemented in this remediation)

- `code-reviewer-1` + `code-simplifier-3` — split the jammed import pair in `issued-request-binding.test.ts`.
- `pr-test-analyzer-1` + `comment-analyzer-4` — the appendix one-writer scan now fingerprints every `appendixText` opening (mixed-case notice, WAVE_RETRY_PREAMBLE, unattributed Wave notice) over `engine/src` and `pi/`; comment rewritten to match.
- `pr-test-analyzer-2` + `comment-analyzer-6` — `issuedTaskForDispatch`'s attempt-2 arm requires a newline then a non-whitespace character; wordless-tail cases pinned; comment states what the code proves.
- `pr-test-analyzer-3` + `type-design-analyzer-6` — `recordPiSpawnCorrelators` is two-pass: every item's dispatch decision is made before any correlator is written, so a refused batch leaves no partial admission evidence; two-item refusal test pins the sibling's correlator as absent.
- `type-design-analyzer-1` — `refuseInconsistentAppendix` (in `issued-request-task.ts`, total over the program vocabulary) refuses an appendix kind the request's program/role does not license, at render time.
- `type-design-analyzer-2` — `renderIssuedRequestTask` refuses attempt-1-with-appendix and attempt-2-without-licensed-appendix; the appendix-less attempt-2 render exists only through the named `renderIssuedRequestHead` door (Pi's comparison head; the publication core's provisional per-request task), documented as never dispatchable.
- `type-design-analyzer-5` — `options.standalone` is required (and `options` itself), so an unnamed program is not a representable render fact; all callers name it.
- `comment-analyzer-1` — `renderExtractionOnlyTask` docstring names all four production callers (Pi's dispatch check through `renderIssuedRequestHead`, plus the engine's ineligible panel, spec-check-retry and security-verifier paths).
- `comment-analyzer-2` — the curated-surface comment states the route-selection guarantee, not a false output guarantee.
- `comment-analyzer-3` — `standaloneRetryAppendix` docstring no longer references the removed `task` parameter.
- `comment-analyzer-5` — `IssuedTaskRenderInput` doc says "no field is task prose", not "no field is text".
- `code-simplifier-1` — `IssuedTaskRenderInput`, `ExtractionOnlyRenderInput`, `ReviewProgramSpawn` un-exported (no importers anywhere).

## Deferred advisories (published in the policy run)

`silent-failure-hunter-1`, `type-design-analyzer-4`, `architecture-tech-lead-2` (appendix-tail proof → slice 1c),
`type-design-analyzer-3` (typed refusal union vs the tree's string-diagnostic idiom),
`architecture-tech-lead-1` (retry-prompt byte stability), `architecture-tech-lead-3` (standalone from registration → slice 1d),
`code-simplifier-2` (`specCheck` rename needs a caller outside the frozen scope).

## Refuted-finding audit

None — the panel ran no criticals.

## Validation

- `cd engine && bun scripts/typecheck.ts` — clean except the pre-existing `java-syntax.ts` TS7006.
- `bun scripts/lint-project.ts` — no violations.
- `tests/handlers/helpers/programs` + `tests/pi` + `tests/docs` + `tests/pi-extension-review-events.test.ts` + `tests/core` + `tests/handlers/helpers` — green except the 24 pre-existing Java-family `owner-verification-*` failures documented on main.

## Declared vs observed

All grouping, root causes and scope statements above are DECLARED. The registered remediation run's own check execution, candidate audit and index installation are what the engine observes.
