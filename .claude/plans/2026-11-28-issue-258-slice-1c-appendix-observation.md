# Plan — loom#258, slice 1c: the appendix is observed, not remembered

Status: LANDED as PR #272, merged `e81219fa` (2026-11-29). Parent: `.claude/plans/2026-11-26-issue-258-review-request-marker.md` §4.
Predecessor: `.claude/plans/2026-11-28-issue-258-slice-1b-one-composition.md` (LANDED — PR #269, merge `e9ea6bbd`).

Slice 1b made the attempt-2 appendix **a value with one writer**: `RetryAppendix` is a closed union, `appendixText`
(`core/issued-request-task.ts:171`) is the only function that turns it into words, and `refuseInconsistentAppendix`
refuses an appendix the request's program/role does not license. What 1b did **not** do is make the appendix's
*variable text* a fact of durable evidence. That is 1c, and everything slice 2 needs depends on it: the marker hook
must render a complete attempt-2 task from (run directory, registration, protected state) alone, at hook time, for
every program.

## 1. The defect, verified in the tree

An attempt-2 appendix names *why* attempt 1 was refused. On the pass that discovers the rejection the diagnostic is
derived from durable evidence. On a later resume that only **re-issues** an already-recorded retry, three of the five
arms lose that derivation and substitute something weaker:

| # | Site | What a re-issue emits today |
|---|---|---|
| 1 | `programs/wave-review-retries.ts:224-235` | `{kind:'unattributed'}` → the fixed notice `"Attempt 1 was rejected; correct the packet evidence contract."` (`core/reviewer-retry.ts:255`) |
| 2 | `programs/standalone.ts:708-710` | the checkpoint projection's `rejectionDiagnostic` field — a field the codec itself says authenticates nothing (`core/standalone-review-checkpoint.ts:3-5`), tolerated as legacy at `:107-125`, written at `core/standalone-review.ts:1514` |
| 3 | `programs/wave-review-retries.ts:358-366` | the State File's `spec_check.error` — protected, but a *current* state read, not a fact of attempt 1; only its `cause:"transcript"` arm is re-derivable from bytes (`core/spec-check.ts:229`) |

The other two arms are already evidence-derived on every pass and are the model to copy:

- **security verification** recomputes each slot from the run directory every drive (`core/security-verification.ts:684-695`,
  "so nothing about it needs a checkpoint");
- **refutation** re-renders from the panel's durable `refutation-verdict-rejected` event (`programs/wave-refutation.ts:156`,
  `core/reviewer-retry.ts:125`);
- **Wave reviewer** (the good half) re-derives the parser reason from the durable attempt-1 transcript
  (`core/wave-reviewer-transcript.ts:40` `reviewerRejectionReason`) and carries it in the frozen packet section
  `wave-review-attempt-1-rejection` (`programs/wave-review-retries.ts:55`), byte-validated by
  `parseWaveRetryDiagnosticSection` (`core/reviewer-retry.ts:299`) — a label is not authority, the bytes are.

Two structural facts make this the *only* remaining hole:

- a **standalone retry has no durable record of its issued text at all**: the retry batch is not separately published;
  `programs/standalone.ts:770-800` re-renders each missing retry's task on demand from the frozen roster authority
  plus the observation. So the observation, not the text, is what must be total.
- `BatchPublishedReceipt` carries `authority` + `context` only (`core/orchestration-contract/publication.ts:92-107`) —
  no task bytes, by design. Pi's dispatch check therefore compares the parent's copy against a **fresh render**
  (`pi/review-run-authority.ts:483`, `:529`), which is why the render must reproduce attempt 2 exactly.

## 2. The invariant 1c establishes

> **An attempt-2 appendix is the words a durable rejection record produces when re-observed.** No path emits an
> appendix that no durable record licenses; no path emits a generic notice where a record exists; and a request with
> no durable rejection record is refused, never guessed.

Corollaries (each becomes a test):

1. **Totality.** For every program × rejection class, the appendix is derivable from the run directory (+ registration,
   + the protected State File for spec-check) with no in-memory carry-over. Re-observing in a fresh process yields the
   same bytes, at the same engine revision.
