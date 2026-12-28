# Remediation: a Wave Gate reads every file in its graph's project (loom#484)

Source review: `rf-484c`, one critical, upheld 3 to 0.

## Defect

The Wave Gate read the plan and the Lifecycle Machines in the graph's project, but the reviewed files in the process's
repository. Take a graph in checkout A whose reviews are accepted, and a checkout B that holds the reviewed bytes. Edit
a reviewed file in A, then resume the gate from B. The gate compared the accepted reviews with B, saw no drift, and
could complete the Wave over an edit nobody reviewed. `loom status` read A and reported the drift.

## Why it was reachable

`observeReviewedWorkspace` had a default root: `CLAUDE_PROJECT_DIR`, else the repository of the working directory. A
caller that passed no root compiled and read the wrong repository without a word. Status passed a root and the gate did
not, because each built its own readers. The suite receipt did not help: a stale one is run again over A's edited bytes
and can pass. Full-tier lint took no root at all, so its callers had the same fault.

## Invariant

Every file one gate decision reads of a graph's own is read in the one project observed from that graph's State File.
An unknown project refuses. A process directory does not type-check as a root.

## Repair

- `observeReviewedWorkspace`, `runFullTierWaveLint` and `lintSelectedWave` require a `ResolvedBaseDirectory`. The
  fallback `repositoryRootOrWorkingDirectory` is deleted.
- `gateObserversIn(project)` builds the plan, Lifecycle and reviewed-bytes readers for both the gate and status.
- Each entry point observes the project once and passes its root on:

| Entry point | Reviewed bytes or lint read before | Now |
| --- | --- | --- |
| start: carry, rosters, lint | the process's repository | the graph's project |
| start: runtime seams, settled code | the working directory | the graph's project |
| review requests and their installation | the process's repository | the graph's project |
| resume: readiness, before and under the lock, and the final lint | the process's repository | the graph's project |
| restart | the process's repository | the graph's project |
| reopening a completed Wave | the process's repository | the graph's project |
| advisory disposition | the process's repository | the graph's project |
| `helper lint-wave-gate` | the process's repository | the graph's project |
| completion suite lint | the Run Directory's repository, by changing directory | the same root, as an argument |
| status, and approval through `decide` | the graph's project | unchanged, through the shared adapter |
| settlement lint | the attempt's own root | unchanged |

Pi calls none of these readers itself. It reaches them through the engine helpers above.

## Tests

Each entry point runs in a second repository that holds the reviewed bytes while the graph's project was edited, and
must refuse or name the drift. Each also has a case for a project Git cannot name. Run:

- `tests/handlers/helpers/programs/wave-gate-graph-project.test.ts` (status, resume, completion, reopening, review requests, rosters)
- `tests/handlers/helpers/programs/wave-gate-start-project.test.ts` (start: lint, seams, settled code)
- `tests/handlers/helpers/programs/wave-gate-start-succession.test.ts` (start: carry)
- `tests/handlers/helpers/programs/wave-gate-start-settled.test.ts`
- `tests/handlers/helpers/programs/wave-gate-restart-not-carried.test.ts`
- `tests/handlers/helpers/programs/reviewer-protocol-wave.integration.test.ts`
- `tests/handlers/helpers/advisory-disposition.test.ts`
- `tests/handlers/helpers/lint-wave-gate-project.test.ts`, `tests/handlers/helpers/lint-wave-gate.test.ts`
- `tests/handlers/helpers/wave-completion-suite.test.ts`
- `tests/handlers/helpers/accept-plan-design-review.integration.test.ts`, `tests/handlers/helpers/amend-spec.test.ts`
- `tests/handlers/helpers/wave-spec-check-scope.test.ts`, `tests/handlers/helpers/orchestration.test.ts`
- `tests/handlers/check-lifecycle-artifacts.test.ts`, `tests/handlers/i6-settlement.matrix.test.ts`
- `tests/orchestration/graph-project.test.ts`, `tests/orchestration/spec-index-observation.test.ts`
- `tests/orchestration/task-implementation-brief.integration.test.ts`
- `tests/pi-extension-review-events.test.ts`, `tests/pi/spawn-correlator-review-retries.test.ts`

## Advisories

Done: `observeSpecIndex`, `currentPlan` and `lockedAcceptanceProblem` take the resolved root, under that name; a
relative `--from` is pinned to the operator's directory; the brief observes its project through `observeGraphProject`,
and its refusal now names the graph as well as the cause; the four wrong comments and rows are corrected.

Left:

- One opaque authority value for `GraphPlan` and `CollectedAdmissionAuthority`. `observeGraphPlan` is already the one
  place that builds the pair. Hiding it changes the interface of admission, population, validation and the decompose
  stop, and of their fakes: a deepening of its own.
- The canonical place in `GraphProject`'s kind. One consumer needs it, `manifestPlacementRefusal`, and it needs the
  State File path for its sentence anyway.

## Rejected alternatives

- Pass a root at line 57 only. The other entry points would keep the default, and the next caller would meet it again.
- Keep the default and make it the graph's project. The reader is not told which graph its Tasks belong to.
- Refuse to run a gate outside its project. Running from another checkout with `LOOM_STATE_PATH` is supported.
- Change into the project's directory first, as the suite lint did. It changes the whole process while other work runs,
  and a reader that forgets it still compiles.
