# PR #310 remediation (loom#258 slice 4, Claude Code expansion)

- Branch: `feat/258-slice-4-claude-expansion`, reviewed at head 23ec20e3.
- Since the review, main has been merged in as merge commit 954c70d9. That merge brings slice 3 (PR #309) and unifies the design: `EXPANDING_HARNESSES = ["pi", "claude-code"]`, plus a compile-time contract test that ties each harness to its boundary.
- Review run: `rf-310-1`. It found 0 criticals and 14 advisories.
- Policy publication: `rf-310-1-policy`. All 14 advisories were accepted.
- There were no surviving criticals and no refuted criticals. Defect family: not-required.

## Advisory dispositions (DECLARED)

| Finding | Fix |
|---|---|
| architecture-tech-lead-1, type-design-analyzer-2, comment-analyzer-1, code-simplifier-2 | Done in the merge. The boundary path record and the `isHarness` guard are deleted. The typed `EXPANDING_HARNESSES` is the single source. `review-request-boundaries.test.ts` drives each production boundary on a real marker. |
| architecture-tech-lead-2 | `SPAWN_VETOES` holds raw handlers. One central `spawnVetoRoute` expands the marker once, so it is never expanded twice. The entry types moved to the leaf module `spawn-veto-entry.ts` to keep the import graph acyclic. |
| architecture-tech-lead-3 | There is one production adapter binding, `SPAWN_MARKER_EXPANDERS`. |
| type-design-analyzer-1 | The expanded arm carries only `input`. stdin is serialised where it is used. |
| type-design-analyzer-3 | `agent` is `string \| null` on both harnesses, and the refusal names the absent agent. |
| comment-analyzer-2 | feature-guard-map now gives separate reasons for exempting the brief and the review request. |
| comment-analyzer-3 | ADR-0119 states five run reads, one per spawn hook. |
| pr-test-analyzer-1 | Three PostToolUse tests: a malformed marker, an id the run never issued, and an explicit run source. |
| pr-test-analyzer-2 | Two composition-order tests. |
| code-simplifier-1 | Resolved by the merge: one `PACKAGE_ROOT`, and the duplicate test is gone. |
| code-simplifier-3 | `stageReviewRequestRun` takes an optional registration. |

## Support paths (outside the frozen scope)

- `.claude/plans/2026-12-03-pr310-remediation.md`
- `engine/src/handlers/helpers/programs/review-request.ts`
- `engine/src/handlers/pre-tool-use/spawn-veto-entry.ts`
- `engine/tests/handlers/review-request-boundaries.test.ts`
- `engine/tests/pi/review-request-expansion.test.ts`
- `pi/review-request-expansion.ts`
- `pi/review-run-authority.ts`

## Validation (operator runs)

| Check | Result |
|---|---|
| Typecheck | clean |
| Lint | clean |
| Full suite | 23709 passed, 1 failed (an acyclic-import test, fixed afterwards) |
| Reruns after the fix | affected suites green; docs and acyclic 129/129 |
| `npm run test:smoke` | all passing |
