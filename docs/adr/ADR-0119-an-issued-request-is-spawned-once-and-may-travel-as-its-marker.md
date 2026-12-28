# ADR-0119: An issued request is spawned once, and may travel as its marker

## Status
Accepted (2026-12-02). Extends ADR-0099: its one identity reader and issuing-run rule gain the
`LOOM_REVIEW_REQUEST` marker's id-only arm and the Request Attempt Claim. Issue #258, slice 2.
Amended (2026-12-03) by slice 3: Pi's spawn preparation expands the marker, so Pi parents are printed it.
Amended (2026-12-03) by slice 4: Claude Code's PreToolUse hooks expand the marker, so Claude Code parents are
printed it.
Amended (2026-12-03) by slice 5: the protocol documents tell the orchestrator to pass the printed `task`
unchanged and never to retype request text, and a docs test holds them to it.

## Context
A run-issued review request's task is the engine's own text, but the parent agent retypes it into the Agent
call: about 69 KB for 50 requests at one Wave gate. A retyped prompt that differs by one byte in its
markers is inadmittable. Since slice 1 the text is a pure function of protected state
(`renderIssuedRequestTask`), so the parent need not type it at all.

The same Wave gate showed a second defect. One reviewer request was spawned twice across two hand-spawned
chunks, and both children were accepted. Nothing in the run said that request already had a child: the
correlator write was idempotent for one child and silent about a second.

## Options Considered

1. **One durable claim per attempt, taken where both harnesses register a child (chosen).** The run
   directory's correlator write claims `transcripts/<slot>/attempt-<n>.spawned` under the slot's capture
   lock; read-only gates ask the same pure decision first.
   - Pros: one seam, one policy, atomic against concurrent writers on either harness.
   - Cons: Claude names its child only after the spawn returns, so its durable claim lands post-dispatch.
2. **A refusal in each harness's spawn path.**
   - Cons: two policies that drift, and neither is atomic against the other harness.
3. **Persist the emitted task bytes, and let the marker point at them.**
   - Cons: the slot is parent-writable, so "the engine authors the duties" stays untrue, and it adds a slot to
     the most guarded module to buy a guarantee a writable file cannot give.

## Decision
**A request attempt has at most one child that answers it, and a request's task may travel as
`LOOM_REVIEW_REQUEST: <id>`, expanded by recomposition.**

- **The policy.** `engine/src/core/request-attempt.ts` is pure and total, and decides every question about an
  attempt against what the run holds for it: `unspawned`, `live`, `withdrawn`, `captured` or `rejected`.
  - A spawn (`decideSpawnAttempt`): an unspawned or withdrawn attempt admits it. The child the attempt
    already records, seen again, is `re-observed`. Any other spawn of a live, captured or terminally rejected
    attempt is `refused` with the state it met (`DuplicateSpawn`, derived from the state type) and its
    operator text (`describeDuplicateSpawn`). A prospective spawn (no child yet) is never a re-observation.
    A retry is not a duplicate: attempt 2 is its own request id.
  - A capture (`judgeAttemptChild`): only the child the attempt records answers it (`holder`). Any other
    correlated child was superseded by a re-spawn after it withdrew, and its result answers nothing
    (`superseded`). The one exception is an attempt that records no child: a claim is never erased, so its
    correlator predates claims, and that child answers as it always did (`pre-claim`).
  - A withdrawal (`decideClaimWithdrawal`): only the live holder's own claim is withdrawn. An attempt that
    already admits a spawn, or is settled, has nothing to withdraw; another child's live claim is refused.
  - A child is a parsed value: `parseAttemptSpawn` mints `AttemptSpawn` with a branded `NativeChildId`, and
    `PARENT_HARNESS` is the one total mapping from the correlator's harness spelling (`pi`, `claude`) to the
    parent harness (`pi`, `claude-code`) that every operator text names.
