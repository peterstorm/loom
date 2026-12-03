# Plan — loom#258: `LOOM_REVIEW_REQUEST: <request-id>` spawn marker

Issue: https://github.com/peterstorm/loom/issues/258
Status: slices 1–4 landed (one composition, the marker, Pi and Claude Code expansion); slice 5
(protocol text) is PR #313. Every slice's record is in §9.

## 1. The problem, and the principle it breaks

Every program driver attaches the exact task text to the action it emits
(`FacadeSpawnRequest.task`, `program-result.ts:31` — "the exact task text the
harness executes"). `emitRunAction` (`orchestration.ts:1263`) prints that action
(`printed`, `:1239`), the orchestrator reads it, and **retypes it into the Agent
call**: ~69 KB across 50 requests at alert-bridge Wave 7 gate 2, then 41/18/11 at
gates 3–5.

The cost is not typing. A retyped request that differs by one byte in its markers
is inadmittable (`parseIssuedTaskIdentity`, `spawn-task-text.ts:309`): a slot's
payload lost at the most expensive point in the pipeline.

The real defect is the one `docs/feature-guard-map.md` states as the *why* of the
implementation-brief marker: **"the parent model never authors the Task's prompt —
the engine does, from protected state, so scope and duties cannot drift between
what was authorized and what the child reads."** For run-issued review requests
that principle is simply false today: the parent authors the prompt, by copying.
A transcription *eliminator* that reads a parent-writable file would restore the
typing and leave the principle broken. That is a workaround, and it is why the
design below renders instead.

## 2. What the tree does today (verified)

| Fact | Where |
|---|---|
| The emitted request carries `task` — the exact text, type-enforced for every program | `program-result.ts:31` |
| One emission tail prints the action and already matches on the announced parent harness | `orchestration.ts:1263` |
| The emitted text is recorded **nowhere** durable — it exists only in the parent's context | (absence; this is the defect) |
| Wave appends a capture-critical binding line after the render: `Review Task T1.` / `Spec-check Wave N.`; the capture matcher re-derives it from the child's echoed task | `wave-review-requests.ts:189-205`; `spawn-task-text.ts:73-97` |
| The instruction is **not** a function of the request: five phrasings across initial publication, collection, wave retry, spec-check retry, refutation | `request-publication.ts:110`, `wave-review-collection.ts:152`, `wave-review-retries.ts:222`, `:363`, `refutation-requests.ts:24` |
| An attempt-1 re-emit therefore gets different text than its first emission — the inconsistency `canonicalSpawnTaskText` was built to tolerate | `spawn-task-text.ts:97`, `pi/review-run-authority.ts:492` |
| Everything the text says is derivable from durable state: the frozen diff from the **context packet**, the delivery from the registration, the panel view verified-derived, the retry appendix from the durable rejection event, the binding suffix from the packet's own subject (`task.id`, `wave`) | `standalone-read-coverage-evidence.ts:56`; `spawn-task.ts:186-214`; `reviewer-retry.ts:108,123`; `wave-review-authority.ts:626` (context carries `wave`), `:983` (`subject.taskId`) |
| The re-render **already exists in the spawn path**: Pi recomposes every extraction-only task from the durable fallback at admission, and `canonicalSpawnTaskText` exists only to survive the suffix it cannot re-derive | `pi/review-run-authority.ts:485-500` |
| The session binding registry records `requestIds` per run with `runsRoot`/`runDirectory` | `session-run-bindings.ts:72-89` |
| Pi's pipeline is ordered observe → expand → admit, and its skill gate needs the expanded text | `pi/spawn-preparation.ts:68` |
| Claude Code must expand inside **every** veto (hooks on one matcher see the original input); a test drives every `SPAWN_VETOES` entry | `implementation-brief-marker.ts:18-27`, `spawn-vetoes.ts:25` |
| Request ids are content-hashed per packet/run/role/attempt | `standalone-requests.ts:53`, `wave-review-authority.ts:1400`, `panel-authority.ts:130` |

## 3. Design

**Marker.** `LOOM_REVIEW_REQUEST: <request-id>` as the whole `task`/`prompt`.
Expansion **recomposes** the text from protected state with the same function
that issued it, and replaces the marker with the result. No copy is trusted,
because no copy exists.

**The invariant.** *One renderer, `renderIssuedRequestTask(handle, authority)`,
produces the complete text — instruction, markers, delivery bootstrap, panel
view, Task/Wave binding line and retry appendix — from the registration, the
published request authority, the immutable context packet and the run's durable
rejection events. Issuance and expansion both call it.* Neither harness invents
text, and there is nothing to drift between them, because there is one
composition.

This is the deepen move, not an addition: it collapses five call-site
compositions and five instruction variants into one pure function, and it
retires the reason `canonicalSpawnTaskText` needs a fallback.

**What must change for the render to be total** (slice 1, no behaviour change
otherwise):
1. The five instruction sentences become **one** attempt-1 instruction. They are
   redundant: the packet's `outputContract` and frozen rubric already carry the
   duties, and "initial" vs "collection" differ in nothing. The retry appendix
   stays, keyed on the durable `attempt === 2`, with its diagnostic read from the
   persisted rejection (`refutationRejectionDiagnostic`, `reviewer-retry.ts:123`).
2. The Task/Wave binding line moves **into** the renderer, derived from the
   packet's subject, so issuance and the capture matcher's re-derivation share
   one derivation instead of agreeing by luck.
3. `renderSpawnTaskText` keeps its current job (the render facts) and gains a
   caller, not a competitor: the new function supplies the facts *and* the
   durable suffix.

4. The attempt-2 appendices fold into the renderer too, in two steps —
   `2026-11-28-issue-258-slice-1b-one-composition.md` (writer; LANDED as PR
   #269, review rf-pr269-slice1b-1, remediation rf-pr269-slice1b-1-rem,
   commit 2ecc03e7, merge e9ea6bbd) and slice 1c (observation;
   `2026-11-28-issue-258-slice-1c-appendix-observation.md`, which supersedes the
   three-source list below with a per-program decision table). Verified since this was written: only the Wave reviewer's
   diagnostic is persisted in the packet (`wave-review-attempt-1-rejection`, read
   back by `wave-gate-membership.ts:308`); the spec-check's comes from the State
   File's `spec_check.error` (mutable), the Refutation Panel's from the durable
   event store (`handle.readEvents()` is async), and a v1 reviewer's from the
   attempt-1 transcript. So "no hook has to read the Wave state graph" is true
   only after 1c decides each of those three.

**Why not persist the emitted bytes.** It is cheaper and byte-exact, and it is
wrong: the slot would be a parent-writable file, so the marker would restore the
typing while leaving "the engine authors the duties" untrue, and it would add a
slot to the most guarded module in the tree to buy a guarantee a writable file
cannot give. Re-rendering is the only form of proof this system already uses —
the brief marker renders from protected state at hook time, and Pi already
re-renders every extraction-only task from the durable fallback at admission
(`pi/review-run-authority.ts:485-500`). This plan makes that the only route.

**Feasibility, checked rather than assumed** (this is what decides persist vs
render): the context packet carries the frozen diff, the Task id and the wave;
the registration carries the delivery version and emission descriptor; the
rejection events carry the retry appendix; the panel view is verified-derived
from the packet. Nothing in the text depends on the clock, the worktree or the
caller.

**Refusals** (each fail-closed, its own message, both harnesses):

1. malformed marker (empty value, extra tokens, non-canonical id);
2. unknown id — no bound run in this session issued it;
3. ambiguous id — several bound runs issued it; both are named;
4. unsettled state — the request's registration, packet or authority is missing
   or unreadable, so the text cannot be recomposed;
5. settled id — the request already has captured or terminally rejected evidence;
6. agent mismatch — the spawn names an agent that is not the request's role;
7. incoherent render — the rendered text's own markers do not bind to the named
   request id and context digest.

**Run resolution**, mirroring `resolveIssuingRun`'s precedence: the explicit
`LOOM_ORCHESTRATION_RUNS_ROOT`/`RUN_DIR` pin; else the session's bound runs whose
`requestIds` contain the id, exactly one; else refuse. It is a new *id-only* arm,
so it lives beside the existing rule in `session-run-bindings.ts`, sharing its
parsers and message vocabulary.

**Emission.** Under an announced `pi`/`claude-code` parent, the action prints
`task: "LOOM_REVIEW_REQUEST: <request-id>"` instead of the text, so 69 KB never
enters the orchestrator's context. Any other parent keeps the rendered text (the
`helper orchestration submit` route has no hook). The action still carries the
role (→ `loom:<role>`), the harness model binding and the required Skill, so no
other field is retyped either.