2. **No silent degradation.** `{kind:"unattributed"}` and `diagnostic: null` stop being reachable for a request whose
   attempt-1 evidence exists; where it does not exist, the drive refuses with the missing evidence named.
3. **Pi proves what it dispatches.** The dispatch check stops at *prefix + appendix-shaped tail*
   (`core/spawn-task-text.ts:114`) and becomes *head equality + appendix equality*, because the engine can now observe
   the same appendix Pi would.

## 3. Decision table (program × record → derivation → licensed appendix)

| Program | Durable rejection record | Derivation (re-observed each drive) | Appendix kind |
|---|---|---|---|
| standalone-review | captured attempt-1 transcript (`handle.readTranscriptBytes`) | `admitStandaloneReviewerResult` (`programs/standalone-evidence.ts:695`) — exactly what Phase A already does at `standalone.ts:665-671` | `standalone-retry` |
| standalone-review | durable capture-rejection tombstone (`durableCaptureRejection`, `programs/durable-requests.ts:173`) | the tombstone's diagnostic | `standalone-retry` |
| wave-gate (reviewer) | frozen packet section `wave-review-attempt-1-rejection` | `parseWaveRetryDiagnosticSection` | `wave-reviewer-retry` |
| wave-gate (reviewer, v1 packet with no section) | captured attempt-1 transcript | `reviewerRejectionReason` + `applyReviewResolution` | `wave-reviewer-retry` |
| wave-gate (spec-check) | captured attempt-1 spec-check transcript (`cause:"transcript"`) | `parseSpecCheckOutput` + `reconcileSpecCheck` with the epoch floor | `spec-check-retry` |
| wave-gate (spec-check) | protected `spec_check` record for `cause:"settled-floor"` / `"projection-unavailable"` | the protected `error` text, accepted only because the cause says the bytes cannot produce it | `spec-check-retry` |
| refutation-panel | durable `refutation-verdict-rejected` event | `refutationRejectionDiagnostic` (already) | `refutation-retry` |
| security-verification | captured attempts + tombstones | `decideVerificationSlot` (already) | `security-verifier-retry` |
| architecture-panel | — | none licensed | `none` |

**The v1 question, decided:** a v1 Wave retry packet with no section is observed from the transcript, never from the
unattributed notice. `reviewerRejectionReason` already takes the issued protocol, so v1 is reachable; the notice survives
only as an error the drive cannot construct a retry without evidence — not as an appendix.

## 4. Design: one observation, one composition

