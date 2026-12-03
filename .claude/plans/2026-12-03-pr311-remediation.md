# PR #311 remediation (loom#301, #227): reservation liveness

- Branch: `fix/301-reservation-liveness`, reviewed head a1358bc4.
- Review was split by read-coverage size into two runs:
  - `rf-311-1a` covers source, docs and config (48 files). It found 0 criticals and 20 advisories. Two slots were retried once for read coverage; both retries were admitted.
  - `rf-311-1b` covers the tests (27 files). It found 0 criticals and 6 advisories. One slot was retried once.
- Policy publications: `rf-311-1a-policy` and `rf-311-1b-policy`. Every one of the 26 advisories was accepted.
- Surviving criticals: none. Refuted criticals: none. Defect family: not-required.
- Remediation source run: `rf-311-1a`. Every dirty path outside its frozen scope, including all test paths that run 1b reviewed, is named in `supportPaths`.

## Advisory dispositions (DECLARED; all accepted)

### Run 1a: source and docs

| Advisory | Change |
|---|---|
| type-design-analyzer-1, architecture-tech-lead-1, pr-test-analyzer-3 | A typed `UnjudgeableEvidence` replaces the forged `(unjudgeable roster)` agent. Refusals now name the repair. Tests cover an unparseable session, an unreadable roster, a blank roster and host-column round trips. |
| silent-failure-hunter-1 | Session silence treats only ENOENT as absence. Any other stat error makes silence unobservable and is never judged as gone. |
| silent-failure-hunter-2 | An invalid-key unplaceable sidecar becomes unjudgeable evidence instead of being dropped. |
| silent-failure-hunter-3 | `HostStart` is `recorded` or `unrecorded{platform, unreadable}`. The marker `?` and a stderr note are emitted, and the agent is reported as `reuseGuarded: false`. |
| silent-failure-hunter-4 | An unavailable observation holds every reservation as unknown, and the refusal states the reason. |
| pr-test-analyzer-1 | New `host-process.test.ts`, which injects `HostProcessPorts`. |
| pr-test-analyzer-2 | New `graph-agent-observation.test.ts`, which injects `GraphAgentPorts`. |
| type-design-analyzer-2 | `JudgedReclaim` is split from `spawn-withdrawn`. |
| type-design-analyzer-3 | Ids are branded. `reservedAt` is an `IsoInstant`, so NaN cannot be represented. |
| type-design-analyzer-4 | A single clock: every judgment uses `observedAtMs`. |
| architecture-tech-lead-2 | One probe, `GraphActivity`, which is pure (`core/graph-activity.ts`). The refusal and its explanation come from the same observation. |
| architecture-tech-lead-3, code-simplifier-1 | `reclaimableReservations` is deleted. Tests cross the production seam. |
| code-reviewer-1 | There is now one `SILENCE_HORIZON_MS`. The config alias was deleted because lint forbids alias exports. |
| comment-analyzer-1, comment-analyzer-2 | The release wording is corrected in the refusal note, ADR-0123, ADR-0115 and both recovery docs. The reservation-liveness header is corrected. |
| code-simplifier-2 | `describeCause` is shared from utils. The machine lint allow list was extended. |
| code-simplifier-3 | Narrowing uses `isRecord`, with no casts. |

### Run 1b: tests

| Advisory | Change |
|---|---|
| pr-test-analyzer-1 | End-to-end cases: an unreadable transcript holds, `agent-silent` reclaims, and an unavailable observation blocks with its reason. |
| architecture-tech-lead-1 | An executing Task without an authority is refused at load (ADR-0098). This is recorded in ADR-0123 and pinned by a test. |
| architecture-tech-lead-2, code-simplifier-1 | `heldReservation` and `heldAuthority` are the one held-reservation fixture, with options. |
| code-simplifier-2 | The roster line is built by `piGrantRosterLine` and parsed by `piGrantIdOf`. |
| code-simplifier-3 | `pastStartWindow` is hoisted. |

Also fixed: `task-addition-operations.ts` checked the probe's result by truthiness under the lock. It now checks `.kind === "held"` and names the holders.

## Validation (operator runs)

- Typecheck: clean.
- Lint: no violations.
- `tests/docs`: 123/123.
- Full unit suite: 23722 passed, 2 skipped.
