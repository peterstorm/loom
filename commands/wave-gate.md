---
name: wave-gate
version: "3.0.0"
description: "Run the engine-owned Wave Gate lifecycle after wave implementation completes. Usage: /wave-gate"
---

# Wave Gate

Run this after the implementation hook reports that the active Wave is
implemented, including the Wave's Distill Task. The engine owns everything
except spawning the returned batch and relaying decisions: protected-state
verification, test readiness, the completion suite, Review Packets, reviewer
selection, retries, aggregation, Refutation Panel routing, advisory suspension,
full-tier lint and Wave advancement.

**Arguments:** "$ARGUMENTS"

Resolve the active Loom package once:

```bash
LOOM_DIR="${CLAUDE_PLUGIN_ROOT}"
test -f "$LOOM_DIR/engine/src/cli.ts" || { echo "FATAL: active Loom package is incomplete: $LOOM_DIR. Repair or reinstall that package, then retry /wave-gate." >&2; exit 1; }
```

The runs root must exist; the engine never creates it. Name one fresh run id
and start the registered program. `start` creates the Run Directory; `--run`
takes either the bare run id or a full path to that same direct child of
`--runs-root`:

<!-- wire-example: wave-gate-start -->
```bash
mkdir -p ".claude/reviews/wave-gate-runs"
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration start wave-gate \
  --runs-root ".claude/reviews/wave-gate-runs" \
  --run "<fresh-run-id>" <<'JSON'
{"wave":null}
JSON
```

`start` preflights before creating the directory. A non-zero exit means it
claimed nothing: unmet start prerequisites (executing Task, implementation
proof, test evidence, new tests), a Wave another live run owns, a completed
Wave, or — under a Verification Manifest — full-tier lint. Fix the named cause
and rerun `start` with the same fresh run id; there is nothing to `abandon`.

A `start` after an abandoned run, or after a completed Wave was reopened,
carries each unchanged Task's accepted review from that run (a Successor Carry,
ADR-0091): the batch is spec-check plus the rosters of the Tasks whose review
subject changed (bytes, description, plan context, Requirement trace, proof,
test result, Findings, owner map or contract surface), or that hold no
acceptance. A Task carries even when a sibling changed. The plan is the
exception: a review is sealed to the whole plan file, so any edit to it since
reviews every Task again. A review recorded before the plan was sealed is
repeated once. `start` names each reviewed Task it does not carry in one
`wave-gate-start-not-carried` JSON line on stderr; tell the operator each
distinct `message` in it, which says why. If the plan cannot be read, `start`
refuses and names it. If the plan is edited after `start` or `restart` but
before the first batch is installed, a run that carries or narrows a review is
blocked, and its message says what to do: restore the plan as it was, or abandon
the run and start again. Add `--fresh-review` to `start` to carry nothing and
review every Task in full. The completion suite and spec-check always re-run
(a check whose manifest entry declares `unaffectedBy` may be answered from its
last clean pass, ADR-0194),
and carried Findings reach this run's Refutation Panel and advisory decision.

A Task that does not carry but holds a Review Basis (its last accepted review,
kept when `reopen-task` cleared it) is issued only the reviewers its change
needs (ADR-0094): a comment-only or doc-only change gets `comment-analyzer`; a
test-only change gets `code-reviewer` and `pr-test-analyzer`; a mix gets the
union; any code, scope or context change, an edited plan, or a basis that
cannot be read and verified or was never sealed to a plan, gets the full
roster. The owner of every prior Finding the Task is
issued is always added. `start` names each reviewed Task's roster, and why, in
one `wave-gate-start-roster` JSON line on stderr. `--fresh-review` narrows
nothing. If a narrowed Task's derived roster moves after the start, it is
reviewed in full and a `wave-gate-narrowing-widened` JSON line names it. If its
reviewed files change after its reviewers were chosen but before the first batch
is installed, the run is blocked, and its message says what to do: restore the
files as they were, or abandon the run and start again.