**Scope boundary.** Run-issued requests (wave reviewers, spec-check, refutation
verifiers, standalone reviewers, security verifiers) get the marker. Task-graph
spawns (architects, implementers, test engineers) keep
`LOOM_IMPLEMENTATION_BRIEF`; the triages are disjoint, so a batch may carry both.
Order: review-request expansion, then brief expansion.

## 4. Slices

Five slices, each independently green. Slice 1 is the deep one and must land
first: it makes the text a function of durable state *before* anything depends on
that being true.

### Slice 1 — one renderer (pure consolidation)

| File | Change |
|---|---|
| `engine/src/core/issued-request-task.ts` (new) | `renderIssuedRequestTask(facts)`: the one composition — render facts, one instruction, binding line, retry appendix. Pure, total, no I/O |
| `engine/src/core/spawn-task-text.ts` | Keep `renderSpawnTaskText` and its marker grammar; the new module is the only caller that adds a suffix |
| `engine/src/handlers/helpers/programs/spawn-task.ts` | Observe the durable suffix facts (subject, attempt, rejection diagnostic) beside the existing render facts |
| the five emission sites | Stop composing text; call the renderer |
| `wave-review-requests.ts`, `wave-review-retries.ts`, `refutation-requests.ts`, `request-publication.ts`, `wave-review-collection.ts` | Composition only; no change to publication, identity or ordering |

