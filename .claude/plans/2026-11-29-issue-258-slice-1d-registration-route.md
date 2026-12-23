# Plan — loom#258, slice 1d: the standalone fact is the registration's, not the text's

Status: LANDED as PR #293, merged `8d05bdaa` (2026-12-01). Parent: `.claude/plans/2026-11-26-issue-258-review-request-marker.md` §4.
Predecessors: 1b (`.claude/plans/2026-11-28-issue-258-slice-1b-one-composition.md`, LANDED — `e9ea6bbd`),
1c (`.claude/plans/2026-11-28-issue-258-slice-1c-appendix-observation.md`, LANDED — `e81219fa`).
Base for this slice: `origin/main` = `e81219fa`. Worktree `~/dev/claude-plugins/loom-258-slice-1d`,
branch `fix/258-slice-1d-registration-route`.

Slice 1b deferred this explicitly (its §9): *"`standalone` is a fact of the registration, not of the text. Pi's
extraction-only dispatch reads the marker from the issued task to choose the render it compares against. That
narrows the comparison but leaves the fact with two homes. Deriving it from the durable registration needs the
transport fixtures to register the program they publish as — which is the fixture rewrite this slice budgets."*
The 1c review round added the deferred advisory `pr-test-analyzer-4` (policy `rf-pr272-slice1c-1-policy-2`): the
Pi-side words dispatch is proven end-to-end only for the refutation arm; the standalone and Wave-reviewer arms have
no dispatch test, so a regression there strands every retry of that program with no failing test.

## 1. The defect, verified in the tree

`LOOM_REVIEW_CONTEXT: standalone` is a **classification fact** about one spawn. It decides:

1. `classifyTaskExecutionSpawn` → `{kind:"standalone"}` vs `non-implementation` (`core/validate-task-execution.ts:55-63`),
   which selects the write-grant mode (`core/pi-write-grant-plan.ts:79-105`: `standalone` → NONE) and the result route
   (`pi/subagent-result-route.ts:180`), and which the spawn guard uses to decide whether a reviewer needs exact
   Task/Review authority (`pi/spawn-lifecycle.ts:352-360`);
2. the witness claim (`pi/spawn-lifecycle.ts:335`);
3. Pi's extraction-only dispatch render, today from the **issued text's own marker**
   (`pi/review-run-authority.ts:552`).

It is currently produced by a **caller-supplied boolean** threaded to the render from eight places, each of which
already holds the parsed registration:

| Site | Boolean | Run's registration |
|---|---|---|
| `programs/request-publication.ts:35` `reviewProgramRoute` / `:39` `legacyLabelRoute` | `program.kind === "standalone-review"` / label stem | the program (or the label for an archived run) |
| `programs/standalone.ts:815` | `true` | `standalone-review` |
| `programs/wave-review-retries.ts:239`, `:388` | `false` | `wave-gate` |
| `programs/wave-review-collection.ts:156` | `false` | `wave-gate` |
| `programs/security-verification.ts:344` | `false` | `security-verification` |
| `programs/refutation-requests.ts:19` (4 callers) | `true` from `standalone.ts`, `false` from `wave-refutation.ts` | the parent drive's program |
| `pi/review-run-authority.ts:552` | **read from the issued text** | the program |

