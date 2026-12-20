# Plan — loom#258 slice 1b: one composition for the complete issued text

Issue: https://github.com/peterstorm/loom/issues/258
Parent plan: `2026-11-26-issue-258-review-request-marker.md`
Status: LANDED as PR #269 — C1–C5 (`4f69a56f`…`2ecc03e7`), registered review rf-pr269-slice1b-1 (0 criticals, 23 advisories → 16 accepted / 7 deferred, policy run rf-pr269-slice1b-1-policy), remediation rf-pr269-slice1b-1-rem installed the verified index (`not-required`), remediation commit `2ecc03e7`; MERGED as `e9ea6bbd` at 2026-11-28T20:03:52Z. Slices 1c (appendix observation totality) and 1d (standalone from the registration) carry the deferrals.
Branch: `fix/258-slice-1b-one-composition`, off current `origin/main`.

## 1. Where slice 1 stopped

Slice 1 made two facts of the issued text authoritative: the instruction
(`issuedRequestInstruction`, total over `ORCHESTRATION_PROGRAMS` via ts-pattern
`.exhaustive()`) and the Task/Wave binding (`taskBindingLine`, from the packet's
own subject). It migrated exactly the two attempt-1 Wave emission sites, and said
so in the module header. Everything else still composes its own text:

| # | Site | Instruction | Appendix | Appendix source |
|---|---|---|---|---|
| 1 | `wave-review-retries.ts:222` Wave reviewer attempt 2 | literal copy of `WAVE_RETRY_INSTRUCTION` | `renderCurrentWaveRetryTask` | packet section `wave-review-attempt-1-rejection` (v2); none (v1) |
| 2 | `wave-review-retries.ts:363` spec-check attempt 2 | literal copy of `SPEC_CHECK_RETRY_INSTRUCTION` | `specCheckRetryDiagnostic(attemptOneFailure)` | **State File** `spec_check.error` |
| 3 | `refutation-requests.ts:22` panel attempt 1 + 2 | literal copy of `REFUTATION_INSTRUCTION` | `refutationRetryTask` | caller: durable panel event (`refutationRejectionDiagnostic`) |
| 4 | `security-verification.ts:340` | `VERIFIER_INSTRUCTION` (second composer of the same sentence) | — | — |
| 5 | `standalone.ts:787` roster re-spawn | `REVIEWER_RESULT_INSTRUCTION` (same constant) | `standaloneRetryTask` | standalone machine `pending[].rejectionDiagnostic` |
| 6 | `pi/review-run-authority.ts:492` extraction-only re-render | `REVIEWER_RESULT_INSTRUCTION` for **every** attempt | none | — |

What this costs, concretely:

- Four instruction sentences exist twice (each handler copy is byte-identical to
  its arm in `core/issued-request-task.ts` today, which is the only reason the
  three attempt-1 migrations were invisible).
- Site 6 renders the *attempt-1* instruction for an attempt-2 request. The issued
  retry task therefore does not start with the render, `canonicalSpawnTaskText`
  takes its `render-fallback` arm, and the child is dispatched **without its
  retry appendix and without its binding line**. That is the attempt-2 half of
  the defect slice 1 fixed for attempt 1 — tolerated today only because a retry
  reservation derives no Task binding from the retry text.
- The `LOOM_REVIEW_CONTEXT: standalone` fact is recovered from the *text*
  (`hasStandaloneReviewContext(item.task)`) instead of from the registration —
  a render fact whose second home is the thing it is supposed to verify.
- No renderer takes "the whole text" as a value, so slice 2's hook has nothing
  total to call: it would have to re-implement four appendices.

## 2. The invariant slice 1b establishes

> `renderIssuedRequestTask` is the only function that produces issued-task text,
> and it takes no text. Callers observe facts — the request authority, the joined
> emission authority, the typed retry appendix — and never a string that reaches
> the task. Issuance and re-render call the same function with the same
> observations, so there is nothing to drift between them.

Three moves, in this order, because each is independently green and the third
needs the second:

1. **No instruction parameter.** Merge `renderSpawnTask` and
   `renderReviewProgramSpawn` into `renderIssuedRequestTask` (one input object;
   `emissionAuthority: RegisteredReviewProgram | null`, null = archived route).
   The instruction is `issuedRequestInstruction(authority)` and nothing else.
2. **Appendix as data.** `RetryAppendix` is a closed union of *facts*
   (`none | wave-reviewer-retry | spec-check-retry | refutation-retry |
   standalone-retry`); one function in `core/issued-request-task.ts` writes its
   text, keyed on the issued route. The four appendix functions in
   `core/reviewer-retry.ts` are called from there and nowhere else.
3. **Equality, not a prefix.** The Pi extraction-only re-render calls the same
   renderer and compares for equality; `canonicalSpawnTaskText`'s fallback arm
   and `hasStandaloneReviewContext` retire, and `standalone` is derived from the
   parsed registration.

Composition order is fixed and load-bearing:
`renderSpawnTaskText(facts)` → `"\n" + appendixText(route, appendix)` → binding
line **last**. The binding is the publication suffix, so it stays the last bytes
— which is what makes the Pi equality check meaningful.