Tests (this is the slice's proof): byte-golden text for a fixture of each program
and attempt, captured *before* the change and asserted *after*; the five sites
now have no string literal that reaches a task; attempt-2 text equals attempt-1
text plus the persisted appendix; Pi's canonical re-render is now equality, not a
prefix fallback.

### Slice 2 — the marker, engine side

| File | Change |
|---|---|
| `engine/src/core/review-request-marker.ts` (new) | Pure triage: `none` \| `malformed` \| `marker-only` |
| `engine/src/orchestration/review-request.ts` (new) | Shell: resolve run → authority → settled check → render → coercion check |
| `engine/src/orchestration/session-run-bindings.ts` | `resolveRequestIssuingRun`: the id-only arm |
| `engine/src/handlers/helpers/orchestration.ts` | `emitRunAction` prints the marker under a hook parent |

### Slice 3 — Pi

`pi/review-request-expansion.ts` (new, the shape of
`pi/implementation-brief-expansion.ts:34`), wired as a second expansion stage in
`pi/spawn-preparation.ts` before admission, ports in `pi/extension.ts`.

### Slice 4 — Claude Code

`engine/src/handlers/pre-tool-use/review-request-marker.ts` (new); extract the
shared "expand every spawn marker this call carries" wrapper so the four vetoes
and `validate-task-execution` cover both markers with one wrapper.

### Slice 5 — protocol text

`skills/review-and-fix/SKILL.md:73-76`, `commands/review-pr.md:95`,
`commands/wave-gate.md:71`; `docs/feature-guard-map.md`;
`docs/engine-internals.md`; `docs/architecture.md:144`;
`docs/contexts/harness/CONTEXT.md`; `docs/pi-usage.md:129`; one new ADR (after
ADR-0103) with a `<!-- wire-example: review-request-marker -->` block parsed by
`engine/tests/docs/doc-wire-examples.test.ts`, and its `docs/adr/README.md` row;
new lint rule `.claude/linter/rules/inv-12-one-review-request-marker-parser.json`
mirroring `inv-11`.

As landed (see §9): no new ADR. ADR-0119 (slice 2) already records the decision,
and slice 5 amends it. The `review-request-marker` wire example lives in
`commands/review-pr.md` step 4, because `docs/adr/` is outside the wire-example
suite's governed docs. The inv-12 lint rule shipped with slice 2, beside the
marker's one reader.

## 5. Risks

| Risk | Mitigation |
|---|---|
| Recomposition at hook time could differ from what was emitted | Slice 1 removes the second composer, so equality is structural; a byte-golden fixture per program and attempt catches any residual drift, and a difference is a wrong instruction, never a broken run (the capture matcher reads the child's echo) |
| Slice 1 changes live reviewer text (instruction unification) | It removes variance that has already caused an inconsistency; byte-goldens pin every case that does not change, and the retry appendix is preserved exactly |
| The binding-line derivation is shared with the capture matcher | Move it into one function and drive both from it; the matcher's existing tests are the oracle |
| A spawn hook now does real work (open run, parse registration, render) | Same work `piIssuingRun` already does per spawn; the guard name is reported on crash, and a crash blocks rather than passes |
| Doc counts are derived (`engine/tests/docs/facts.test.ts`) | Run `npm run test:unit` after doc edits; the failure names the figure |
| A batch carries both markers | Disjoint triages, stated order, tested in slice 3 |

## 6. Verification

From `engine/`: `npm run verify` (typecheck → lint → test:unit → test:smoke),
plus `npm run test:acceptance`. Per slice:
`npx vitest run tests/core tests/orchestration tests/handlers tests/pi`.

## 7. Acceptance

1. Under `pi`/`claude-code`, wave-gate emission prints `LOOM_REVIEW_REQUEST: <id>`
   and no task text; the orchestrator's Agent call is one line; the child receives
   the text the renderer produces from protected state, with no other route able
   to produce it.
2. Every slice-1 byte-golden holds: the consolidation changes no text it did not
   intend to.
3. Unknown, settled, ambiguous and agent-mismatch ids each refuse with their own
   message on both harnesses.
4. No protocol document tells the orchestrator to copy request text.
5. `npm run verify` green; a Wave-gate review wave run end to end shows no
   transcription refusal and no request text in the orchestrator's context.

## 8. Out of scope

`--force`/bypass flags; the non-hook `submit` route changing shape; what the gates
judge or when; #247 (prior-findings echo); folding `LOOM_IMPLEMENTATION_BRIEF`
into the same marker (different authority source, no benefit).

## 9. Slice records (appended as they land)

- Slice 1: PR #263, merge `01452b0d`. Slice 1b: PR #269, merge `e9ea6bbd`.
- Slice 1c: PR #272, merge `e81219fa`
  (`.claude/plans/2026-11-28-issue-258-slice-1c-appendix-observation.md`).
- Slice 1d: PR #293, merge `8d05bdaa`
  (`.claude/plans/2026-11-29-issue-258-slice-1d-registration-route.md`) — the `standalone` class is the run
  registration's, retiring the caller boolean and Pi's text read.
- Slice 2: PR #306, merge `cd49d037` — the `LOOM_REVIEW_REQUEST` marker (grammar, licence, id-only
  issuing-run arm, expansion, emission), the Request Attempt Claim, ADR-0119, and lint rule inv-12.
- Slice 3: PR #309, merge `4b8567bc` — Pi's spawn preparation expands the marker; `pi` joins the
  expanding-harness set.
- Slice 4: PR #310, merge `e26f7021` — Claude Code's PreToolUse hooks expand the marker through one
  spawn-marker composition; `claude-code` joins the set, with the boundary contract test.
- Slice 5: PR #313 (commit `54fecf19`, review rf-313-1) — protocol text: `commands/review-pr.md` step 4 is
  the one statement of "pass the printed `task`, never retype", the other protocol docs defer to it,
  `engine/tests/docs/protocol-spawn-text.test.ts` holds them to it, and ADR-0119 is amended.
