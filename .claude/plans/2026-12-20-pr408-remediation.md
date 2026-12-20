# PR #408 remediation plan

- **Branch:** `fix/399-lock-contention`
- **Review run:** `.claude/reviews/review-and-fix-runs/run.pr408-review`
  - locator `/home/peterstorm/dev/claude-plugins/loom-399-spawn-width/.claude/reviews/review-and-fix-runs/run.pr408-review`
  - result digest `858eccea9b9e08ceeca9dd2d54880707cbfd16e220b93694e159a925d5c46d28`
- **Frozen review scope (14 paths):**
  `docs/adr/ADR-0155-a-lock-wait-is-bounded-by-the-queue-not-by-a-count-of-tries.md`,
  `docs/adr/README.md`, `docs/engine-internals.md`, `docs/feature-guard-map.md`,
  `engine/src/core/lock-wait.ts`, `engine/src/handlers/task-execution.ts`,
  `engine/src/utils/lock-contention.ts`, `engine/src/utils/lock.ts`,
  `engine/src/utils/no-follow-fs.ts`, `engine/tests/core/lock-wait.property.test.ts`,
  `engine/tests/handlers/task-execution-registration-failure.test.ts`,
  `engine/tests/orchestration/anchored-lock-liveness.test.ts`,
  `engine/tests/utils/lock-contention.integration.test.ts`, `engine/tests/utils/lock.test.ts`
- **Reviewer roster (7):** code-reviewer, silent-failure-hunter, pr-test-analyzer,
  type-design-analyzer, comment-analyzer, architecture-tech-lead, code-simplifier.
  silent-failure-hunter and type-design-analyzer were retried once by the engine
  (read coverage incomplete on attempt 1); both attempt-2 results were admitted.
- **Result:** 0 surviving criticals, 0 refuted criticals, 15 advisories.

## Surviving-critical dispositions

None. No Declared Repair Groups and no critical remediation checks are needed
(`defectFamily: {"kind":"not-required"}`).

## Refuted-finding audit

None (no critical findings were emitted).

## Advisory dispositions

Published in `.claude/reviews/review-and-fix-runs/run.pr408-policy`
(disposition digest `08a14b2b5fc24e703d5a2e957b8fc8e500fa340699b8cdc02f3af4ca46510c36`),
all 15 origins in canonical inventory order: 14 accepted, 0 deferred, 1 dismissed.

| Finding ID | Decision | Fix / reason |
|---|---|---|
| silent-failure-hunter-1 | accepted | `registrationFailureMessage` branches on `contention.kind`: resend at once after a ceiling; after a stall, wait for or clear the named holder. |
| pr-test-analyzer-1 | accepted | lock.test: a dead-pid owner's generation is retired and the lock acquired, async and sync. |
| pr-test-analyzer-2 | accepted | anchored-lock-liveness: an empty owner is waited on (`holder: ""`), never recovered, left in place. The post-publish release path is reachable only by a race and unchanged from origin/main apart from its reported holder: no staged test. |
| pr-test-analyzer-3 | accepted | `LockedRegistrationRefusal` exported for its test; its unprefixed block is pinned. |
| pr-test-analyzer-4 | accepted | Both real locks: live owners rotating every 40 ms give up at the ceiling, never as stalled. Driver tests pin the same through a scripted clock. |
| type-design-analyzer-1 | accepted | `LockWait` is branded; only `beginLockWait` and `stepLockWait` mint it. |
| type-design-analyzer-2 | dismissed | The start state's `null` is "nothing readable seen yet" by design; a first null is no hand-off, a null after a holder is one (pinned). A tagged union adds a state no behavior depends on. |
| type-design-analyzer-3 | accepted | `LockContentionError` takes a discriminated `LockIdentity` (`lock-file` by path, `anchored` by leaf). |
| comment-analyzer-1 | accepted | The stale-check rationale moved onto `attemptLock`. |
| comment-analyzer-2 | accepted | lock.ts header: "an owner observed gone, or whose pid cannot be read". |
| architecture-tech-lead-1 | accepted | `LockWaitClock` seam (now, jitter, sleep, sleepSync): `SYSTEM_LOCK_WAIT_CLOCK` in production, `scriptedLockClock` in tests. |
| architecture-tech-lead-2 | accepted | One driver (`waitForLock` / `waitForLockSync`) owns step, sleep and the typed give-up; each lock supplies only its attempt function. |
| code-simplifier-1 | accepted | Integration contenders are `it.each` rows over one script builder. |
| code-simplifier-2 | accepted | `FAST_LOCK_WAIT`, `SHORT_CEILING_LOCK_WAIT`, `pause` live in `tests/fixtures/lock-wait.ts`. |
| code-simplifier-3 | accepted | Subsumed: the driver's loops are `while` loops over one `advance` call. |

## Support paths (outside the frozen scope)

- `.claude/plans/2026-12-20-pr408-remediation.md` (this plan)
- `engine/tests/fixtures/lock-wait.ts` (shared lock-wait fixtures)
- `engine/tests/utils/lock-contention.test.ts` (driver tests through a scripted clock)

## Validation

- `cd engine && bun scripts/typecheck.ts`
- `cd engine && npm run lint`
- `cd engine && npm test` (unit + smoke)