## 3. Commits

Each commit is green alone (`npm run verify`), on one branch, one PR.

### C1 — the instruction stops being a caller fact

| File | Change |
|---|---|
| `core/issued-request-task.ts` | `RetryAppendix` (this commit: `none` only), `renderIssuedRequestTask(input)` input object, instruction from the authority, binding last |
| `handlers/helpers/programs/spawn-task.ts` | delete `renderSpawnTask` + `renderReviewProgramSpawn`; `observeSpawnTaskFacts` takes the derived instruction, never a parameter |
| `wave-review-retries.ts` | sites 1, 2 through the renderer; literals deleted; appendix still applied at the site (C2 moves it) |
| `refutation-requests.ts` | site 3 through the renderer |
| `security-verification.ts` | site 4 through the renderer; `VERIFIER_INSTRUCTION` deleted |
| `standalone.ts` | site 5 through the renderer; `REVIEWER_RESULT_INSTRUCTION` import dropped |
| `pi/review-run-authority.ts` | site 6 through the renderer (still prefix-compared in C1; equality is C3) |

Deliberate text deltas — exactly three, each with its own test:

| Site | Today | After | Why |
|---|---|---|---|
| 1, Wave reviewer attempt 2 | no binding line | `\nReview Task T1.` | the retry now names the Task its capture re-derives; the binding is a fact of the packet, not of the path |
| 2, spec-check attempt 2 | no binding line | `\nSpec-check Wave N.` | same, for the slot the attempt-1 renderer already binds |
| 6, Pi extraction-only re-render | attempt-1 instruction, no appendix, no binding | the issued retry text | C3 makes it equality; in C1 a retry still falls back, now to the *retry* instruction instead of the attempt-1 one |

Nothing else changes a byte. The three duplicated sentences are proven equal
before deletion (P0-1), not by eye.

### C2 — the appendix has one writer

| File | Change |
|---|---|
| `core/issued-request-task.ts` | `appendixText(route, appendix)` calling `renderCurrentWaveRetryTask` / `specCheckRetryDiagnostic` / `refutationRetryTask` / `standaloneRetryTask`; `renderIssuedRequestTask` composes base → appendix → binding |
| the four sites | pass the typed appendix they already derive; no text crosses the boundary |

Zero text deltas. The site-level `[task, x].join("\n")` shapes move into
`appendixText` verbatim, which the goldens pin (including `standaloneRetryTask`'s
double newline).

### C3 — the re-render is an equality

| File | Change |
|---|---|
| `pi/review-run-authority.ts` | compare the re-render against the issued task for equality; a difference is a refusal naming the request and both digests, not a silent fallback |
| `core/spawn-task-text.ts` | `canonicalSpawnTaskText` and its `CanonicalSpawnTask` union retired (no other caller) |
| `handlers/helpers/programs/spawn-task.ts` | `standalone` derived from the parsed registration's kind; `SpawnTaskRenderOptions` retired |

This is the commit that fixes the extraction-only attempt-2 dispatch (P0-5
confirms it is live; if it is not, the equality still lands and the test asserts
the appendix survives).

### C4 — the words the review deferred

The three deferred comment findings are correct *today* and become stale with
C1–C3, so they are written once, last: the `issued-request-task` header's scope
claim, the "cannot disagree" guarantee qualified to renders through the module,
`spawn-task.ts`'s caller list (it still names `publishLegacyInitialBatch`), and
the `canonicalSpawnTaskText` doc that describes a fallback which no longer
exists. Plus derived counts in `docs/feature-guard-map.md` (test files, and the
`engine/` row if a module is added).

## 4. Preconditions to verify before the first edit (P0)

Each one is a fact this plan asserts. If one fails, the plan changes as stated —
none of them is discovered mid-edit.

| # | Verify | If it fails |
|---|---|---|
| 1 | `VERIFIER_INSTRUCTION`, `REFUTATION_INSTRUCTION`, both retry literals are byte-identical to their `issuedRequestInstruction` arms | a test asserts equality first; a real difference is a bug to fix before consolidating, not a silent text change |
| 2 | `reviewerEmissionEligible` covers only `standalone-review`/`wave-gate` roles, so `standalone` cannot come from the reviewer observation for `refutation-panel`/`security-verification` | read the registration for every render (`standalone = registration.kind === "standalone-review"`), which is the preferred form anyway |
| 3 | every program that renders a spawn task runs with a parsable registration | keep `standalone` as a typed input for the runs that have none, documented |
| 4 | nothing in `pi/` or `engine/src/handlers/` parses `Review Task` / `Spec-check Wave` back out of a task | the delta tests must assert the parser still admits the new attempts-2 text |
| 5 | an extraction-only attempt-2 request today reaches Pi admission with its appendix replaced by the attempt-1 instruction | the C3 test asserts the appendix survives instead of a fixed defect |
| 6 | all test call sites of the two retired functions (8 files, ~25 sites) are mechanical renames | budget the two emission suites (`spawn-task-emission`, `emission-program-path.integration`) as the real migration |

