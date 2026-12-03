# PR #312 remediation (loom#298): red-then-green feedback during the attempt

- **Branch:** `fix/298-red-first-feedback`, reviewed at head 07231f80. origin/main was merged in afterwards as 789f3293.
- **Review run `rf-312-1`:** 0 criticals, 12 advisories.
- **Policy `rf-312-1-policy`:** all 12 accepted.
- No criticals survived or were refuted. Defect family: not-required.

## Advisory dispositions (DECLARED; all accepted)

| Advisory | Change |
|---|---|
| architecture-tech-lead-2, architecture-tech-lead-3, silent-failure-hunter-1, code-simplifier-1 | The guard sequence now has one shell entry, `guardRedThenGreenCall`, returning `admit \| refuse \| stand-down`. `watchRedThenGreenCall` follows the same contract. Fail-open is handled in one place (`failingOpen`, using `describeCause`). Every stand-down gives its reason: unattributed or unparseable session, an ensure that returns null, a refused grant. `mintsOrderFacts` replaces both `WATCHED_TOOLS` sets. |
| type-design-analyzer-1 | `trustedRun` is a union derived from `policy` by `trustedRunOf`. |
| type-design-analyzer-2 | A branded, FileWrite-only `PendingWrites` type that only `pendingWriteFacts` mints. |
| architecture-tech-lead-1 | A new pure module, `core/red-then-green-wording.ts`, shared by the brief and the feedback. |
| pr-test-analyzer-1 | Tests cover every ensure outcome (bound, null, pending/refused, malformed sidecar). |
| pr-test-analyzer-2 | An acceptance test runs Pi's `tool_result` end to end. It checks that a notice is returned for a green run with no implementation write, and `undefined` otherwise. |
| pr-test-analyzer-3 | A shell-level shim test covers the fast path, a missing runtime (exit 0, stdin drained) and the `hooks.json` registration. |
| comment-analyzer-1 | `operations.md` now names the real stand-down channels for each harness. |
| comment-analyzer-2 | The ADR-0124 Consequences are reworded as a projection. |

## Support paths (outside the frozen scope)

- `.claude/plans/2026-12-03-pr312-remediation.md`
- `engine/src/core/red-then-green-wording.ts`
- `engine/src/machine/evidence.ts`
- `engine/src/machine/types.ts`
- `engine/tests/handlers/pre-tool-use/guard-red-then-green-shim.test.ts`

## Validation (operator runs)

- Typecheck and lint: clean.
- Full suite: 23753 passed. 3 failures come from a pre-existing race in `totality-baseline` (ENOENT on a sibling test's temp completion reports); that file passes 27/27 when run alone.
- Targeted: 3077/3077.
- Smoke: all passing.