**How to run them.** `start`, `resume` and `decide` may run the completion
suite, which can take an hour. They can outlast one Bash call, so under Claude
Code run each of the three in the background: the Bash tool's own
`run_in_background: true`, with both streams sent to files outside the
repository (a file that changes inside it blocks the suite as a drifted
workspace). First make a directory for them, in a call of its own:

```bash
mktemp -d
```

Then write the path it printed in place of `<output-dir>`, in full: a later
Bash call has none of the variables of an earlier one.

```bash
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration resume \
  --runs-root ".claude/reviews/wave-gate-runs" \
  --run "<same-run-id>" \
  > "<output-dir>/action.json" 2> "<output-dir>/progress.jsonl"
```

`start` and `decide` take the same two redirections before their `<<'JSON'`.
Each call replaces the files of the one before it. Wait for the tool's
completion notice; do not poll, and do not wrap the command in `nohup` or
`setsid`. Then read the action from the first file. When it is empty, the
notice tells why. With exit status 1 the call was refused, and the end of the
second file gives the reason. A call that was stopped, or ended with another
status, was interrupted: no reason is given, and the second file only shows
how far it came.

Asked how it goes, read the second file: one JSON line when each check starts
(`wave-suite-check-started`: its position and time limit) and ends
(`wave-suite-check-ended`: how, and after how long), and one for a check an
earlier pass answers (`wave-suite-check-reused`). A line with a `note` says that
the check nearly ran out of time: relay it when the gate is done. Under Pi a
plain call will do: its bash tool has no time limit unless the call names one.

**One at a time.** A second call on a run is refused while one still runs
([ADR-0201](../docs/adr/ADR-0201-one-engine-call-works-on-a-run-at-a-time.md)):
the message names the call, its process and since when, and nothing changes.
Wait for the first call; do not end it because it is slow. If it hangs, tell the
user, who can end it, and the check it runs, with the command in the message. A
call that has ended, crashed or was killed holds nothing once its check is gone:
`resume` the run. Two refusals need the user. One says that a command of the run
still runs, or may still run: they can wait for it or end it with the command in
the message. The other
says it cannot be told whether the call still runs, or that its record cannot be
read: they can remove the file the message names once they know that no call
works on the run.

Execute only the one typed action returned by `start`, `resume`, or `decide`:

- `spawn-batch`: spawn every exact request as
  [`/review-pr` step 4](review-pr.md#4-execute-returned-actions) says, its
  printed `task` passed whole and never retyped. The Wave's own exception: a
  spec-check retry is printed in full even under Claude Code or Pi, because
  its diagnostic cannot be re-read at the spawn. Send the batch as its
  printed `spawnChunks`: each chunk in one message (one native subagent call
  under Pi), in order, the next only after every spawn of the previous one
  returned; resume only after the last. A chunk is at most the parent
  harness's `spawnWidth`: 20 under Claude Code, 8 under Pi
  ([ADR-0156](../docs/adr/ADR-0156-an-engine-issued-batch-is-sized-to-its-parent-harness.md)).
  Never change, drop, duplicate or reorder a request. The initial Wave review
  batch is one spec-check request plus each Task's reviewer roster: five
  reviewers, or six (`architecture-tech-lead` appended) for a Task touching an
  owned Invariant's family, which carries the owner map (ADR-0047), and for a
  Contract Task writing its contract's types file, which carries the contract
  surface (ADR-0069). A Task whose files are all documents gets no
  `pr-test-analyzer` (ADR-0114). A carried Task gets none and a re-reviewed
  Task may get a narrowed part of its roster (ADR-0094). The
  Wave's Distill Task (agent `distill-agent`, the engine-added pass that
  simplified the Wave's code, ADR-0068) is registered with the Wave but gets no
  reviewer: the other Tasks' packets read the distilled bytes. Never infer the
  count; spawn exactly the requests returned.
- `await-user`: present the advisory findings the request references exactly as
  supplied (each Task advisory, each deferral an earlier Wave routed here, and
  each HIGH line of the Wave's spec-check), record the operator's disposition
  of each, and ask whether to approve them. The only decision a Wave Gate
  accepts is approval (below), and it is refused until every advisory has a
  disposition that closes it.
- `blocked`: stop and report the diagnostic. Do not bypass or reconstruct it.
  When it says that a check was stopped at its time limit, that check decided
  nothing: do not abandon the run for it. Free the machine of other work, then
  `resume` the same run, which runs the suite again. If the message also lists a
  failure beside it, repair that one first, the way the message says. If the
  check is stopped again while the machine is free, stop resuming and report it:
  the check hangs, or its limit is too short. If it does not hang, ask the user
  whether to raise the limit, and to what: the limit is theirs. Only after they
  agree, run the command the message prints, then `resume` the same run:
  `helper orchestration raise-time-limit --check <check-id> --timeout-ms <n> --reason "<why>"`.
  When an acceptance test that measures time failed only because the machine was
  busy, tell the user about
  [an isolated check for it](../docs/verification.md#an-isolated-check-for-a-timing-bound-acceptance-test).
- Any of them may carry `treeChanges`: files that changed since the last batch
  went out, as described in
  [/review-pr](./review-pr.md#4-execute-returned-actions). Settle each one before
  you spawn or resume: a stale completion suite is often one of these files.
- `done`: when it carries `unansweredFindings` (reported by a refused attempt, not matched to its accepted retry), report each one the result does not already state in other words as unconfirmed, name the transcript to read where `open.kind` is `unread` or `open.unreadable` is above zero, and for `kind: "not-read"` say that it could not be checked, and why. After an `orchestration restart`, a slot carried over from the earlier run is not in it: if that run's status or retry named findings of a refused attempt for the slot, compare them with the result yourself. When it carries `acceptanceStanding`, relay each line, and point out every acceptance test it names as no longer passing: no gate has refused it yet, and it is cheapest to correct now. Check whether this Wave's changes caused it, or a Contract Revision that changed the test. Report the completion receipt and newly protected Wave state, alongside the canonical Project Verification Coverage described below. The receipt alone does not claim every project verification category passed. Also relay the completed Wave's line of the status `retro` report (its friction digest), and when status lists `suggested: /retro --wave <N>` for it, tell the user and offer to run `/retro --wave <N>` now; a suggestion never blocks the next Wave (ADR-0083). After the final Wave, run `/retro` for the whole run (or record a deliberate skip), then retire the orchestration with `bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper complete-orchestration`, which refuses until a whole-run retro is recorded. Until then, Loom's guards stay on.

After a harness batch finishes, resume the same run:

```bash
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration resume \
  --runs-root ".claude/reviews/wave-gate-runs" \
  --run "<same-run-id>"
```

For an `await-user` action the operator approves:

<!-- wire-example: wave-gate-decision -->
```bash
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration decide \
  --runs-root ".claude/reviews/wave-gate-runs" \
  --run "<same-run-id>" \
  --request "<exact-decision-request-id>" <<'JSON'
{"kind":"approve"}
JSON
```

The decision must be exactly `{"kind":"approve"}`; any other object is refused
and nothing is recorded. Approval lets the gate continue past its advisories to
lint and completion. To act on an advisory (or a surviving critical) instead, do
not decide: follow [Acting on a Finding](#acting-on-a-finding).

Classify every advisory before approving, and record each classification with
`helper orchestration disposition` (ADR-0090, ADR-0131). Relevant (in scope for
the Task, actionable, consistent with project conventions): record it `fixed`
and fix it through Acting on a Finding. Not relevant: record it `deferred` to
the Task that takes it, or `dismissed` (out-of-scope refactor, contradicts a
project convention, false positive), each with a one-line reason. `finding` is
the identity the request's advisory artifact names: `<task>:<finding-id>` for a
Task's advisory, or `spec-check:high-<hex>` for a HIGH line of the Wave's
spec-check. A deferral's `target` is required: the id of a pending Task in a
later Wave (`"T9"`), or `"after-run"` for work past this orchestration. A
phantom Task, a Task of this Wave or an earlier one, a Task already dispatched,
or prose such as `"Wave 5"` is refused:

<!-- wire-example: advisory-disposition -->
```bash
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration disposition <<'JSON'
{"dispositions":[{"finding":"T3:code-reviewer-2","decision":"deferred","reason":"the retry policy is T9's scope","target":"T9"},{"finding":"T3:comment-analyzer-1","decision":"dismissed","reason":"the comment matches the project convention"},{"finding":"T4:silent-failure-hunter-1","decision":"fixed","reason":"fixing it before the next gate"}]}
JSON
```

Approval is refused until every advisory the request issued has a standing
decision that closes it, and the refusal names each open one with what it
still needs:

- `deferred` (to a Task or `after-run`) and `dismissed` close an advisory.
- `fixed` records intent and closes nothing: the advisory stays open until a
  reviewer judges it resolved (for a spec-check HIGH, until a later spec-check
  stops reporting it). Reopen the Task through Acting on a Finding; its brief
  lists every advisory recorded `fixed` on it. If the fix will not happen in
  this Wave, record it `deferred` or `dismissed` instead.
- A deferral written before typed targets (free text) closes nothing; record
  it again with a typed target.
- A deferral does not bring its file. Before you dispatch the Tasks of the next
  Wave, run each `rescope-task` command status prints under `deferralScope`.
- An advisory an earlier Wave deferred to a Task of this Wave is issued again
  here, with its source and reason. Its target Task's brief and reviewers
  carried it. It closes only on a decision recorded in this Wave: `dismissed`
  (naming what resolved it) or `deferred` again. `fixed` is refused for it,
  because its source Task is never reviewed again.

**A later review round defers by default** (ADR-0190). Fixing an advisory costs
another round, and each round finds new remarks on the last one's fixes. So
once a reopening of this Wave named a Finding and a fresh gate followed, and
while the Wave has no open critical, record what is open as deferred with one
`remaining` entry. The engine sends each advisory to the first pending Task of a
later Wave that lists its file, else `after-run`, and keeps a fix ordered in
this round. Tell the operator which
advisories that defers, and name any you think is a real defect. Fix one only
when they say so, and quote their words in its `instruction`:

<!-- wire-example: advisory-disposition -->
```bash
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration disposition <<'JSON'
{"dispositions":[{"finding":"T3:code-reviewer-4","decision":"fixed","reason":"a real race","instruction":"yes, fix the race before we go on"}],"remaining":{"decision":"deferred","reason":"round 2: wording and fixture tidying"}}
JSON
```

`fixed` without an `instruction` is refused in such a round, and so is
`reopen-task --finding` for an advisory with no such `fixed` of this round.
Never write an `instruction` the operator did not give. In the first round, and
while a critical is open, decide each advisory by name as above; `remaining` is
refused there.

A disposition lives on the TaskGraph, not in the run: it survives abandoning
the run and reopening Tasks, and a decision from an earlier gate of the Wave
keeps counting. The latest disposition of an advisory stands, and repeating one
changes nothing. Record dispositions at the pause or after abandoning the run;
the operation refuses outside the execute Phase, while a subagent is active,
and for anything but an advisory the active Wave's gate decides.

A deferred or dismissed advisory is not reissued to later reviewers while the
region it was decided over holds: its line and two lines either side, found
anywhere in its file (its whole file when it names no line in it, the Task's
reviewed files when it names no reviewed file). An edit elsewhere in the file
keeps it decided. Reopening its Task for it with `--finding` ends the decision
(ADR-0176): it is reissued, and if it stays open it must be decided again. A
new advisory of the same Task with the same file and claim takes the same
decision. Every reviewer of the Task reads its decided
advisories, with their reasons, in the packet's `decided-advisories` section,
and is told not to raise one again without naming what changed. A fixed
advisory is always reissued until its reviewer resolves it.

`withdraw-task` refuses a Task a standing deferral targets until the deferral
is decided again. `complete-orchestration` writes the deferrals still standing
past the run (`after-run`, and free-text ones) to
`deferred_advisories-<issue>-<stamp>.md` beside the archived graph.

At a contract Wave's pause, read `helper orchestration status` before deciding.
An `acceptance-freeze-pending` reason names every advisory on a file this
gate's Acceptance Freeze stamps when it completes. Receipt installation does not
freeze anything, and neither does abandoning the run. Approving freezes those
files as they are, and changing them afterwards needs a Contract Revision. So
present those advisories first, and fix the relevant ones before approving by
reopening the contract Task through [Acting on a Finding](#acting-on-a-finding).

Resume is idempotent. The harness writes each agent's final bytes into the
engine's slots. Never write transcripts, build manifests, select models, tally
findings, mutate the protected State File, or stage deterministic operation
output in the parent.

## Acting on a Finding

The one procedure for fixing a Wave Gate Finding (a relevant advisory at the
pause, or a critical that blocks the Wave) without discarding the Wave's
settled evidence. `/loom` points here; this is the only place it is spelled out.

```bash
# 1. Abandon the run, naming no successor.
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration abandon \
  --runs-root "<exact-active_wave_gate.runsRoot>" \
  --run "<exact-active_wave_gate.runId>" \
  --reason "<why: the Finding to fix>"

# 2. Reopen each affected implemented Task of the active Wave, naming each
#    Finding to fix by its id. Add
#    --needs tests when new test rows close the Finding,
#    --needs comments --runs-root <runs-root> when a comment fix does, or
#    --needs refactor when a behaviour-preserving change does (below).
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration reopen-task \
  --wave <N> --task <task-id> [--task <task-id>]... \
  --finding <task-id>:<finding-id> [--finding <task-id>:<finding-id>]... [--no-finding <task-id>]... \
  --reason "<the Finding to fix>" [--needs implementation|tests|comments|refactor] \
  [--runs-root "<exact-active_wave_gate.runsRoot>"]

# 3. Dispatch each reopened Task from its brief, which carries each named
#    Finding as its reviewer reported it. --note adds only what it does not say.
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration brief --task <task-id>
```

4. Once every reopened Task settles, start a fresh Wave Gate with `start
   wave-gate` and a fresh run id (above). It reviews the reopened Tasks and
   carries the other Tasks' accepted reviews from the abandoned run.

Reopening returns each named Task to revalidation, so status owes it a fresh
dispatch (an `implemented` Task gets no brief, and the spawn gate refuses it).
Its Findings stay as prior Findings for the next Review Run (less the advisories
deferred or dismissed over a region that did not change), the abandoned
run's review epoch, spec-check and suite authority are retired, and the Wave's
other Tasks stay `implemented` with their accepted reviews, which the fresh
start carries while their review subject is unchanged (ADR-0091); a
disposition recorded after an acceptance does not stop it carrying. The fix subagent spawns from that brief and can Edit/Write; the
orchestrator cannot. Never use `populate-task-graph --force`, which resets
every Task.

`reopen-task` refuses outside the execute Phase, while a Wave Gate run is live,
while any implementation reservation, attempt or subagent is active, for a Wave
other than the active one or one that already completed, when the abandoned run
names a successor, and for any Task that is not `implemented` in the active
Wave. Repeating the same command after it succeeds changes nothing.

**Name the Findings** (ADR-0176). A named Task with open Findings, advisories
included, is refused unless the command names at least one of them with
`--finding` or says with `--no-finding <task-id>` that the reopening is for
none; the refusal lists the open ids. Name every Finding the fix must close,
because only the named ones reach the agent. The fresh Wave Gate issues each
named one to the Task's reviewers, and each reviewer owes a verdict on it.
Naming a deferred or dismissed advisory ends that decision. Repeating the
command with other Findings while the Tasks still await their attempt is
refused (`findings-conflict`).

**Name what the Finding needs** (ADR-0093). The default, `--needs
implementation`, is a full re-implementation: the Task owes its whole Proof
again, the I6 red-then-green order included. When new or strengthened tests
close the Finding (a surviving mutant, an uncovered case), reopen with `--needs
tests`. That attempt's Proof owes three things measured from the bytes the
Task's files held at the reopening: a changed test file, no changed
implementation file, and passing tests: the regression run, or, when the Task's
policy waives regression, `test-files-pass`, a trusted run after the last test
edit that collects every scope test file, runs at least one test in each, fails
none and exits 0 (ADR-0106). It owes no red-then-green order, and an
implementation file whose bytes differ from the reopening's when the attempt
finishes fails it as `implementation-files-changed`. The dispatch tells the
implementer which files are off limits. The reviewers and the
Owner Verification that raised the Finding re-check it at the fresh Wave Gate.

`--needs tests` refuses a Distill Task, an Acceptance Contract writer, a Task
whose `file_list` names no test file, and a TaskGraph frozen before the
Test-File Classification. Repeating the reopening
with other `--needs` while its Tasks still await their attempt is refused
(`needs-conflict`). The scope lasts through a retry and ends when the lineage
settles `implemented` or escalates. An escalated scoped Task becomes a full
re-implementation, so `remediate` dispatches one; status and `remediate` say
so (ADR-0159). A comments or refactor scope that ended this way is restored
with `rescope-reopening` after `remediate` and before dispatching, as below;
a tests-only one is reopened with `--needs tests` once the full
re-implementation settles.

When the Finding is about a comment in an implementation file (a stale or wrong
header or doc comment, typically comment-analyzer's), reopen with `--needs
comments --runs-root <runs-root>` (ADR-0149), naming the runs root of the
abandoned run. That attempt's Proof is measured from the Task's Review Basis,
the bytes the reviewers read, which the engine reads from that run. Every
implementation file may differ from them only in comments, a documentation file
may change freely, test files may change, and the tests must pass (regression,
or `test-files-pass` under a regression waiver). It owes no red-then-green
order and no new test. A non-comment change fails the attempt as
`implementation-changes-beyond-comments`, naming the files; changing a string
that holds `--` or `//` is a code change. The engine reads TypeScript,
JavaScript, Java and Lua comments; any other implementation file must stay
byte-identical. `--needs comments` refuses what `--needs tests` refuses, a
Task with no implementation file, a Task with no Review Basis or whose basis run
cannot be read, and a Task whose implementation files already differ from the
basis beyond comments. The next Wave Gate narrows the Task's review to
comment-analyzer and the owners of its prior Findings (ADR-0094).

A Task already reopened in full for a comment fix, and stuck on
`red-then-green-unproven` because a comment edit shows no red, is re-scoped
in place, keeping its attempt history and owed retry:

```bash
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration rescope-reopening \
  --wave <N> --task <task-id> --needs comments \
  --runs-root "<runs-root>" --reason "<the comment Finding>"
```

It refuses while a Wave Gate run, an implementation reservation, attempt or
subagent is live, for a Task not pending under a reopening of the active Wave
that is full as it stands (it granted no scope, or the scope it granted ended
by escalation and was remediated, ADR-0159), an escalated one (`remediate`
it), a Task whose scope is still in force, and a Task whose files already
differ from the basis beyond comments. Repeating it changes nothing. Then
dispatch the retry from its brief (step 3).

When the Finding asks for a behaviour-preserving change to implementation
files (a type narrowing, an exhaustive switch, a renamed local), reopen with
`--needs refactor` (ADR-0151). No honest run is red before such a change, so
the I6 order cannot be shown; the attempt owes the order I6 inverts instead,
measured from the bytes its first attempt registers with: a trusted green run
of the Task's test files before its first write to an implementation file, at
least one changed implementation file, and passing tests (regression, or
`test-files-pass` under a regression waiver). No red and no new test is
owed. A write before the green fails the attempt as
`proof:green-baseline-unproven:green-missing`; a red suite before the write is the
same failure, because a change that turns red tests green is a fix, to be
reopened in full. `--needs refactor` takes no `--runs-root`, and refuses
what `--needs tests` refuses plus a Task with no implementation file and a
Task with no test file of its own. A Task already reopened in full for such a
Finding and stuck on `red-then-green-unproven` is re-scoped in place with
`rescope-reopening --wave <N> --task <task-id> --needs refactor --reason
"<the Finding>"` (no `--runs-root`), keeping its attempt history and owed
retry.

When a scoped attempt shows that its Finding needs an implementation change
the scope forbids (a tests-only attempt's new test exposes a real bug), widen
the reopening before dispatching its retry: `rescope-reopening --wave <N>
--task <task-id> --needs implementation --reason "<what the implementation
must change>"` (ADR-0189). It spends no attempt. The retry is then a full
re-implementation that owes red-then-green, and the failing test is its red.

## Reviewer evidence

Reviewers return one JSON payload; the engine admits or retries it. A
malformed payload is failed evidence, never a Finding. Surviving criticals
block.

`helper store-review-findings` is an explicit operator override, separately
audited. Use it only when the operator asks for it: never invoke it
automatically, and never as a fallback for a reviewer whose output was
refused. Protocol detail is in
[standalone review: Reviewer Protocol](../docs/standalone-review.md#reviewer-protocol).

## Completion suite and Project Verification Coverage

The registered program runs the Wave's frozen completion suite after
implementation proof and test readiness and before review publication. It owns
the command execution, the results and their acceptance. Do not run a
substitute command or create a receipt by hand.

Read coverage through the read-only status command, including after `done`:

```bash
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration status --json \
  --runs-root ".claude/reviews/wave-gate-runs"
```

Relay `waveCompletionSuiteReadiness` and its independent `projectVerificationCoverage`; do not reconstruct coverage from a check count or today's source file:

- `configured` has non-empty sorted `checkIds`. Configuration is not a pass; only accepted suite evidence establishes those commands' acceptance.
- `not-configured` with `engine-default` means the manifest was absent at population; `empty-operator-manifest` means it explicitly listed zero project checks. Both allow engine-only advancement. Report **Reserved checks accepted; Project verification NOT CONFIGURED**, not "project verification passed."
- A completed Wave reports its archived receipt roster. A reserved-only receipt has reason `historical-unknown`, because it cannot distinguish an absent manifest from an empty one.
- Before population freezes the manifest (every phase before `execute`) the readiness fact itself is `unavailable`; do not invent coverage for it. A required, rejected or stale outcome is not a pass because checks are configured.

Coverage is a report, not a waiver: it never claims that an unconfigured test, build or typecheck category ran. The manifest is installed with `write-verification-manifest` before population; later edits do not replace the frozen commands.

## Retiring a Wave Gate blocked by legacy Requirement scope

`upgrade-spec-trace` refuses active Wave Gate authority by default. Normally,
finish the registered run. Only when that exact run cannot finish because its
legacy Requirement scope is wrong, first record the operator decision on the
protected run and then request the explicit atomic retirement:

```bash
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration abandon \
  --runs-root "<exact-active_wave_gate.runsRoot>" \
  --run "<exact-active_wave_gate.runId>" \
  --reason "legacy Requirement scope prevents this Wave Gate from completing"

bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper upgrade-spec-trace \
  --retire-abandoned-run \
  < /path/to/exact-trace-ownership.json
```

Normally omit `--superseded-by`; no replacement owns protected authority yet.
If the abandonment did name a successor Run Directory, the upgrade audits that
pointer but does not install it as active authority. The upgrade re-proves the abandonment and the run's Wave authority, installs
the v2 ownership, records the retirement and clears only the retired active
authority with its stale review epoch and spec-check scope. Task
implementation and review evidence and completed history survive. Missing,
unreadable, foreign, changed, non-abandoned or superseded authority is refused.
After success, start a fresh Wave Gate normally; never clear protected fields by
hand. See `docs/reference/recovery.md` for the ownership JSON contract.

## Restarting an exhausted reviewer run

Only when the blocked diagnostic says Wave reviewer **attempt 2 exhausted**, name
a fresh replacement run id and invoke the engine-owned restart:

```bash
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration restart \
  --runs-root ".claude/reviews/wave-gate-runs" \
  --run "<exhausted-run-id>" \
  --new-run "<fresh-replacement-run-id>"
```

A slot that failed `prior-unassessed` is exhausted this way too: its final
attempt left an issued prior Finding without a verdict, and the engine records
no verdict in the reviewer's place (ADR-0128), so the gate stays blocked until
the restart re-issues the slot. Its diagnostic and status line name the slot,
the omitted Findings and this command with the runs root and run id filled in.

The restart refuses while any outstanding slot lacks a durably captured
attempt-2 rejection. On success it retires the old run and returns the
replacement `spawn-batch`. Every reviewer slot the old run accepted carries into
the replacement by reference (ADR-0089), so the batch is spec-check plus only
the exhausted slots. A Task whose whole roster was accepted gets no request.
A Task whose reviewed bytes, Review Generation, prior Findings, roster or
Subject Digest (the rest of its review subject, ADR-0091) changed, or a run
registered under the earlier reviewer protocol, is reissued in full. A narrowed
Task whose reviewed bytes changed gets its whole roster, not the narrowed one
(ADR-0094), and its message says why the narrowing no longer holds. An edit to
the plan reissues every Task in full, one with a narrowed roster included, and
so, once, does evidence recorded before the plan was sealed. The restart names each such Task in one
`wave-gate-restart-not-carried` JSON line on stderr; tell the operator each
distinct `message` in it. For a
partly accepted Task, a disposition that changed which advisories are issued
(ADR-0090) is such a change; a whole-roster acceptance is issued to no
reviewer, so a disposition never stops it carrying. Execute that exact batch normally. The old transcripts remain as audit
evidence. Never repair, copy, or delete exhausted transcripts by hand.

## Reopening a completed Wave after Review Packet integrity loss

If a full-tier lint remediation changed declared bytes after accepted review evidence, completion is protected-blocked until the review is refreshed. For an already completed Wave, use the engine-owned recovery with the exact terminal registration and the exact engine-derived Task list:

<!-- wire-example: completed-wave-reopening -->
```bash
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper reopen-completed-wave \
  --runs-root ".claude/reviews/wave-gate-runs" <<'JSON'
{"runId":"<completed-run-id>","wave":3,"authorityDigest":"<completed-authority-digest>","taskIds":["T19","T22"]}
JSON
```

Loom reopens exactly the Tasks whose current declared bytes differ from the reviewed ones. A packet too old to carry a byte snapshot records `legacy-workspace-authority-unverifiable` and requires every completed Task of that Wave. The command refuses an active gate, any later-Wave progress, a wrong Task list, and a packet with no drift. Each reopened Task returns to pending revalidation at a fresh Review Generation, and the Wave's implementation, test and review gates reset. Re-spawn every reopened Task before the next Wave Gate: an Agent may make no production change if the code is correct, but must finish with fresh test evidence. Then start a fresh Wave Gate. It carries the accepted reviews of the Tasks the reopening left alone (ADR-0091), so it reviews the reopened Tasks only.

## Recovering an orphaned active run

If `orchestration status --json --runs-root ".claude/reviews/wave-gate-runs"`
reports that the protected active Run Directory is missing, use the dedicated
engine operation. Read the exact `runId`, `wave`, and `authorityDigest` from
`active_wave_gate`; name one fresh replacement run id; then run:

```bash
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration recover-orphan \
  --runs-root ".claude/reviews/wave-gate-runs" \
  --run-id "<exact-missing-active-run-id>" \
  --wave "<exact-active-wave>" \
  --digest "<exact-active-authority-digest>" \
  --new-run "<fresh-replacement-run-id>"
```

Recovery refuses unless the requested authority and runs root exactly match
protected state, the old direct-child entry is absent, the replacement is
pristine, and no review or implementation subagent is active for this Task
Graph. It keeps every Finding, Refutation, Resolution and Review Generation,
installs the replacement as the active run and returns the fresh `spawn-batch`;
execute only that batch. Repeating it after it succeeds changes nothing.

Do not recreate an empty old directory, copy another run's artifacts, remove
`active_wave_gate` manually, delete failed replacement directories, or use
`cleanup-state` unless you explicitly intend to discard orchestration history.