- **The claim.** `recordHarnessCorrelator` is the one write both harnesses register a child through. A
  byte-identical correlator replays before any claim. Otherwise it decides under the slot's capture lock and
  writes the claim before the correlator: exclusively for an unspawned attempt, by atomic replacement for a
  withdrawn one. The claim names its request, its child and its standing (`live` or `withdrawn`), and is
  parsed into a `DomainResult`; a claim of another request or any other shape is refused. `readRequestAttempt`
  reads the slot, and refuses a slot holding both a transcript and a capture rejection as corrupt rather than
  choosing between them. `withdrawAttemptClaim` rewrites the live holder's claim as `withdrawn`, for a child
  that never received its task, or one that ended and whose capture failed retriably (`captureHarnessResult`):
  the reservation still awaits a capture, so resume's re-spawn is admitted.
- **Capture.** `resolveCorrelatedRequest`, the one place every consumer resolves a correlator, judges the
  child against the attempt. A superseded child is a `terminal-rejection` (`superseded-child`) that writes no
  tombstone: the attempt belongs to the child that holds it, and a tombstone would end that child's attempt for
  a result that answers nothing. So one child answers each attempt by construction, on both harnesses, and a
  settled attempt's withdrawal is a no-op rather than a failure added to its outcome.
- **One read-only judgment.** `judgeSpawn` (`engine/src/orchestration/run-directory-handle.ts`) reads the
  attempt and decides a spawn of it, with one failed-read policy: an attempt that cannot be read is a failure
  ("cannot tell whether issued request R attempt N is already spawned"), which every caller refuses on. The
  marker expansion, Claude's PreToolUse check and Pi's admission pass all use it.
- **Pi.** `recordPiSpawnCorrelators` judges each child with `judgeSpawn` before any correlator is written,
  and hands each claim to the spawn ledger as a process-local `request-attempt` claim. An admission that rolls
  back before dispatch withdraws it. A launcher's proven pre-prompt refusal withdraws it too
  (`withdrawPiUndispatchedAttempt`), and so does a slot the batch's dispatch guard refused before launch
  (ADR-0121), so that request stays retriable by a new tool call; a withdrawal that fails is reported among
  the result's processing errors.