So the fact has three homes: the caller's boolean, the publication label's stem, and the issued text. The label home
is already redundant (`request-publication.ts:35` says so: *"the review-program route reads the run from its
registration's kind, so the effect label is durable effect identity only"*), and the text home is the one that makes
Pi's *verifier* read the thing it is verifying.

The consequence is not theoretical: `issuedTaskForDispatch` accepts any issued task that **begins with the render**
(`core/spawn-task-text.ts:130`). When the render's route comes from the text, a caller that adds the marker to an
ineligible reviewer task (whose only route-dependent byte *is* the marker line — `facts.reviewer === null`, so no
payload-kind line) produces a task that equals the fresh render, is accepted as canonical, and is dispatched and
classified `standalone` — while the run's registration says otherwise. Removing the marker from a standalone
ineligible task has the symmetric effect. The write-grant consequence is bounded (review/verifier roles are not
artifact writers, so `deriveArtifactWriteScope` yields null — `core/artifact-write-scope.ts:149-166` — and a phase
agent carrying the marker is already blocked by `validatePhaseOrder:308`), but the *classification* and the
*dispatch render* must not be a caller's choice.

## 2. The invariant 1d establishes

> **The `standalone` class of an engine-issued task is a projection of the run's durable program registration.** The
> render derives it; the caller cannot supply it; Pi's dispatch derives the same value by calling the same render, so
> producer and verifier read one source. The issued marker stays a *claim* at harness boundaries (phase order, task
> classification, result routing), but it is no longer *issuance authority*.

Corollaries (each becomes a test):

1. **One home.** No render parameter and no label stem carries the classification. `SpawnTaskRenderOptions` and
   `PublicationRoute`/`reviewProgramRoute`/`legacyLabelRoute` are retired.
2. **Registration decides.** For every facade program kind, the emitted marker is `program.kind === "standalone-review"`.
   A render on a run with no readable program registration refuses; the render does not guess.
3. **Text is not authority.** A task whose marker was added or removed in flight is refused at dispatch, naming the
   divergence — the re-render (from the registration) no longer begins the issued bytes.
4. **No production byte deltas.** Every production site's boolean already equals its registration kind (§1); the
   slice changes where the fact is read, not what it says. Fixtures that registered one program and published
   another change, deliberately.

## 3. Commits

### C1 — the render reads the run's program; `options` retires

| File | Change |
|---|---|
| `programs/spawn-task.ts` | `observeSpawnTaskFacts` reads `observedRegistration(handle)` once for **every** render (today only the reviewer-eligible path does, inside `observeReviewerDelivery`), refuses unreadable/invalid/unclaimed with the existing bootstrap messages, and derives `standalone = program.kind === "standalone-review"`. The program is passed into `observeReviewerDelivery` so it does not read again. `SpawnTaskRenderOptions`, `IssuedTaskRenderInput.options`, `ExtractionOnlyRenderInput`'s `Omit` and the `composeIssuedTask` parameter are deleted. The AD-7 program-binding refusal moves to the top of `observeSpawnTaskFacts`, inside the `reviewerEmissionEligible` branch, so it still happens **before** any registration read (the existing test pins that ordering). |
| `programs/request-publication.ts` | `PublicationRoute`, `reviewProgramRoute`, `legacyLabelRoute`, `publishInitialBatch`'s `route` parameter and its `options` deleted; the label is effect identity only. |
| the eight render sites | drop `options`; `refutation-requests.ts`'s `executableRefutationRequests` drops its `standalone` parameter (4 callers). |
| `core/spawn-task-text.ts` | unchanged: `SpawnTaskFacts.standalone` stays the pure fact (now derived once, by the observer). Its doc gains one line: the fact is derived from the run's program, never supplied by a caller. |
| `programs/spawn-task.ts` docs | the "`options.standalone` is the one remaining caller-supplied render fact" paragraph is rewritten. |

Tests (new `engine/tests/handlers/helpers/programs/spawn-task-route.test.ts`):
- **The registration decides the marker** — table over the facade kinds a run can register (`standalone-review`,
  `wave-gate`, `security-verification`, `remediation`, `standalone-disposition`): only `standalone-review` renders the
  marker; every kind renders *without* a caller-supplied route existing.
- **Fail closed** — unreadable bytes, invalid registration, unclaimed run: each refuses with the bootstrap message, for
  an eligible *and* an ineligible request (the ineligible arm is the behavior change: today it never reads).
- **The request's program still binds an eligible render** — the existing `spawn-task-emission.test.ts` refusal arms
  keep their exact messages; the two `emptyRun()` fixtures move to a registered run.

Fixture honesty lands here (the tests above go red until it does):
- `engine/tests/pi-extension-review-events.test.ts`: `piCaptureRun` today registers a **wave-gate** program and
  publishes on the **standalone** label (`:424`, `:476`, `standalone = true`). Reissue it as a genuine standalone run
  through `fixtures/standalone-native-history.ts`'s `startNativeLegacyReview` (it registers a parsed standalone
  program and publishes its own roster requests — the reason a kind swap alone cannot work is
  `reviewer-protocol-resolution.ts:37-46`: a standalone registration must match the request identity against its
  frozen roster). `additionalPiFixtureRequest` publishes another **roster** request instead of minting
  `request:reviewer:10`. The one `standalone: false` caller (`:2709`) keeps an honest wave variant.

### C2 — Pi's dispatch derives the route from the registration

