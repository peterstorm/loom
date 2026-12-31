# `/loom` Recovery Runbook

Read by the `/loom` orchestrator before it does any of the following:

- acts on a `blocked` status that the Phase 5 list in `commands/loom.md` does not cover;
- fixes a blocked Wave or overrides a false-positive finding;
- runs any helper directly that `commands/loom.md` or another runbook did not name;
- repairs a State File the engine reports as corrupt;
- completes or abandons the orchestration.

`{LOOM_DIR}` means what `commands/loom.md` Setup defines. Every direct helper invocation in this file needs the user's approval first.

## Status is the authority

```bash
bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper orchestration status          # human
bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper orchestration status --json   # machine
```

Both forms render one value, so they cannot disagree. Status reports the active Phase and Wave, the five-way Task partition, failed proof obligations, test readiness, Review Run roster gaps and evidence failures, the Finding counts, Refutation Panel need, completion-suite readiness with `projectVerificationCoverage`, Wave Gate completion eligibility, exactly one typed next action, and every reason behind it. It reads stored results and never runs a verification command.

- A category shown as `unavailable` is a real answer: the authority behind that fact could not be parsed, and the next action is `blocked` with the reason attached. Relay it; never substitute a zero or a "ready".
- The next action's recovery is at `next.action.diagnostic.recovery` in the JSON form. Do what it says and nothing else.
- When you relay a result, relay Project Verification Coverage as [`/wave-gate`](../../commands/wave-gate.md#completion-suite-and-project-verification-coverage) describes it. `configured` is not a pass, and an engine-only suite is reported as **Project verification NOT CONFIGURED**, never as "project verification passed".

### Reading raw state

These read stored fields directly. Use them to inspect one stored value. They do not reproduce the engine's readiness logic: a Task that looks `implemented` here may still be ineligible to advance, and a missing field reads as absent when it is really an authority failure. Never derive a gate decision or a re-spawn from them:

```bash
jq '.' .claude/state/active_task_graph.json
jq '.tasks[] | {id, status, test_result, review_status}' .claude/state/active_task_graph.json
jq '.wave_gates' .claude/state/active_task_graph.json
```

A Task that is still running stays `pending`; it is tracked in `executing_tasks`, and there is no `in_progress` status. Wait for it; do not duplicate it.

## Fixing a blocked Wave

When a Wave Gate is blocked by critical findings, your own Edit and Write are blocked too.

1. **Fix through a subagent**, by [Acting on a Finding](../../commands/wave-gate.md#acting-on-a-finding): abandon the run, `reopen-task`, and spawn the fix agent from the reopened Task's brief with the findings as its `--note`s. Never use `populate-task-graph --force`; it resets every Task.
2. **Run a fresh `/wave-gate`.** It reviews the fix.

## The engine changed under a live orchestration

A note on an Agent result headed "Loom refused to write the TaskGraph", or a write refused with "This TaskGraph is pinned to Loom engine revision …", means a hook ran an engine other than the one the TaskGraph is pinned to. Usually the plugin checkout changed and the pinned engine has no materialized copy. Tell the user. With their approval, continue on the running engine (or have them restore the pinned one):

```bash
bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper orchestration adopt-engine-revision --reason "<why this engine>"
```

Adoption materializes the running engine, so the graph's hooks keep running it after later pulls. Then re-read status. For a Task whose settlement was refused, its Task keeps its reservation, which the next dispatch reclaims as `unclaimed` once its start window has passed and no implementation agent on the graph could still be serving it; the reclaim records its reason (`helper retro-facts` lists it). Then dispatch it again from its brief. The full contract is in `docs/reference/recovery.md` (The engine changed under a live orchestration).

## A Wave check is stopped at its time limit again

The Wave Gate is blocked with "stopped at its time limit", and a resume on a free machine was stopped too. Find out whether the check hangs: a hang is a defect to fix, not a limit to raise. If it only needs longer, ask the user for the new limit. With their approval, run the command the message prints, then resume the same run:

```bash
bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper orchestration raise-time-limit \
  --check <check-id> --timeout-ms <new limit> --reason "<why it needs longer>"
```

The limit can only be raised, and holds for the rest of the run. Repeating it changes nothing. The full contract is in `docs/reference/recovery.md` (Raising the time limit of a Wave check).

## Engine skeletons in an earlier engine's bytes

After an engine update changes the canonical skeleton bytes (for example ADR-0138: a TypeScript skeleton quotes its strings as the acceptance tests do; ADR-0153: it is laid out as the repository's Biome or Prettier configuration prints it), or the formatter configuration itself changes, skeletons the earlier engine wrote keep its bytes until a Task holding them registers. A project formatter check in the completion suite can reject them, and no Task may edit them. Tell the user. With their approval, after `adopt-engine-revision`, abandon a live Wave Gate run if there is one, then rewrite them:

```bash
bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper orchestration refresh-skeletons
```

It takes no arguments. It refuses while a subagent is active or a Wave Gate run is live, rewrites only skeletons whose bytes still equal their record, and holds every other one by name. A second run changes nothing. Then start a fresh Wave Gate. The full contract is in `docs/reference/recovery.md` (Rewriting skeletons after an engine update).

## A run moved to another checkout

A brief refused with "`plan_file` … was recorded under another checkout" means the TaskGraph names its spec or plan by an absolute path from the checkout it was written in. Tell the user. With their approval, re-anchor the paths under this checkout:

```bash
bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper orchestration relocate-phase-artifacts \
  --from <root of the former checkout> --reason "<why the run moved>"
```

It refuses while a Wave Gate run is live (abandon it first), and when a path lies outside `--from` or names no file here; a refusal changes nothing. Then re-read status. The full contract is in `docs/reference/recovery.md` (A run moved to another checkout).

## A pending Task's file list cannot satisfy its policy

A pending Task that owes red-then-green but lists no test file can only fail I6 with `no-test-files`; its agent reports that instead of finishing. Do not spend its retry and do not re-populate. With the user's approval, add the test file it needs (or move a file between pending Tasks) in place:

```bash
bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper orchestration rescope-task \
  --task <task-id> --add-file <test path> [--add-file <path>]... [--add-sealed-file <path>]... [--remove-file <path>]... [--delete-file <path>]... [--waive-file <path>]... \
  --reason "<why the Task's file list changes>"
```

A file a completed Wave sealed joins only through `--add-sealed-file`. A Task whose attempt deletes a test file the plan retires declares it with `--delete-file` (a Declared Deletion, ADR-0134): once the file is gone, no run owes it. A spawn refused because files depend on a type or function the Task reshapes names the command that takes them: with the user's approval, run it, and waive with `--waive-file` only a file the change cannot break (ADR-0168). A package manifest and its lockfile belong to one Task: move a member off the Task that holds it first, then add the whole set to the Task that takes it. Then dispatch the Task from its brief. The full contract is in `docs/reference/recovery.md` (Re-scoping a pending Task).

## A reopened comment fix fails red-then-green

A Task reopened in full (`reopen-task` without `--needs`, or `--needs implementation`) for a Finding about a comment settles `retry-required` with `proof:red-then-green-unproven`: a comment edit changes no behaviour, so it shows no red. Do not spend its retry on a cosmetic test, and do not attest. With the user's approval, re-scope its pending reopening to comments only, naming the runs root of the run that reviewed it:

```bash
bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper orchestration rescope-reopening \
  --wave <N> --task <task-id> --needs comments \
  --runs-root "<runs root of the reviewing run>" --reason "<the comment Finding>"
```

The attempt then owes implementation changes that touch only comments since the Task's Review Basis, and passing tests; no red-then-green, no new test. Its attempt history and owed retry are kept. It refuses while a Wave Gate run, reservation, attempt or subagent is live, for an escalated Task (`remediate` it), and when the Task's files already differ from the reviewed bytes beyond comments (revert those changes first). Repeating it changes nothing. Then dispatch the retry from its brief. For a comment Finding on an `implemented` Task, reopen with `--needs comments --runs-root <dir>` from the start. The full contract is in `docs/reference/recovery.md` (Re-scoping a pending full reopening to comments).

## A reopened refactor fails red-then-green

A Task reopened in full for a Finding that asks for a behaviour-preserving change (a type narrowing, an exhaustive switch, a renamed local) settles `retry-required` with `proof:red-then-green-unproven`: a change that preserves behaviour shows no red. Do not spend its retry faking a red or writing a test that only asserts the new shape, and do not attest. With the user's approval, re-scope its pending reopening to a refactor:

```bash
bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper orchestration rescope-reopening \
  --wave <N> --task <task-id> --needs refactor --reason "<the Finding>"
```

The attempt then owes a trusted green run of the Task's test files before its first write to an implementation file, at least one changed implementation file, and passing tests; no red-then-green, no new test. Its attempt history and owed retry are kept. It takes no `--runs-root`, and refuses while a Wave Gate run, reservation, attempt or subagent is live, for an escalated Task (`remediate` it), and for a Task with no test file or no implementation file of its own. Repeating it changes nothing. Then dispatch the retry from its brief. For such a Finding on an `implemented` Task, reopen with `--needs refactor` from the start. If the tests are red before the change, it is not a refactor: let the full re-implementation run. The full contract is in `docs/reference/recovery.md` (Re-scoping a pending full reopening to a refactor).

## A scoped reopening needs an implementation change

A Task reopened with `--needs tests`, `comments` or `refactor` settles `retry-required`, and its report says that the Finding needs a change the scope forbids (a new test exposed a real bug, say). Do not dispatch the retry under the same scope: it cannot succeed either. With the user's approval, widen the reopening:

```bash
bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper orchestration rescope-reopening \
  --wave <N> --task <task-id> --needs implementation --reason "<what the implementation must change>"
```

It spends no attempt and keeps the attempt history and the owed retry, which is now a full re-implementation that owes red-then-green. A test the attempt left failing is its red. When the command names implementation files the attempt changed already, follow what it says about the red before you dispatch. Then dispatch the retry from its brief. The full contract is in `docs/reference/recovery.md` (Widening a scoped reopening).

## A scoped reopening escalated

An escalation ends a `--needs comments`, `--needs refactor` or `--needs tests` scope: after `remediate`, the Task's fresh attempt is a full re-implementation that owes red-then-green, and a comment fix or a refactor will fail it again. The status escalation reason and `remediate`'s output say when this applies and print the command that restores the scope. With the user's approval, run `remediate`, then, before dispatching, `rescope-reopening --wave <N> --task <task-id> --needs <comments|refactor> [--runs-root <dir>] --reason "<the Finding>"`, usually with the needs the reopening recorded; another is accepted if the Finding now needs it. It keeps every check above, including the comments Review Basis comparison. A tests-only scope is not restorable this way: let the full re-implementation settle, then reopen it with `--needs tests`. A Task that carries no scope although its reopening granted one, with neither a widening nor an escalation to account for it, is refused (`reopening-scoped`), and status and `remediate` say so: let it settle, then reopen it instead.

## One Task of the Wave must run after another

With the user's approval, make the order an engine-enforced dependency instead of an operator note:

```bash
bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper orchestration add-dependency \
  --task <task-id> --on <task-id> [--on <task-id>]... --reason "<why it must wait>"
```

Status then withholds the Task until its dependencies settle, and names it as blocked when one of them escalates. A cycle is refused. The full contract is in `docs/reference/recovery.md` (Ordering Tasks within the active Wave).

## A Task's Export Binding cannot be implemented

The plan bound an export that the design cannot satisfy. A typical case is a `static final` constant for state that is built per instance. Every attempt of the Task then fails `proof:declared-artifact-contract-violated` on that export, usually as `still-unimplemented`. Do not spend the retry on it, and do not re-populate. With the user's approval, correct the binding in place:

```bash
bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper orchestration amend-export-binding \
  --task <task-id> --file <bound path> --export <name> --drop \
  --reason "<why the design cannot implement the binding>"
```

`--rebind <newName>` renames the export instead and keeps its frozen alias. The Task must be pending, with no live attempt and no live Wave Gate run. If another non-Distill Task that lists the file has already settled (`implemented` or `completed`) against the binding, the amendment is refused (`shared-with-settled-task`): reopen that Task first, or correct the plan and re-populate. A settled Distill Task does not block it. When the last export is dropped, the file is no longer bound, and the skeleton the engine wrote there becomes the Task's own code to replace. Then dispatch the Task from its brief: its retry appendix lists the withdrawn violation as no longer owed. Correct the plan as well if it will be re-populated. The full contract is in `docs/reference/recovery.md` (Correcting a Task's Export Binding).

## A Task the Wave needs that decompose did not plan

The usual case: a Task of the active Wave whose tests judge code an earlier, completed Wave wrote (a budget, benchmark or acceptance test) fails its attempt on that code's breach. It cannot change code outside its own file list, `reopen-task` reaches only the active Wave, and a completed Wave is not reopened for this. Never spend the judge's retry on unchanged code, and never relax the judgement.

With the user's approval, add a Task to the active Wave that takes the breaching files, and make the judge wait for it:

```bash
bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper orchestration add-task \
  --sealed-file <path a completed Wave wrote> [--file <open path>]... --before <judge-task-id> \
  --description "<what the Task changes>" --reason "<the failed judgement, with its measured values>"
```

Name a path a completed Wave wrote with `--sealed-file`, any other with `--file`. `--depends-on <task-id>` makes the new Task wait for another. Keep `--description` and `--reason` to one line with no `{variable}`, no `LOOM_` token and no `Task ID:` binding: the Task's brief carries them. A Task that was never dispatched can be withdrawn with `helper orchestration withdraw-task --task <task-id> --reason "<why>"` and added again.

Then return to the Phase 5 loop: status owes the new Task's dispatch (render it with `brief`, adding the breach as `--note`s), and the judge's next attempt once it settles. The preconditions and what the helper writes are in `docs/reference/recovery.md` ("Adding a Task to the active Wave").

## An added Task that owes a regression pass inside a red window

A Task added to a Wave inside an Acceptance Contract's red window carries the engine-only regression waiver `acceptance-red-window`, as its populated siblings do. An older engine added such Tasks with `regression: required`: their attempts fail `proof:regression-tests-failed` or `proof:untrusted-regression-tests-failed` on the contract's pending acceptance testcases, which later Waves turn green. Never spend the retry on that, and never relax the acceptance tests. With the user's approval, after `adopt-engine-revision` if the graph is pinned to the older engine, run:

```bash
bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper orchestration adopt-red-window-waivers
```

It takes no arguments. It gives every such pending added Task the waiver and the Proof it derives, and keeps its attempt history and owed retry. It refuses while a subagent is active, an implementation is reserved or a Wave Gate run is live, and changes nothing when nothing is owed. Then re-render the Task's brief and dispatch it. The full contract is in `docs/reference/recovery.md` (Bringing an added Task under the red-window rule).

## An open Problem Report holds the Wave Gate

An implementation agent stated a problem its Task may not repair, and status lists it under `problemReports` with its recovery and its answer command. Judge it, and act on it through the recovery status prints. Then answer it; ask the user before you dismiss or file one:

```bash
bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper orchestration answer-report \
  --report <report-id> --as <fixed|dismissed|filed> --reason "<what was done, or why not>"
```

To leave it to a Task that has not started and lists the file, hand it over instead: `helper orchestration hand-report --report <report-id> --task <task-id> --reason "<why it can wait>"`. It then holds that Task's Wave Gate, and the Task's brief carries it.

`filed` also takes `--reference <issue id or URL>`. An answer is final, but a later attempt that repeats a report answered `fixed` opens a new one, which names the fix that did not hold. The full contract is in `docs/reference/recovery.md` (Answering a Problem Report).

## Advisories at the Wave Gate pause

Approval is refused until every advisory the request issued has a decision that closes it. Record the user's decision on each, with its reason, on the TaskGraph:

<!-- wire-example: advisory-disposition -->
```bash
bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper orchestration disposition <<'JSON'
{"dispositions":[{"finding":"T3:code-reviewer-2","decision":"deferred","reason":"T9 owns the retry policy","target":"T9"}]}
JSON
```

`decision` is `fixed`, `deferred` or `dismissed`. A deferral requires a `target`: a pending Task of a later Wave (`"T9"`) or `"after-run"`; prose is refused. `deferred` and `dismissed` close an advisory; `fixed` closes nothing until a reviewer judges it resolved, so to fix one first, record it `fixed`, then follow Acting on a Finding in `commands/wave-gate.md`. A deferral routed to this Wave by an earlier one closes only on a `dismissed` or `deferred` decision recorded now. In a later review round with no open critical, advisories default to `deferred`: record all that are open with `"remaining":{"decision":"deferred","reason":"<why>"}`, and fix one only with the user's quoted word in its `"instruction"`. Dispositions survive abandoning the run, and a later gate does not reissue a deferred or dismissed advisory while the lines it was decided over are unchanged. The full contract is in `docs/reference/recovery.md` (Recording advisory dispositions).

## Overriding a false positive

Only when a finding is wrong, and only with the user's approval. Pipe the corrected findings through the helpers the state guard allows:

```bash
# Spec-check override (for example, FRs covered in later waves flagged as missing)
echo 'SPEC_CHECK_WAVE: N
MEDIUM: reason for override
SPEC_CHECK_OVERRIDE: reason for override
SPEC_CHECK_CRITICAL_COUNT: 0
SPEC_CHECK_HIGH_COUNT: 0
SPEC_CHECK_MEDIUM_COUNT: 1
SPEC_CHECK_VERDICT: PASSED' | bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper store-spec-check

# Review-findings override (for example, a false critical downgraded to advisory)
echo 'ADVISORY: original finding — reason for downgrade' | bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper store-review-findings --task T1
```

`N` is the run's current Wave. The helper refuses a footer without `SPEC_CHECK_WAVE` or without the `SPEC_CHECK_OVERRIDE` reason, and assumes neither.

Then return to the registered Wave Gate: resume its exact Run Directory with `helper orchestration resume`, or start a fresh `/wave-gate` when no registration is active. Only the registered Wave Gate completes a Wave.

## Helpers you may run directly

Hooks and `/wave-gate` drive most state-writing helpers themselves (`store-review-findings` and `store-spec-check` outside the override above). Calling one of those by hand races the hook that owns the write. The direct invocations below are sanctioned, each only where a Loom document says to use it.

**Allowed by the state guard on a guarded path** (`WHITELISTED_HELPERS` in `engine/src/core/guard-state-file.ts`):

| Helper | When |
|---|---|
| `write-verification-manifest`, `populate-task-graph` | Phase 4d |
| `set-phase` | Loop-back to an earlier phase (Phase 3.5, Phase 4a). A move forward is refused while a document it passes is one the later phase refuses |
| `amend-spec-trace` | Correcting a Requirement trace in place after population |
| `amend-spec` | Changing the specification's text while the TaskGraph is live (ADR-0087) |
| `revise-contract` | Operator Contract Revision of a frozen Acceptance Contract; `--apply <patch file>` makes the edit and records it |
| `mark-tests-passed` | Read-only evidence status check during `/wave-gate`; it does not modify state |
| `repair-task-graph` | Corrupt State File (below) |
| `review-packet create` | Starts the packet-bound Review Run |
| `store-review-findings`, `store-spec-check` | The false-positive overrides above |
| `cleanup-state` | Abort (below) |
| `record-retro` | Recording a written or skipped retro (Completion, below; `/retro`) |

The guard's list also holds `reconcile-implementation-proof` and `upgrade-spec-trace`. Run one of those by hand only for a recovery that `docs/operations.md` or `docs/reference/recovery.md` names.

**Outside the guard's scope when invoked as documented** (they name no guarded path):

- `validate-task-graph`, `validate-lint-rules`, and `lint-wave-gate` (a diagnostic; the registered Wave Gate runs the same full-tier lint itself).
- `orchestration status`, `contract-status`, `retro-facts` and `stop-check-plan --task <id>`: pure reads of the State File that write only to stdout. `retro-facts [--wave <N>] [--graph <path>]` prints the friction the run recorded, for `/retro`. `contract-status` takes no arguments and prints each Acceptance Contract's freeze state, roster and due Waves. `stop-check-plan` prints what the Acceptance Stop Check would do at that Task's stop, or the one reason the check is off; it refuses an unknown Task id with a non-zero exit. See `docs/reference/helpers.md`.
- `panel-contract` (the architecture panel): it writes only into a run directory under the runs root it is given (`.claude/specs/{date_slug}/panel-runs/`). Invoked against a guarded path it is blocked like anything else.
- `accept-plan-design-review` (Phase 3.6): its arguments name only a runs root under `.claude/reviews/`, and its one State File write goes through the engine's locked writer.
- The audited plan edits `orchestration rescope-task`, `add-dependency`, `amend-export-binding`, `add-task` and `withdraw-task`, the audited relocation `orchestration relocate-phase-artifacts`, the skeleton migration `orchestration refresh-skeletons`, the red-window migration `orchestration adopt-red-window-waivers`, the raise of a Wave check's time limit `orchestration raise-time-limit`, and the answer to a Problem Report `orchestration answer-report`. Each writes the State File through the engine's locked writer, only when the section above that names it applies.

Everything else is driven by hooks.

## Repairing a corrupt State File

When the engine reports a corrupt graph and names `repair-task-graph`, run:

```bash
bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper repair-task-graph
```

Set `LOOM_STATE_PATH` only when repairing a non-default graph. The helper refuses if repair would drop findings or audit data, and leaves the State File read-only. Do not redirect `validate-task-graph --fix` into the guarded State File; the guard blocks it.

## Completion

`/loom --complete` is not a flag. After the final Wave Gate reports `done`, run `/retro` for the whole run; it writes the retro under `.claude/retros/` and records it with `helper record-retro --file <path>`. Only when the user agrees the run needs no retro, record a skip with `helper record-retro --skip --reason "<why>"`. Then retire the orchestration:

```bash
bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper complete-orchestration
```

It refuses, naming each reason, unless every Task is `completed`, no Wave Gate run is active, and a whole-run retro is recorded (ADR-0083). On success it archives the graph beside the live one as `completed_task_graph-<issue>-<stamp>.json` and removes the live graph. Every Loom guard then lifts, so a later `/review-and-fix` can run in the same checkout.

## Abort

`/loom --abort` is not a flag. Only when the user explicitly confirms abandoning an unfinished run, tear it down with the helper; a direct `rm` of the State File is blocked:

```bash
bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper cleanup-state
```

It keeps no copy. Keep the specs, plans and review Run Directories as audit and recovery evidence, and close or keep the GitHub Issue as the user prefers. The hooks deactivate once the State File is gone.