- **One observation entry point.** `engine/src/handlers/helpers/programs/retry-appendix-observation.ts`:
  `observeRetryAppendix(input: { handle, authority, registration, graph? }) → DomainResult<RetryAppendix, string>`,
  `ts-pattern`-exhaustive over `authority.program` × `authority.role` × `authority.attempt`. Attempt 1 → `{kind:"none"}`.
  It imports **core + the run-directory port + `standalone-evidence` only** — never a driver volume — so no import cycle
  (`standalone.ts` → observation → `standalone.ts` is the cycle to avoid). Where a derivation currently lives in a driver,
  the pure part moves to core first (the deepen move: the seam belongs at core's edge).
- **One composition, unchanged.** `renderIssuedRequestTask` still takes a `RetryAppendix` and stays pure. The observation
  runs one frame above it, in the drive, and its value is the only appendix any drive passes.
- **Pi dispatches what the engine observed.** `extractionOnlyDispatch` becomes `async` (its caller
  `recordPiSpawnCorrelators` already is, `pi/review-run-authority.ts:415`) and calls `observeRetryAppendix` for attempt 2,
  then `issuedTaskForDispatch(renderedHead, issuedTask, observedAppendixText)` — equality, reusing `firstDivergence` for
  the refusal message. Pi already builds a `StateManager` for spec-check spawns (`pi/spawn-lifecycle.ts:346`), so the
  spec-check arm's TaskGraph dependency is an existing edge, not a new one.
- **The checkpoint stops carrying prose.** `rejectionDiagnostic` leaves `StandaloneReviewMachineState`; the codec keeps
  parsing it (legacy tolerance already exists, `:107-125`) and discards it. The re-issue path re-derives instead. Net
  effect: the checkpoint goes back to being pure projection with no diagnostic field that cannot authenticate itself.
- **Spacing gets an owner.** `composeIssuedTask` joins with one newline (`programs/spawn-task.ts:368`) and three writers
  begin with a blank line (`standaloneRetryAppendix`, `refutationRetryAppendix`, `securityVerifierRetryAppendix`) while
  the Wave and spec-check writers do not (`WAVE_RETRY_PREAMBLE`). That difference is *deliberate bytes*, not an accident:
  1c states the rule (**the joiner adds exactly one newline; an appendix owns any further separation it carries**) and
  pins it with a per-arm golden rather than unifying to a shape that changes retry prompts.

## 5. Commits

| # | Commit | Content |
|---|---|---|
| C1 | `core: the retry appendix's durable record ADT` | The observation's problem union and the per-arm derivation table in core; unit tests per arm over synthetic evidence. No caller change. |
| C2 | `programs: one observation supplies every retry appendix` | `observeRetryAppendix` + the curated-surface export; `standalone.ts`, `wave-review-retries.ts` (reviewer + spec-check), `refutation-requests.ts`, `security-verification.ts` all consume it. `{kind:"unattributed"}` retired; refusals name the missing record. |
| C3 | `standalone: the checkpoint carries no diagnostic` | Remove the field from state/codec (legacy parse-and-discard), re-derive on the re-issue path. Fixture/golden updates. |
| C4 | `pi: dispatch equality, tail included` | `extractionOnlyDispatch` async + observed appendix; `issuedTaskForDispatch(rendered, issued, appendixText)`; refusals name the first divergent line of the *tail*. Tests: equality accepted, rewritten tail refused, absent record refused. |
| C5 | `docs: the spacing rule and the observation rule` | `docs/feature-guard-map.md` counts if the tree moves; the composition docstring states "one observation, one composition"; retry-spacing rule named where the joiner lives. |

## 6. Acceptance tests

1. **Observation totality, fresh-process semantics** — for each row of §3: build the run-directory state, derive the
   appendix, render, assert the issued attempt-2 task's tail equals `appendixText(...)`; then re-derive from a **new**
   handle over the same directory and assert byte equality. No checkpoint, no session state, no caller string.
2. **No degradation** — a resume that re-issues an already-recorded retry (Wave and standalone) emits the real
   diagnostic, not the notice and not `null`. Each refusal case (record absent) names what is missing.
3. **Pi equality/refusal** — issued bytes accepted; a tail replaced with foreign prose refused; a tail replaced with a
   *different* engine-shaped appendix refused (this is what the 1b shape check could not catch).
4. **The licence still holds** — `refuseInconsistentAppendix` is unchanged in behaviour: attempt 1 → `none` only;
   attempt 2 → the licensed kind only.
5. **Spacing goldens** — one golden per arm pinning the exact separation bytes; zero issued-text byte deltas in C1–C4.

## 7. Verification

- `cd engine && bun scripts/typecheck.ts` — clean except the pre-existing `src/core/owner-verification/java-syntax.ts(236,83)`.
- `bun scripts/lint-project.ts` — no violations (baselines re-derived, not hand-incremented).
- Touched suites: `tests/handlers/helpers/programs`, `tests/pi`, `tests/core/{reviewer-retry,issued-request-task,issuance-text-composition,spawn-task-text}`, `tests/pi-extension-review-events.test.ts`, `tests/docs`.
  Filter the known pre-existing Java-family failures (`owner-verification-*`, ~24).
- CI is the oracle; local runs are only for the touched suites (full-suite env scrub: strip `LOOM_PI_*`/`PI_*`, `-u PI_CODING_AGENT`).
- The review round runs through `/review-and-fix` as a registered run; outcome reported as `repair-checked`, never "proven".

## 8. Risks and decisions

- **Mid-run revision change.** Re-observation is byte-stable *within one engine revision*, not across them. That is
  already the system's stance (`runtime-compatibility.ts` refuses a skewed extension; the parent plan rejects persisted
  emitted bytes), and it is why Pi's equality check is allowed to be strict: a resume under a new revision re-renders the
  same bytes or refuses.
- **Spec-check floor causes.** `settled-floor` / `projection-unavailable` are *decisions*, not transcript parses; the plan
  accepts the protected `spec_check.error` for those two causes only, keyed by `cause` so the fallback cannot widen.