- **Pi expands the marker (slice 3).** `prepareSpawnBatch` (`pi/spawn-preparation.ts`) runs observe →
  expand → admit. Its expansion is one stage, `expandSpawnMarkers` (`pi/spawn-marker-expansion.ts`), run over
  an ordered list of marker expanders: review request markers first (`pi/review-request-expansion.ts`, each
  item through `expandPiReviewRequest`, which resolves the run with the same explicit-run and session-binding
  reads as `piIssuingRun`), then implementation brief markers. The stage owns the two rules every marker kind
  shares. Every expander decides before anything is written, so a refused marker refuses the whole call with
  no rewrite, in the refusal's own words (`describeReviewRequestRefusal`), as does a call naming one request
  in two items or a marker in a top-level task the call does not dispatch. And every refusal, crash and
  rewrite carries the guard of the expander it came from. A further marker kind is one more expander, not a
  new phase of the pipeline. Each rewrite names its item by the entry address the selection below minted,
  never a bare slot, and the shell writes every rewrite once into Pi's live argument object through
  `livePiSpawnEntry`, so the skill, phase and template gates, the issued-request authentication
  (`readPiIssuedSpawnRequest`), the correlator and its attempt claim, the dispatch proof
  (`provenDispatch`, since ADR-0212 of every issued request, whose fresh render and licensed tail the expansion's own composition equals) and
  the launch-bridge task check all read the expanded text: none of them ever sees a marker. The template gate
  judges it as parent-assembled text, as it judged the same bytes when the parent typed them. Every reader of
  a call's items now addresses the one mode Pi dispatches (`selectPiSpawnMode`, `core/pi-spawn-input.ts`),
  the mode the admission parses: a schema echo such as `tasks: []` beside a single spawn no longer hid that
  spawn's task from the expansions, and `chain: []` beside `tasks` no longer labels a parallel call's launch
  slot or Task Execution mode a chain. The selection is a frozen read view of the call (the record it was
  selected from, and each entry with its address); the one writable handle on Pi's live object is
  `livePiSpawnEntry`, which resolves an address only while the call still selects that entry.
- **Claude Code.** `validate-task-execution` asks `claudeDuplicateSpawnRefusal` before any veto or
  reservation, refusing the second spawn before a second child exists. Only a spawn no run issued proceeds
  unjudged: a prompt with no bound markers, markers no session binding issued (`classifyIssuingRun` answers
  `unknown`), or an explicit run that issued no such request. A half-set explicit pair, an unreadable binding
  registry or run, or two bindings that both issued the request block the spawn: whether it is a duplicate is
  then unknown. Spawns in one message race that read; the correlator claim refuses the loser's correlation, so
  its result is never captured.
- **Claude Code expansion (slice 4).** `engine/src/handlers/pre-tool-use/review-request-marker.ts` is the Claude
  spawn boundary: it calls `expandReviewRequest` with the run sources `claudeRequestRunSources` names (the
  explicit pair, else this session's bindings) and maps every refusal to a block in its own words
  (`describeReviewRequestRefusal`). Hooks on one matcher run in parallel on the original input, so
  `engine/src/handlers/pre-tool-use/spawn-markers.ts` is the one composition every spawn hook expands through: the
  review request first, then the implementation brief marker. `validate-task-execution` runs the duplicate check,
  every veto and the reservation on the expanded text and is the one hook that rewrites the call
  (`updatedInput`), so the child receives exactly the bytes every gate judged. `SPAWN_VETOES` holds each veto's
  own handler, which never expands a marker; each sibling veto's hook route is built from its entry by
  `spawnVetoRoute`, which expands once, refuses a marker it cannot expand naming the veto, and hands the handler
  the payload its entry judges. `validate-task-execution` hands the same handlers the payloads it already
  expanded, so no hook expands twice. The no-TaskGraph shim forwards a payload naming the marker to the engine, because a standalone review
  runs without one. PostToolUse correlates the spawn whichever input its payload carries: the recomposed text
  through its authority markers, or the marker through `resolveClaudeMarkedRequest`.
- **The marker.** `engine/src/core/review-request-marker.ts` is its one writer and reader (lint rule
  `.claude/linter/rules/inv-12-one-review-request-marker-parser.json`). The whole task must be exactly one
  canonical marker; any line claiming the token otherwise is `malformed`. `reviewRequestMarkerLicense` admits
  attempt 1 and the retries whose appendix words are a run-directory fact, and the licence names the appendix
  the expansion must observe (`RunObservedRetryAppendixKind`, or none for attempt 1). Spec-check and
  security-verifier retries are unlicensed and keep their text, because only their frame is knowable at a
  spawn boundary, so an expansion never meets a frame-only appendix.
- **Resolution and expansion.** `resolveRequestIssuingRun` is ADR-0099's rule with an id-only arm: the
  explicit run, else the one session binding listing the id. None is `unknown`, several are `ambiguous` and
  named. `expandReviewRequest` (`handlers/helpers/programs/review-request.ts`) resolves the run, then checks
  the issued authority, the attempt (`judgeSpawn`), the agent (a spawn that names none is `null`, refused as
  naming none) and the licence. It observes the licensed
  appendix through `observeRunRetryAppendix`, the run-observed words Pi's dispatch proof
  (`observeIssuedRetryAppendix`) shares, and recomposes with the issuing function. It refuses as `incoherent`
  unless the result's own markers bind the request and its digest (`incoherentRecomposition`).
- **Emission.** `emitRunAction` prints each licensed request's marker in place of its text under a parent in
  `Emission.reviewRequestExpanders`. Production uses `REVIEW_REQUEST_EXPANDING_HARNESSES`, the parent harnesses
  whose spawn boundary calls the expansion: `pi` since slice 3, `claude-code` since slice 4. A marker printed
  to a parent that cannot expand it would reach the child as its whole task, so the set is tied to the
  expansion both ways. `expandReviewRequest` takes only a `ReviewRequestExpandingHarness`, the type of the
  set's one list, so no spawn boundary can call it for a harness that is not printed the marker. The boundary
  contract test (`engine/tests/handlers/review-request-boundaries.test.ts`) holds a
  `Record<ReviewRequestExpandingHarness, …>` of each listed harness's production boundary and drives each on a
  real marker, so a harness listed without a boundary that expands fails to compile or fails the suite.
- **Protocol text (slice 5).** The orchestrator authors no request text on any parent: it spawns each
  request as its Agent on its model, with its printed `task` as the whole prompt, exactly as printed. That
  `task` is the marker under a parent in the expanding set, and the full issued text under any other parent
  or for an unlicensed retry. Never retype, rebuild, shorten or add to it. The rule has one statement,
  `commands/review-pr.md` step 4, which also teaches the marker line under the `review-request-marker` wire
  example; `engine/tests/docs/doc-wire-examples.test.ts` admits that example only through
  `parseReviewRequestMarker` (decision records are outside that suite, so the example does not live here).
  Every other protocol document links to that step and adds only its own program's exception (a Wave
  spec-check retry, a security-verifier retry). `engine/tests/docs/protocol-spawn-text.test.ts` holds the one
  roster of those documents (`SPAWN_PROTOCOL_DOCS`) and fails: a statement missing the marker, a full-text
  case or "never retype"; a roster document whose link does not resolve to it; an orchestrator document that
  names a `spawn-batch` and is neither on the roster nor exempt with a reason; a concrete marker in any
  governed document, Pi's tool arguments included, that `parseReviewRequestMarker` refuses; and a governed
  sentence that instructs copying task text, where a negation exempts a copy only when it governs the copying
  verb.

## Consequences

**Positive:**
- The issue's duplicate is refused on both harnesses, with the request, its state and the child holding it.
- One child answers each attempt: after a withdrawal and a re-spawn, the stale child's late result is refused
  at capture on both harnesses, and leaves the new child's attempt untouched.
- The marker's grammar, licence, resolution and expansion are decided once, before either harness wires it.
- Pi's dispatch proof and the expansion observe a retry's appendix through one function.
- A Claude Code orchestrator spawns a licensed review request with a one-line Agent call: the issued text
  never passes through its context or its tool call, and every gate judges the text the child receives.
- Pi's marker kinds share one expansion stage, which owns the all-or-nothing rule and each outcome's guard:
  a further marker kind is one more expander, and its rewrites can only land on the items the stage's
  selection saw.
- Under a Pi parent a licensed request's spawn is one line, and its child receives the engine's text, never a
  copy the parent typed.
- No protocol document teaches transcription any more: the instruction the orchestrator follows is the
  behaviour the engine ships, on every parent, and a document that drifts back fails the docs suite.

**Negative:**
- An attempt spawned before this change has a correlator but no claim, so it reads `unspawned`: one further
  spawn of it is admitted and claims it, after which the pre-claim child's result is refused as superseded.
- A Claude child that loses a same-message race still runs; only its correlation and capture are refused.
- A failed withdrawal leaves a live claim that refuses that request until the run issues its retry. The failure
  is reported as the admission's cleanup failure, among the Pi result's processing errors, or in the capture
  outcome, never dropped. A retriable failure met before the child's correlator resolves (the run directory
  unreadable) cannot withdraw at all.