| File | Change |
|---|---|
| `pi/review-run-authority.ts` | `extractionOnlyDispatch` calls `renderIssuedRequestHead` with no route input; the `hasStandaloneReviewContext(issuedTask)` read and its import are deleted. The 11-line doc paragraph that explains the text-derived narrowing (and names slice 1d) is replaced by the new rule: the render reads the run, so dispatch equality is equality of two readings of one durable fact. `registeredStandaloneSchemaVersion` is unchanged (a second read of the same file, on a different layer — noted, not unified). |

Tests (extend `engine/tests/pi/spawn-correlator-admission.test.ts`, which already hosts the refutation mirror):
- **Historical RED (must fail before the change)**: a wave-gate run's issued ineligible reviewer task with
  `LOOM_REVIEW_CONTEXT: standalone` prepended is accepted today (`rendered.startsWith` holds because the render reads
  the marker); after the change it is refused with *"the issued task does not begin with the fresh render"*.
- **Symmetric case**: a standalone run's issued task with the marker removed is refused — the render (standalone, from
  the registration) no longer begins it.
- The existing refutation mirror (dispatch verbatim, refuse with no record, refuse a rewritten tail) stays green.

### C3 — the deferred dispatch mirror: both words arms (`pr-test-analyzer-4`)

New `engine/tests/pi/spawn-correlator-review-retries.test.ts`, one fixture per arm, three cases each — verbatim
dispatch, refusal with no durable record, refusal of a rewritten tail:

- **Standalone** (the arm the advisory deferred): stage it through the production shell —
  `startStandaloneFacade` over a temp repo, a rejected attempt-1 capture, `resumeStandaloneFacade` → the attempt-2
  batch with its journal-backed appendix (`standalone-read-coverage.integration.test.ts:114-128` is the proven
  pattern). Dispatch the retry task through `recordPiSpawnCorrelators` and assert the canonical task is the issued
  bytes; then an attempt-2 reservation with **no** `standalone-result-rejected` event refuses naming both records it
  read; then the same retry with one byte changed in its appendix refuses.
- **Wave reviewer**: the light stored-authority fixture (`wave-attempt-two-stored-authority.test.ts:50-100` +
  `deriveWaveAttemptTwo`) publishes the retry packet that carries the rejection section; register a wave-gate
  program, publish and reserve, then the same three cases. The absent-record case is a retry packet with no
  `wave-review-attempt-1-rejection` section.

These are the tests the advisory asked for; they pass by construction once C1/C2 land, so they are written as mirrors
of the refutation cases (same assertions, different fixture) rather than as RED-first.

### C4 — docs

- `docs/engine-internals.md` (the spawn-task/render paragraph): the classification is the run's registration kind; the
  marker is its projection; dispatch and issuance read one source.
- `docs/feature-guard-map.md`: counts re-derived from the tree (new test file, possibly a new module), never
  hand-incremented.
- `docs/architecture.md` if its spawn-identity row needs the sentence; check, don't assume.

### C5 — distill (apply mode)

Green baseline, one move at a time. Expected candidates: `observeReviewerDelivery`'s now-redundant parameters,
`request-publication.ts`'s remaining route plumbing, and the `ExtractionOnlyRenderInput` type once its only difference
is the missing authority.

## 4. Preconditions to verify before the first edit (P0)

Each is a fact this plan asserts; if one fails the plan changes as stated.