## 5. Tests

The slice's proof is text equality, so goldens come first:

- **Golden per program and attempt**, captured from the pre-change code and
  asserted after: Wave reviewer a1/a2, spec-check a1/a2, refutation a1/a2,
  standalone a1/a2 (schema 1, 2, 3), security verifier, architecture panel. The
  three C1 deltas are asserted as the *only* diffs, by name, in the same suite —
  a fourth diff fails.
- **Mutation check** (as in slice 1): revert `issuedRequestInstruction` to a
  single reviewer sentence and confirm the table goes red; make
  `observeTaskBinding` return `none` and confirm exactly the binding rows go red.
- **`issuance-text-composition.test.ts` strengthened**: no source outside
  `core/issued-request-task.ts` spells an instruction sentence, and no source
  passes a string where the renderer takes facts (the type system already
  enforces the latter; the scan pins the sentences, which a type cannot). Run
  against `origin/main`'s tree to prove it fails there.
- **Pi admission**: one extraction-only attempt-2 request through the real
  admission path, asserting the child's task equals the issued task, appendix and
  binding included.
- **Runtime binding suite** (`issued-request-binding.test.ts`) unchanged and
  green — it is the attempt-1 oracle.

## 6. Risks

| Risk | Mitigation |
|---|---|
| A text delta is not inert on some consumer | P0-4; and the three deltas only *add* a binding the attempt-1 renderer already emits, to sites whose reservation is attempt-keyed |
| `appendixText` reproduces the join shape off by one newline | the golden suite pins each of the four shapes exactly; an off-by-one is a red test, not a shipped prompt |
| Deleting `renderSpawnTask`/`renderReviewProgramSpawn` churns ~25 test call sites | mechanical, and the two emission suites were written against the seam, so they migrate to authorities + route assertions (which is what they actually test) |
| Registration-derived `standalone` on a run with no registration | P0-2/P0-3 decide before the edit; the fallback is a typed boolean, never text |
| A retry appendix depends on a mutable source | not fixed here: C2 moves the *writer*, not the *observation*. Making every appendix observable from protected state is slice 1c, stated in §8 |

## 7. Verification

Local red is not signal (29 pre-existing failures on `main`). CI is the oracle:

`gh workflow run ci.yml --ref fix/258-slice-1b-one-composition` after each push
(the `pull_request` synchronize events do not reliably create runs), then
`gh run watch`. Locally, only the touched suites:
`cd engine && env -u PI_CODING_AGENT npx vitest run tests/core tests/handlers/helpers/programs tests/pi tests/docs`.

## 8. Acceptance

1. `renderIssuedRequestTask` is the only function producing issued-task text; no
   parameter anywhere is a string that reaches the task.
2. The golden table holds: three named deltas, nothing else.
3. The Pi extraction-only admission of an attempt-2 request dispatches the issued
   retry text byte-for-byte, appendix and binding included.
4. `canonicalSpawnTaskText` no longer exists and no render recovers a fact
   from the text it is verifying — with one deferred exception: Pi still reads
   the `standalone` marker from the issued text to select the render it compares
   against (slice 1d below). Every engine-side render takes it as a typed input.
   `hasStandaloneReviewContext` survives for the result path (`subagent-stop`),
   where the child's echoed text is the only evidence.
5. The scan fails on `origin/main` and passes here.
6. CI green; the review's 9 deferrals are down to the 1 belonging to its own
   change (`code-simplifier-3`, `withBatchSubjects` reshape).

## 9. Out of scope

- **Slice 1d — `standalone` is a fact of the registration, not of the text.**
  Pi's extraction-only dispatch reads the marker from the issued task to choose
  the render it compares against. That narrows the comparison (the render must
  still reproduce the issued head byte for byte) but leaves the fact with two
  homes. Deriving it from the durable registration needs the transport fixtures
  to register the program they publish as (they register wave-gate and publish
  on the standalone label), which is the fixture rewrite this slice budgets
  rather than smuggles.


- **Slice 1c — totality of the appendix observation.** C2 makes the appendix a
  value with one writer; it does not yet make it *observable from protected
  state*. Three sources remain caller-read: the State File's `spec_check.error`
  (mutable), the durable panel event store (`handle.readEvents()` is async, so it
  cannot be observed inside a sync render), and the v1 Wave reviewer reason
  (only in the attempt-1 transcript). Slice 2's hook needs those before a
  retry's marker can expand; attempt-1 requests need none of them, so the marker
  can land after 1b for attempt-1 batches and wait for 1c for retries. Deciding
  the v1 fallback (transcript-derived vs the fixed unattributed notice) is 1c's
  first question.
- `withBatchSubjects` reshape (`code-simplifier-3`), branded binding fields
  (`type-design-analyzer` deferral), `--force` flags, and slice 2 itself.

## 10. Blast radius

7 source files (2 core, 4 program drivers, 1 Pi adapter), 8 test files
(~25 call sites), 1 doc. No wire contract, no state-file shape, no protocol text,
no new module — the change is subtractive except for `RetryAppendix`.
