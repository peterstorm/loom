# ADR-0124: The red-then-green order is held at the write that would break it

## Status
Accepted (2026-12-03). Extends ADR-0024: its I6 judge becomes the verdict of one progress reading, which the
in-flight feedback shares; and ADR-0027: its one minting rule also names a call's writes before the call runs. Closes
loom#298.

## Context
I6, the Red-Then-Green Obligation, is judged only when an implementation Agent stops. An Agent that writes its
implementation before any trusted red run, or that goes green without a recorded implementation write, learns this
only when settlement refuses the attempt. The repair then costs a whole attempt, not one more test run. In one 18-Wave
run, 11 attempts were lost this way: 8 `proof:red-then-green-unproven:red-missing` and 3
`proof:red-then-green-unproven:implementation-write-missing`, and one Task spent both of its attempts on it. Retry
briefs that restate the rule had already been tried; Agents under context pressure skip them.

The order cannot be repaired inside an attempt. Once the epoch's first implementation write is recorded with no
qualifying red before it, every continuation of that epoch fails I6, as `red-missing` or as
`red-after-first-implementation-write`.

## Options Considered
1. **Refuse the write that would break the order (chosen).** Before an Edit, Write, MultiEdit or Bash call, refuse
   it when it would be the epoch's first implementation write and no qualifying red is recorded. Such a write leads
   only to epochs that stop refuses, so the refusal removes no path stop would accept. The Agent gets the next step
   while it can still take it.
2. **Inject a warning and let the write through.** This is cheaper to get wrong, but the attempt is already lost when
   the warning arrives. The issue's evidence shows that Agents skip advice under pressure.
3. **Restate the rule in briefs.** This was already tried, and it is the patch this ADR replaces.

The refusal cannot deadlock a path that stop accepts, and that claim is property-tested: for any epoch, any refused
write and any continuation, stop never shows I6. The cases the issue raised all reduce to the stop rule itself:
- **A test that is red only because the symbol does not exist yet.** When the Task creates the implementation file,
  a collection or import error is red (FR-007a). The refusal uses the same predicate, so that run lifts it. When the
  file already exists, stop does not count a load error as red, so writing first could never pass. The refusal
  message then tells the Agent to make a testcase fail, and to report the case rather than write around the guard.
- **Tasks with no new-test obligation.** Their duty is `not-owed`, and they are never judged.
- **A Task whose file list holds no test file** (Rust-style tests in the implementation file, for instance). The
  verdict is `no-test-files` whatever the Task writes, so nothing is refused. The brief already says to report it.

## Decision
**One pure fold reads where an epoch stands, the progress reading. The stop verdict and the in-flight feedback
both read it. The write that would break the order is refused before it lands, and a green run after a red with no
implementation write is noticed as soon as it is recorded, on both harnesses.**

- **One reading.** `readRedThenGreen` (`engine/src/core/red-then-green.ts`) returns a `RedThenGreenProgress`:
  `no-test-files`, `red-owed`, `implementation-open`, `order-broken`, `green-owed` or `shown`. It also returns
  whether a TestRun did not qualify. `judgeRedThenGreen` is now `redThenGreenVerdict` over that reading. Its gap
  precedence and its observations are unchanged, and its reference-model property tests still pass.
- **The decision before a call.** `decideImplementationWrite` (`engine/src/core/red-then-green-feedback.ts`) compares
  the progress before the call with the progress after the call's pending FileWrite facts. It refuses exactly the
  move from `red-owed` to `order-broken`. The pending facts come from the minting rule's own `writeFactsOf`, through
  `pendingWriteFacts`, so a guarded write and a recorded write are the same fact. Shell redirects and `tee` targets
  count, as they do at stop. The refusal names the write, the failure kind stop would mint, the Task's test files and
  the exact run to make. In an engine-run graph that is `helper run-tests` over those files; otherwise it is one
  bare report-writing command.
- **The notice after a call.** `redThenGreenNoticeAfter` compares the progress before the call with the progress
  after the facts the recorder just appended. It names:
  - `green-without-implementation-write`: the call recorded the latest green after a red, and no implementation write
    is recorded;
  - `order-broken`: the call recorded the first implementation write, and no red preceded it. This is reachable only
    where the refusal could not run.

  Each notice carries the failure kind stop would mint at that event. A green before any red (a baseline run) is not
  noticed, because the refusal covers the next step.
- **Claude Code.** A new PreToolUse hook, `guard-red-then-green`, runs on `Edit|Write|MultiEdit|Bash`. It finds the
  caller's machine binding (the recorder's own attribution), the attempt its implementation sidecar names (binding it
  first when no sidecar exists yet, as `block-direct-edits` does), and that epoch. It then blocks a refused write.
  `record-evidence` reads the epoch before it mints and returns the notice as PostToolUse `additionalContext`.
  Hooks on one event run in parallel, so only the recorder knows which facts it appended.
- **Pi.** The child's `tool_call` guard asks the same decision for the Task its write grant is bound to, reading the
  parent ledger epoch the grant names. Its evidence-recorder `tool_result` handler appends the notice to the result,
  after the facts are minted from the tool's own result.
- **Fail open.** Stop remains the authority. Feedback that cannot read its inputs (no bound attempt, an unreadable
  TaskGraph or ledger, an unresolvable root) admits the call and names why. It never blocks on an infrastructure
  fault.

## Consequences
- An attempt can no longer reach stop unnoticed with a broken order through a recorded write. The 11 lost attempts
  become one refused write each, or one notice.
- The in-flight feedback and the stop verdict read one fold, so they cannot disagree. A property test pins this over
  arbitrary epochs: every notice and every refusal names the failure kind the stop verdict gives.
- Before a call, only a write-bearing call of a bound implementation Agent reads the TaskGraph and the ledger; every
  other call stops at the pure pending-write check. After a call, each recorded Bash, Write, Edit or MultiEdit call of
  such an Agent reads them once, before the append.
- **Residuals.** A write the ledger cannot see (an interpreter's own file call) is still invisible here, as it is at
  stop (feature-guard-map §8.2). A failed Bash call that writes is not noticed on Claude Code, because the notice
  rides only the PostToolUse event; the refusal still covers it before the call runs.