| # | Verify | If it fails |
|---|---|---|
| 1 | Every production site in §1 passes a boolean equal to `run registration kind === "standalone-review"` | that site is a bug: fix it first and record it, do not "update" the site to match the new derivation |
| 2 | **VERIFIED (planning)**: `pi-extension-review-events.test.ts` is the only test publishing on a standalone label while registering another program — every `publishLegacyInitialBatch` label across `engine/tests` is `"standalone-review"`, `"wave-gate-current"` or the one `"standalone-pi-transport-fixture"` (`pi-extension-review-events.test.ts:476`), whose run registers wave-gate (`:424`) | audit the others with the same sweep before C1 |
| 3 | `startNativeLegacyReview` runs against the transport fixture's repo (it reads `src/repair.mjs`, `src/types.ts`, `README.md`; the fixture's repo has only `source.ts`) | write those three files in the fixture setup, or build the current (v2) variant instead |
| 4 | **VERIFIED (read)**: the standalone roster admits the fixture's request ids only as minted (`standaloneRequestId(runId, role, attempt)`) — `reviewer-protocol-resolution.ts:37-46` refuses a request that is not the registered roster's own (`expected === undefined` → "reviewer request differs from the registered standalone roster") | if a hand-built roster is admissible, prefer it (cheaper) and drop `startNativeLegacyReview` |
| 5 | **VERIFIED (probe, `89a28612` tree)**: the injected-marker acceptance is live — an ineligible Wave run's task with `LOOM_REVIEW_CONTEXT: standalone` prepended equals the fresh "standalone" render byte for byte, `hasStandaloneReviewContext` reads true, and `issuedTaskForDispatch` returns `{kind:"issued"}` | if it already refused, C2's test becomes a pin and §1's consequence clause drops |
| 6 | `hasStandaloneReviewContext` has no other consumer inside `pi/review-run-authority.ts` (only `:552`, plus the import at `:23`) | keep the import and narrow its use instead of deleting it |
| 7 | The four `unreadableRegistrationRun()` arms in `spawn-task-emission.test.ts` divide cleanly into "AD-7 ordering, must survive" and "ineligible render, now refuses" | if AD-7's ordering cannot survive the hoist, hoist only the parse and keep the read inside the eligible branch, passing the program down from a separate ineligible read |

## 5. Verification

- `cd engine && bun scripts/typecheck.ts` — clean except the pre-existing `java-parser`/`java-syntax` noise.
- `bun scripts/lint-project.ts` — no violations; baselines re-derived.
- **Full engine suite locally before pushing** (the 1c lesson: two CI rounds were lost to touched-suite-only runs):
  `env $(env | rg -o '^(?:LOOM_PI|PI)_[A-Z0-9_]+' | sed 's/^/-u /' | tr '\n' ' ') -u PI_CODING_AGENT npx vitest run`.
- `tests/docs`; guard-map counts re-derived by script.
- CI green on the branch head (dispatch a run if the PR `synchronize` run is missing — known gap), then merge.
- The review round goes through `/review-and-fix` as a registered run; outcome reported as `repair-checked`.

## 6. Risks and decisions

- **Behavior tightening 1 — ineligible renders now require a registered program.** A run with unreadable or absent
  `program.json` can no longer render a refutation-verifier or spec-check task. Production always has a registration
  at that point (each drive parses it to be driven at all), so the change is fail-closed, not a regression; it is
  documented and tested.
- **Behavior tightening 2 — a modified marker is refused.** An in-flight edit of an issued task's marker now refuses
  instead of being adopted as canonical. This is the point of the slice.
- **Fixture direction.** The transport fixture becomes a genuine standalone run, not a wave run without the marker,
  because the marker is load-bearing for the reserved lifecycle class those tests assert (result routing, witness
  claim, "task state untouched"), and the fixture's own comment already says it intends *"a standalone reviewer run"*.
- **The label keeps its job.** `"standalone-refutation"` / `"wave-refutation"` remain effect-id stems; they stop being
  a route. `recoverOrPublishRefutationRetry`'s `retryLabel` is untouched.
- **One extra registration read per render.** The render already reads a Context Packet per request; a small
  `program.json` read is the same order of cost, and it buys the single source. Pi's `registeredStandaloneSchemaVersion`
  stays a second read on the Pi layer; unifying it would push a program type through the curated surface, which is not
  worth it here.
- **The remaining text readers stay.** `validatePhaseOrder`, `classifyTaskExecutionSpawn`, `subagent-stop`'s
  `standaloneContext`, `store-reviewer-findings`' trusted-prompt check and the witness claim all judge **presented**
  text at a harness boundary — that is their job. 1d removes text *issuance authority* only; the marker's claim status
  is unchanged.
- **No new ADR.** The invariant is the completion of ADR-0099's one-renderer direction; it is recorded in
  `docs/engine-internals.md`.

## 7. Out of scope

- **Slice 2**: the `LOOM_REVIEW_REQUEST` marker, `emitRunAction`, `pi/review-request-expansion.ts`, the Claude Code
  wrapper, protocol text, the ADR, the `inv-12` lint.
- Retiring `hasStandaloneReviewContext` itself (it keeps five harness-boundary consumers).
- The `specCheck` → `securityCheck` rename deferred from 1b.
- Unifying Pi's registry reads (`registeredStandaloneSchemaVersion` + the render's read).
- Any change to the write-grant plan or the result router beyond the fact that their input classification is now
  registration-backed at issuance.