- **`spec_check.error` mutability** is bounded by the epoch: `applyCurrentSpecCheckCaptureRejection` is slot- and
  epoch-scoped (`core/wave-gate-membership.ts:125`) and manual writes are refused while a registered gate owns the wave
  (`decideSpecCheckManualOverride`). The plan states this rather than assuming it silently.
- **Checkpoint legacy.** An in-flight v2 checkpoint written by a pre-1c engine still parses; its field is ignored, and
  re-observation produces the diagnostic again. No migration step, no persisted-bytes compatibility shim.
- **Cycle risk.** The observation module must not import driver volumes; if a derivation cannot be reached without that,
  the pure part moves to core as part of C1 rather than the plan relaxing the rule.

## 9. Out of scope

- **Slice 1d** (deferred from 1b): `standalone` read from the registration rather than the issued text's marker.
- **Slice 2**: the `LOOM_REVIEW_REQUEST` marker, `emitRunAction`, `pi/review-request-expansion.ts`, the Claude Code
  wrapper, protocol text, ADR, `inv-12` lint. 1c exists to make slice 2's retry rendering possible; it adds no marker.
- The `specCheck` → `securityCheck`-style rename deferred from 1b (caller outside that slice's scope).

## 10. Facts verified for this plan (P0)

- `ReviewProgramSpawn`/`head` split and the licensing guard are on merged main (`e9ea6bbd`), read in full.
- Appendix writers: `standaloneRetryAppendix` / `refutationRetryAppendix` / `securityVerifierRetryAppendix` open with a
  blank line; `WAVE_RETRY_PREAMBLE` and `specCheckRetryDiagnostic` do not; the joiner adds one `\n` (`spawn-task.ts:368`).
- `decideVerificationSlot` and `refutationRejectionDiagnostic(submitted.value.recordedEvent)` already re-observe from
  durable state on every drive.
- `reviewerRejectionReason` derives from the durable transcript and takes the issued protocol, so v1 is reachable.
- A standalone retry has no separate publication receipt; the task is rendered on demand (`standalone.ts:770-800`).
- `BatchPublishedReceipt` carries no task bytes; Pi's oracle is a fresh render (`publication.ts:92-107`,
  `pi/review-run-authority.ts:483`).
- `recordPiSpawnCorrelators` is async and the spec-check path already builds a `StateManager` (`:415`, `spawn-lifecycle.ts:346`).
- The checkpoint's `rejectionDiagnostic` is validated on parse, tolerated when absent, and written by
  `core/standalone-review.ts:1514`.

## 11. Outcome (2026-11-29) — slice 1c delivered as PR #272

- Branch `fix/258-slice-1c-appendix-observation`, 12 commits `bb690f71..89a28612` on base `e9ea6bbd`
  (C1 Wave notice arm, C2 spec-check proof, C3 standalone journal-first, refutation journal, frames,
  Pi dispatch equality, docs, distill, spacing goldens, fresh-handle re-derivation, remediation).
- **Registered review round `rf-pr272-slice1c-1`** (7 reviewers, dispatched attempt-2 after a mass
  subagent abort — the abort itself exercised the new machinery: capture rejections journaled as
  `standalone-result-rejected`, retries named the exact failure sentences): **1 surviving critical
  (`code-reviewer-1`), 0 refuted, 24 advisories (23 accepted, 1 deferred)**. Refutation Panel:
  reproduction upheld, intent upheld, security uncertain.
- **Disposition** published at `rf-pr272-slice1c-1-policy-2` (digest `a7871784…`), correcting
  `rf-pr272-slice1c-1-policy` (`pr-test-analyzer-4` accepted→deferred: the standalone dispatch mirror
  needs a parsed standalone-review registration; lands with slice 1d).
- **Critical root cause**: the Wave v2 retry section stores the bounded JSON escape of the raw reason,
  but the section parse returned the escape verbatim — a re-observation escaped twice, the words Pi
  derived never equalled the issued bytes, and every v2 extraction-only Wave reviewer attempt-2
  dispatch was refused. Fixed by making parse the encode's inverse (the bound now admits raw chars
  while their escape fits the budget, so stored bytes are always valid JSON); regression test pins the
  round trip. Also found: escape-then-truncate could store mid-escape bytes no parse could invert.