- A Claude spawn whose issuing run cannot be read is blocked, where before it proceeded to the correlator
  boundary: an unreadable binding registry now stops the spawn instead of deferring the question.
- A Claude Code parent is printed the marker, so its expansion depends on the `validate-task-execution` hook
  running. With the plugin's hooks disabled, or `bun` missing, the child receives the one-line marker as its
  whole task, with no packet or read command to work from.
- Every Claude spawn hook expands the same marker independently, so one marker spawn reads its run once in
  each of the five spawn hooks (`validate-task-execution` and its four sibling vetoes), where text costs no
  read.
- The recomposition renders in the boundary's process, whose announced parent decides the route: a Claude
  Code hook renders the extraction-only text the printed text would have carried, and Pi renders in its own
  process.
- The boundary contract test proves each listed harness's boundary expands, not that the harness runs it on
  every spawn. That wiring is proven end to end per harness, from emission to the child's task:
  `engine/tests/pi/review-request-marker-spawn.test.ts` for Pi, and the emission → PreToolUse → capture test
  in `engine/tests/handlers/pre-tool-use/review-request-marker.test.ts` for Claude Code.
- Pi's spawn guard now opens the issuing run once more per marker, before admission opens it again; the same
  reads the correlator already makes, bounded by the eight items of one call.
- An unlicensed retry (spec-check, security verifier) still travels as its full text, which passes through the
  parent's context and its Agent call; the protocol tells the parent to pass it unchanged, as it was before
  the marker.