- **Registered remediation `rf-pr272-slice1c-1-rem2`** (first start `…-rem` blocked on a supportPath
  omission, abandoned with supersession note): `remediation-installed`, check
  `project:retry-appendix-roundtrip` (newly enrolled in `.loom/verification-manifest.json`, wrapper
  `engine/tests/retry-appendix-roundtrip-junit.ts` over the shared `tests/fixtures/junit-report.ts`),
  defect-family assessment **`repair-checked`**. Installed index committed as `89a28612`, pushed.
- Local validation: typecheck clean (pre-existing java noise only), lint 2055 files clean,
  103 core/observation tests, 473 programs+security, 1157 pi, 123 docs (guard-map re-derived:
  973 TS files / ~268.4k lines, 849 executed).
- Deferred from this round: `pr-test-analyzer-4` (standalone/wave Pi dispatch mirror → slice 1d);
  the `specCheck` rename (distill follow-up).
- Next: **slice 1d** (`standalone` from registration + its fixtures), then **slice 2** (the
  `LOOM_REVIEW_REQUEST` marker, `emitRunAction`, Pi expansion, Claude Code wrapper, protocol text,
  ADR, `inv-12` lint).

### CI catch-up (2026-11-29, post-remediation)

The first full CI pass on the remediation commit (`89a28612`) failed three
suites the touched-suite local pass had not covered — a lesson recorded: run
the FULL engine suite locally before pushing a branch this wide:

- the acyclic guard refused the 3-cycle commit B created
  (`spawn-task-text -> reviewer-retry -> issued-emission-capability`):
  `DiagnosticFrame`/`frameText` moved to the leaf `core/retry-appendix-frame.ts`,
  `reviewer-retry` re-exports them;
- the curated-surface guard refused `pi/review-run-authority.ts`'s direct
  observation-volume import: the observers are re-exported through
  `programs/index.ts` (surface list updated);
- the pre-1c checkpoint fixture had attached the retired diagnostic to every
  pending entry — a shape no pre-1c writer produced; the fixture now matches
  the retired writer (sentence on the retried slot, null elsewhere) and a
  companion test pins the restored fail-closed shape checks.

Fixed as `7f2d67cf` (full local suite: 849 files, 21972 passed / 2 skipped,
0 failed; lint 2056 clean; guard-map 628 src files). Also noted: a `monitor`
wrapping `gh run watch --exit-status | tail` masks the exit status — the
"green" PR run had actually failed; watch without pipes.

Round report posted on PR #272 (issuecomment-7259588631). Main had moved
(#274/#275): merged into the branch as `dde20157` (facts cells re-derived over
the merged tree: 631 src/~174.0k, 977 tests/~269.7k, 853 executed; full local
suite 853 files, 22106 passed / 2 skipped, 0 failed; lint clean; docs tests
green before the merge commit was pushed).

## 12. Slice complete (2026-11-29)

**PR #272 MERGED into main as `e81219fa`** (merge commit; head was `dde20157`,
the main-merge). Final chain on `fix/258-slice-1c-appendix-observation`:
C1 `bb690f71` → C2 `85a8ce36` → C3 `aed80943` → refutation journal `1a10f7dd`
→ frames `71f53e64` → Pi dispatch equality `6c88428c` → docs `516887ab` →
distill `7254cd2e` → spacing goldens `f198d4e2` → fresh-handle `3a1c0669` →
facts `1c63279e` → remediation `89a28612` (repair-checked) → CI catch-up
`7f2d67cf` → main-merge `dde20157`.

State at merge: registered round `rf-pr272-slice1c-1` (1 critical, 0 refuted,
24 advisories → 23 accepted + 1 deferred to slice 1d), published dispositions,
remediation `rf-pr272-slice1c-1-rem2` = `remediation-installed` with enrolled
check `project:retry-appendix-roundtrip`; CI green on `dde20157` (run
46289987524). Worktree `loom-258-slice-1c` KEPT (its gitignored
`.claude/reviews/review-and-fix-runs/` dirs are the round's audit evidence).

Debt carried to slice 1d: `standalone` read from the registration (not the
issued text's marker) + the deferred `pr-test-analyzer-4` dispatch mirror
(needs a parsed standalone-review registration fixture).
