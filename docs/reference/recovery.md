# Recovery operations

The operator commands that change protected state to recover a run: remediation, reopening a Task or a completed Wave, and upgrading or amending the spec trace. Symptoms and when to reach for each are in [Operations](../operations.md); the read-only helpers are in [Helpers](helpers.md). `$LOOM_DIR` is defined in [Operations → Prerequisites](../operations.md#prerequisites).

These operations change protected state. Each is the only sanctioned way to make its change: never edit the graph instead, and never use `populate-task-graph --force` as a recovery, because it resets every Task and discards all settled evidence.

## Implementation escalation (semantic attempt 2 exhausted)

A modern implementation Task gets exactly two semantic attempts ([Implementation attempts and settlement](../verification.md#implementation-attempts-and-settlement)). When attempt 2's settlement also fails its proof, the lineage records an `escalation-required` receipt and further implementation dispatch is refused — the engine will not spin a third unreviewed attempt. Attestation byte drift is terminal on attempt 1 because refreshing its baseline would certify child-authored bytes. The direct exit from either terminal state is `remediate`; it is deliberate, reason-echoed, and never rewrites history:

```bash
# Consume the escalation: append one escalation-remediated receipt and return
# the Task to a fresh attempt 1 (operator repaired the environment, re-scoped
# the Task, or otherwise sanctioned a new proving round).
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration remediate \
  --task <task-id> \
  --receipt <exact-terminal-escalation-receipt-id> \
  --reason "<why a fresh attempt is now sanctioned>"

# Separately, arm re-attestation only on an eligible pending, nonterminal Task
# when the declared artifacts already carry the completed work
# (populate-task-graph --force reset, reopened Wave). An anchor-only repair
# needs no attestation: amend-spec-trace keeps implementation proof.
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration attest \
  --task <task-id> \
  --reason "<why the work is known to be already present>"
```

`orchestration status` names the exact command for each escalated Task in its `implementation-escalation-required` reason, with the Task and receipt filled in and shell-quoted; only `--reason` is yours to write.

`remediate` requires the exact receipt id of the Task's terminal escalation and refuses a repeat (`no longer escalated`), a live attempt, or a wrong receipt — all without touching state. The receipt is appended only; history start and the seed predecessor are untouched, and the walk past the remediation receipt lands on a fresh attempt 1 with a full two-attempt budget. A Task armed for attestation leaves the mode, so that attempt may change its files. The reason is echoed to stdout only; it is never persisted into the graph.

An escalation ends a reopen scope (`--needs tests`, `comments` or `refactor`): the Task gets the default Proof, so the fresh attempt 1 is a full re-implementation that owes the I6 red-then-green order, which a comment fix or a refactor cannot show. When the escalated Task's latest reopening granted such a scope, the status reason and `remediate`'s output say so ([ADR-0159](../adr/ADR-0159-a-reopen-scope-ended-by-escalation-can-be-restored.md)). For a comments or refactor scope they name the command that restores it, `rescope-reopening --wave <N> --task <id> --needs <comments|refactor> [--runs-root <dir>] --reason <text>`: run it after `remediate` and before dispatching. `rescope-reopening` does not restore a tests-only scope; let the full re-implementation settle, then reopen the Task with `--needs tests`.

`attest` refuses a live attempt, an escalated lineage (remediate first), a satisfied proof, a repeat (`already in attestation mode`), and an unknown Task — all without touching state. It rewrites exactly the proof surface under the TaskGraph lock: one scope-wide attestation obligation plus one attested obligation per declared artifact, a regression-required/new-tests-waived stored policy (the legacy `new_tests_required` boolean is cleared, not flipped — a `false` there would contradict the required regression at the load boundary), and the `implementation_attestation: true` flag. The policy it replaces is recorded as `attestation_replaced_policy`. Lineage, baselines, and history are untouched. The dispatch binding requires the engine-derived `LOOM_IMPLEMENTATION_ATTESTATION_CONTEXT` line on every dispatch and refuses it on non-attestation Tasks. The attested child must change nothing inside the attempt scope, and the edit guard refuses its Edit and Write outright ([ADR-0085](../adr/ADR-0085-an-attesting-attempt-cannot-write.md)); on Pi the child's write grant names the Task it checks. Its Bash commands that may write, move, delete or restore a scope file are refused too. It owes no red run, and each engine test run it counts must have run over its whole attempt baseline: a run over moved or restored bytes is refused as evidence ([ADR-0127](../adr/ADR-0127-a-test-run-is-evidence-only-for-the-bytes-it-ran-over.md)). Drift stays the backstop: any byte move fails the scope obligation and terminalizes that attestation lineage, so it can never become a refreshed attempt-2 baseline. Restore the intended bytes, use the exact terminal receipt with `remediate`, then arm `attest` again for another proving round. The classified regression still runs. Reconcile measures drift against the attempt baseline (never the population baseline), so pre-existing population-relative changes are the attested work, not writes. Whatever may change the Task's bytes ends attestation mode ([ADR-0188](../adr/ADR-0188-a-task-leaves-attestation-with-the-policy-it-entered-with.md)): `reopen-task`, a Contract Revision, `reopen-completed-wave`, a dependency it gains (`add-task --before`, `add-dependency`) and `remediate`. The Task gets back the policy `attest` replaced and a fresh pending Proof under it, so it owes again what it owed before it was armed, new tests and the I6 order included. A Task armed before the engine recorded that policy keeps the attestation's, with new tests still waived; the command that ended the mode says so. Re-arm `attest` afterwards only if the work turns out to need no change.

## Adopting engine-run test evidence on a live graph

A TaskGraph populated before engine-run test evidence existed admits an agent's own test commands, so a project whose runner Loom reads no report from (mocha, say) can never show a qualifying I6 red: its Tasks fail with `red-missing` (`untrustedOnly: true`) on both attempts. Once the frozen manifest declares an `affectedRunner` that writes a JUnit report, adopt engine-run evidence:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration adopt-engine-run-tests \
  --reason "<why: e.g. the project runner writes no report the recorder reads>"
```

It refuses outside execute, while any implementation attempt is reserved or a subagent is active, and when the frozen manifest has no `affectedRunner`; it is idempotent. The adoption is recorded on the field with the reason. From then on every brief carries the **Test evidence: engine runs only** paragraph with the `helper run-tests` call. A Task whose attempt 2 already failed I6 under the old mode needs `remediate` with its terminal receipt before it is dispatched again ([Implementation escalation](#implementation-escalation-semantic-attempt-2-exhausted)).

## Raising the time limit of a Wave check

A Wave Gate blocks when a completion check is stopped at its time limit ([ADR-0200](../adr/ADR-0200-a-check-that-ran-out-of-time-decided-nothing.md)). Free the machine and resume first. When the check is stopped again and does not hang, its limit is too short. Raise it, then resume the same run:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration raise-time-limit \
  --check <check-id> --timeout-ms <new limit> \
  --reason "<why: e.g. a passing suite takes 620 s>"
```

The blocked gate's message prints the command with the check filled in. The new limit holds for the rest of the run, in later Waves too. The manifest does not change: the raise is appended to `completion_time_limits` with the limit before it and the reason. Correct the manifest as well, for the next population.

It refuses outside execute, for a check the frozen manifest does not have, for a limit below the one in force or above 86400000 ms, for a reason that is not one line of at most 500 characters, and while the active Wave's completion suite is accepted. Repeating the limit in force changes nothing. A suite that is running during the raise records no receipt and no passes in the State File. A result it publishes to the Run Directory lies under the old suite digest and is not replayed. Resume, and the suite runs under the new limit. The check's [recorded pass](../adr/ADR-0194-a-completion-check-is-not-repeated-for-paths-that-cannot-affect-it.md) no longer counts after a raise, so it runs once more.

## A guard reaches no verdict

A Claude Code tool call is refused with `[loom] <guard> reached no verdict: <why>` when the guard's engine was killed, crashed, hung or printed something that is no answer ([ADR-0226](../adr/ADR-0226-a-guard-that-reaches-no-verdict-refuses-the-call.md)). `[loom] <guard> cannot run (…)` means that `bun` is not on the `PATH` Claude Code was started with, or that `CLAUDE_PLUGIN_ROOT` is not set. When the guard's script itself fails, Claude Code 2.1.295 and later refuse the call in words of their own.

- **It happens now and then, with `killed (signal 9)`:** the machine runs out of memory. Free some, then have the agent make the call again.
- **`it did not finish within 300 seconds`:** a guard that hangs, or a very slow disk. For the second, start Claude Code with `LOOM_GUARD_LIMIT_SECONDS=320`, the most a guard takes.
- **`lint-file reached no verdict: it did not finish within 5 seconds`:** the edit is on disk but was not linted. The lint has its own limit, which nothing raises. Once is a busy machine. Every time on one file is a lint rule that runs too long on it, or a file too large to lint.
- **It happens on every call:** Loom is broken here, and inside the session nothing can repair it, because the repair is refused too. Repair it from a terminal of your own, where no guard applies.

To see the guard's own error, run in that terminal, in the project's directory, with the name the refusal gives (for `lint-file`, `post-tool-use` in place of `pre-tool-use`):

```bash
echo '{"session_id":"check","tool_name":"Bash","tool_input":{"command":"true"}}' \
  | bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" pre-tool-use <guard>; echo "status $?"
```

Status 0, or status 2 with a reason that speaks of the call, is a working guard. A stack trace or any other status is the fault. Otherwise put the plugin directory back on a revision that works, run `bun install` there when a module is missing, or start Claude Code with `LOOM_ENGINE_STORE=off` when only the stored engine of a pinned graph is broken.

When Claude itself should do the repair, start one session with every hook off:

```bash
claude --settings '{"disableAllHooks": true}'
```

No guard of any plugin applies in that session, so use it for the repair only and leave the orchestrated project alone. `LOOM_GATE=off` turns off the rules gate and no other guard.

## The engine changed under a live orchestration

Population pins the TaskGraph to the Loom engine revision it ran on (`engine_revision`: the content-addressed runtime revision of the installed package; loom#198, Cause 4). The State File's one write boundary refuses to persist a graph pinned to any other revision, so hooks and helpers on a different engine never judge the run by different rules. Reads and the guards are unaffected. The refusal names both revisions and leaves the State File untouched.

Under Claude Code a pinned graph's hooks run the engine it is pinned to, not the checkout ([ADR-0115](../adr/ADR-0115-a-pinned-taskgraph-runs-its-materialized-engine.md)). Population and adoption materialize the running package in the engine store, `~/.cache/loom/engines/<64 hex digits of the revision>/` (or `$XDG_CACHE_HOME/loom/engines`, or the absolute path `LOOM_ENGINE_STORE` names), and print where the graph's hooks run. The launcher in `engine/src/cli.ts` runs that copy for every invocation whose State File is pinned to it, except an adoption, which runs the engine it was invoked from. A pull of the plugin checkout therefore reaches only new orchestrations and those that adopt. `LOOM_ENGINE_STORE=off` switches this off. Copies no launch used for 14 days are removed by the next materialization.

The refusal still applies whenever an invocation runs another engine: under Pi, which loads the engine in process and returns the refusal in the subagent tool result instead of a note; for a graph pinned before the store existed, which has no copy (the launcher says so on stderr); with the store off; when a copy cannot be loaded; or when choosing the engine fails (the launcher names the cause on stderr). A refused hook now tells the orchestrator. Its next Task/Agent result carries a note headed "Loom refused to write the TaskGraph", naming the hook, the agent, both revisions, why the pinned engine did not run, and the exact adoption command below.

When the plugin checkout changed (a pull, a merge, a branch switch) and the run was refused, either restore the engine the run was pinned to, or continue on the running one:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration adopt-engine-revision \
  --reason "continue on main after the fix for #196"
```

It requires no active subagent (checked before and under the lock) and a non-blank `--reason` of at most 500 characters. It moves the pin to the running revision and appends `{ from, to, reason }` to `engine_revision.adoptions`, an unbroken chain the State File parser checks. A graph populated before pins existed has no pin and is not enforced; adopting gives it its first one (`from: null`). Re-population keeps an existing pin, so re-populating with `--force` on another engine is refused like any other write; adopt first. Repeating it on the running revision changes nothing. A project that holds the engine package itself (Loom orchestrating its own checkout in place) is recorded as `self-hosted`, since every Wave changes the engine it runs on; nothing is enforced there and adoption is refused. Develop Loom in a worktree, never in the checkout the plugin path points at.

Adoption also materializes the engine it pins, so a repeat on a graph already pinned to the running revision gives a graph pinned before the store existed its copy.

A settlement refused for a revision mismatch leaves its attempt unsettled, but its SubagentStop cleanup still removes the agent's sidecar and roster line. Adopt (or restore the engine). Then its Task keeps its reservation, which the next dispatch reclaims as `unclaimed` once its start window has passed and no implementation agent on the graph could still be serving it ([ADR-0123](../adr/ADR-0123-a-reservation-is-reclaimed-only-when-its-agent-is-proven-gone.md)); the reclaim records why. Then dispatch the Task again from its brief. A refused settlement is not replayed: it would judge the attempt by an engine it was not dispatched under, and adoption must wait until the agent that produced it is gone.

## Rewriting skeletons after an engine update

An engine update can change the canonical bytes of a skeleton. One example is [ADR-0138](../adr/ADR-0138-a-typescript-skeleton-quotes-its-strings-as-the-acceptance-tests-do.md), where a TypeScript skeleton started quoting its strings as the acceptance tests do. Another is [ADR-0153](../adr/ADR-0153-a-typescript-skeleton-is-laid-out-as-the-project-formatter-prints-it.md), where a TypeScript skeleton started following the repository's Biome or Prettier layout. Editing that formatter configuration changes the bytes the same way. Skeletons the earlier engine wrote keep its bytes, and a project formatter check in the Wave completion suite can reject them. Registration rewrites an untouched skeleton only when a Task that holds it registers, so a Wave whose gate already runs needs the rewrite now. Never rewrite a skeleton by hand: its record names the engine's bytes, and hand-written bytes read as an implementer's edit.

1. Adopt the engine that writes the new bytes ([above](#the-engine-changed-under-a-live-orchestration)).
2. If a Wave Gate run is live, end it (the refresh refuses while one is live, because the gate froze the workspace it judges):

   ```bash
   bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration abandon \
     --run <runId> --runs-root .claude/reviews/wave-gate-runs \
     --reason "skeletons rewritten in the adopted engine's canonical bytes"
   ```

3. Rewrite the skeletons:

   ```bash
   bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration refresh-skeletons
   ```

   It takes no arguments and requires no active subagent (checked before and under the lock). It prints one line per skeleton:
   - `refreshed <path> (<contract>)` — rewritten through the writer's digest-guarded replace, with its record re-stamped and its origin kept;
   - `re-recorded <path> (<contract>)` — the file already held the canonical bytes, so only the record moved;
   - `held <path> (<contract>): <why>` — never written. The reasons are edited bytes, a missing file, a binding that no longer resolves, or a types file that changed since the skeleton was written (a Contract Revision refreshes that one).

   The last line gives the tally. A second run reports everything `already current` and changes nothing.
4. Check that the formatter accepts the files, commit them if your workflow commits between Waves, and start a fresh Wave Gate with `/wave-gate`.

## A run moved to another checkout

The TaskGraph names its Phase Artifacts (`spec_file`, `plan_file`, `phase_artifacts`) project-relative, resolved against the TaskGraph Project Boundary. A graph written before that rule may hold an absolute path from the checkout it was written in, for example an architecture agent that wrote its plan as `/Users/<user>/dev/<repo>/.claude/plans/….md` ([ADR-0107](../adr/ADR-0107-phase-artifacts-are-stored-project-relative-and-relocated-by-an-audited-edit.md)). When the run moves to another worktree or machine, that path names nothing there, and `helper orchestration brief` refuses, naming the field and the relocation:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration relocate-phase-artifacts \
  --from /Users/<user>/dev/<repo> \
  --reason "run handed from the laptop to the workstation mid-Wave"
```

`--from` is the root of the checkout the graph was written in. The engine never guesses it; the brief's suggestion is only the path before its `.claude/` segment. Under the TaskGraph lock, with no active subagent (checked before and under the lock) and no live Wave Gate run (complete or abandon it first; an abandoned run's tombstone does not block, because the successor install retires its epoch), every absolute Phase Artifact path:

- must lie under `--from` or inside this checkout (`outside-former-root`);
- is rewritten as its project-relative path, and the rewritten `spec_file` must still be a spec under the run's `spec_dir`, the rewritten `plan_file` a plan under `.claude/plans/` (`not-a-phase-artifact`);
- must name a regular file in this checkout, reached without following a symlink (`missing-in-checkout`).

Any refusal changes nothing. On success one `phase-artifacts-relocated` audit (`from`, `reason`, and each `{field, before, after}`) is appended to `phase_artifact_relocations`, which the State File parser checks and re-population keeps. Relative paths, the `task_graph` sentinel and historic evidence (review packets, Run Directories) are untouched. A graph with no absolute artifact path is unchanged, so a replay writes nothing. Then re-read status and dispatch from the brief. A run moved to another machine usually also needs `adopt-engine-revision` (above) at its first write.

## A run that replays its own failure

A run replays the results it recorded: resuming it after an engine fix shows the same blocked diagnostic, because the fix never re-judges what the run already holds. Abandon it (`helper orchestration abandon`) and start a fresh run with a new `--run` id; resuming an abandoned run says which (`advance <successor>` when it names one, otherwise start a fresh run).

## Reopening an implemented Task to fix a Wave Gate Finding

Use this when a Wave Gate Finding, critical or advisory, must be fixed in a Task that is already `implemented`: abandon the gate run, reopen the Task, and dispatch it again.

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration abandon \
  --runs-root ".claude/reviews/wave-gate-runs" --run "<run-id>" --reason "fix comment-analyzer-1 first"
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration reopen-task \
  --wave 2 --task T4 --finding T4:comment-analyzer-1 --reason "the comment contradicts the code"
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration brief --task T4
```

`reopen-task` is the engine operation that makes an `implemented` Task of the active Wave dispatchable again ([ADR-0045](../adr/ADR-0045-an-implemented-task-is-reopened-through-one-engine-operation.md)). Under the TaskGraph lock it requires all of the following:

- the execute Phase, with `--wave` equal to `current_wave`;
- no completed history for that Wave;
- `active_wave_gate` absent, or an abandoned tombstone for that Wave that names no successor (abandoning with `--superseded-by` authorizes exactly that successor, so start it instead);
- no executing Task, no active implementation attempt, and no active subagent (checked before and under the lock);
- every `--task` (one or more, distinct) is `implemented` in that Wave, with an implementation lineage that can derive a dispatch (an escalated lineage is remediated first, with `helper orchestration remediate`);
- each `--finding <task-id>:<finding-id>` an open Finding of a `--task` (`finding-not-open` otherwise), and every `--task` with open Findings answered by one or by `--no-finding <task-id>` (`findings-unnamed` otherwise, listing the open ids);
- a non-blank `--reason` of at most 512 characters.

The audit records the named Findings ([ADR-0176](../adr/ADR-0176-a-reopening-names-its-findings-by-id.md)). The Task's brief carries each one that is still open, as its reviewer reported it, and its next review is issued each. Naming a deferred or dismissed advisory ends that decision: it is issued again and, if it stays open, must be decided again. A later `reopen-task` of the Task replaces the Findings its brief carries. While the reopened Tasks still await their attempt, the same Tasks with other Findings are refused as `findings-conflict`.

It then applies the transition a Contract Revision uses. The abandoned run's review epoch, spec-check, suite receipt and tombstone are retired, the run is recorded in `retired_wave_review_runs`, and review evidence that run accepted is kept as Findings. The other Tasks keep the acceptances that run recorded, and the next fresh Wave Gate carries each one whose Subject Digest is unchanged ([ADR-0091](../adr/ADR-0091-a-fresh-wave-gate-carries-unchanged-tasks-accepted-reviews.md)); a disposition recorded on one of their advisories does not stop that carry. Each named Task returns to protected `pending` revalidation at a new Review Generation, and its Findings stay as prior Findings for the next Review Run, less the advisories [deferred or dismissed](#recording-advisory-dispositions) over a region that did not change. The Wave's gate bits reset (`impl_complete: false`, `tests_passed: null`, `reviews_complete: false`), and the Wave's other Tasks stay `implemented`, except its `implemented` Distill Task, which returns with them (see [The distill pass](../verification.md#the-distill-pass-distill-task)). One `implemented-tasks-reopened` audit is appended to `task_reopening_history`, recording the Wave, the Task ids, the Distill Tasks among them that the engine swept back unnamed (`sweptDistillTaskIds`, absent when there is none), the reason, and the abandoned run id (or `null`). Status then owes each reopened Task an `initial-implementation` dispatch, `brief` renders it, and the Wave Gate cannot start until each settles afresh. Re-running the same command while those Tasks still await re-implementation changes nothing. The same request after they are `pending` but with a different reason, or for a Task that is no longer `implemented`, is refused. `populate-task-graph --force` is never the recovery: it resets every Task and discards all settled evidence.

### A Finding that needs only tests

When new or strengthened test rows close the Finding (a surviving mutant, an uncovered case), add `--needs tests` ([ADR-0093](../adr/ADR-0093-a-reopen-names-what-the-finding-needs.md)):

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration reopen-task \
  --wave 2 --task T4 --no-finding T4 --reason "INV-3's boundary mutant survives" --needs tests
```

The default, `--needs implementation`, is the full re-implementation described above. A tests-only reopening also stores a protected `reopen_scope` on each named Task: its `file_list` split by the frozen Test-File Classification into `testFiles` and `implementationFiles`, and `reopening`, the position of this reopening's audit in `task_reopening_history`. The Task's first attempt after the reopening captures `reopen_baseline` at registration; the State File refuses a registered attempt without it. The Task's pending Proof is derived from that scope: `task-completed`, a passing-tests proof, `test-files-changed` (at least one test file differs from the baseline) and `implementation-files-unchanged` (none of the implementation files does). The passing-tests proof is `regression-test-pass` while the Task's policy requires regression. Under a regression waiver (an Acceptance Contract's red window, say) it is `test-files-pass` instead ([ADR-0106](../adr/ADR-0106-a-tests-only-reopening-under-a-waived-regression-owes-a-passing-run-of-its-test-files.md)): a trusted ledger run, after the attempt's last write to a scope test file, that collected every scope test file, ran at least one test in each, failed none, had no collection error and exited 0. The waiver takes away the full suite, never that run. A gap fails the attempt as `proof:test-files-pass-unproven:<gap>`, one of `run-missing`, `run-before-last-test-write`, `test-file-not-collected`, `test-file-collection-error`, `test-file-failed`, `test-file-ran-no-tests`, `runner-exit-nonzero` or `ledger-unavailable`. The Proof never owes both. It owes no `new-tests` and no I6 `red-then-green` order, so no production edit is ever needed, and an implementation file whose bytes differ from the baseline at the end fails as `implementation-files-changed`, naming the files (a fully reverted write leaves no difference). The State File proves each scope, and the settled Proof that records it, against the audit it names and the frozen classification. The audit records `needs: "tests"` (a default reopening records no `needs`), status prints the tests-only appendix in the dispatch it owes, and the brief states the obligations and lists the off-limits files.

The scope lasts through a retry, which is measured from the same baseline, so a production write in attempt 1 still fails attempt 2 unless it is reverted. It ends when the lineage settles: `implemented` keeps the satisfied tests-only Proof as the record, and an escalation turns the Task into a full re-implementation, so `remediate` dispatches one. The operator can end it sooner by [widening the reopening](#widening-a-scoped-reopening). `--needs tests` is refused (`tests-only-*`) for a Distill Task, an Acceptance Contract writer, a Task whose `file_list` names no test file (reopen that one in full, re-scope it to add the test file, let it settle, then reopen it with `--needs tests`), and a TaskGraph frozen before the Test-File Classification. While the reopened Tasks still await their attempt, the same Tasks with other `--needs` are refused as `needs-conflict`. `attest` refuses a tests-only Task. `rescope-task` re-classifies a tests-only Task's files before its first attempt and refuses once that attempt has captured the baseline.

### A Finding that needs only a comment fix

When the Finding is about a comment in an implementation file (a stale or wrong header or doc comment), add `--needs comments` and name the runs root of the run that reviewed the Task ([ADR-0149](../adr/ADR-0149-a-comments-only-reopening-owes-comment-only-implementation-changes.md)):

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration reopen-task \
  --wave 4 --task T61 --finding T61:comment-analyzer-1 --reason "the header misdescribes the module" \
  --needs comments --runs-root .claude/reviews/wave-gate-runs
```

`--runs-root` is required with `--needs comments` and refused without it. Under the State File lock the engine reads each named Task's Review Basis (the accepted review's Review Packet, from the basis run's Run Directory under `--runs-root`, proven to be that basis) and the worktree bytes of each file it froze, without following a link. Each Task stores a protected `reopen_scope` of `{needs: "comments", implementationFiles: [{path, before}], testFiles, reopening}`: the frozen Test-File Classification's split, with each implementation file's comment fingerprint in the basis (its bytes' digest, and the digest of its comment-stripped form when a lexer reads it). It stores no `reopen_baseline`: every attempt is measured from the basis. The pending Proof is `task-completed`, `regression-test-pass` (or `test-files-pass` over the scope's test files under a regression waiver, which then needs at least one test file), and `implementation-changes-comment-only`. It owes no `new-tests` and no I6 `red-then-green`, so the red-then-green guard admits the implementation write. At settlement the engine fingerprints each scope implementation file; one whose change since the basis is code fails the attempt as `implementation-changes-beyond-comments`, naming the files. A comment change passes, as does any change to a documentation file; test files may change. TypeScript, JavaScript, Java and Lua comments are read (Lua: `--` line comments, `--[[ ]]` and `--[==[ ]==]` long comments); a change inside a string, `"--"` included, is code, and any other implementation file must stay byte-identical. The audit records `needs: "comments"`, the dispatch appendix and the brief state the allowed edits file by file, and the next Wave Gate narrows the Task's review to comment-analyzer plus the owners of its prior Findings ([ADR-0094](../adr/ADR-0094-a-re-reviewed-tasks-roster-follows-what-changed.md)).

`--needs comments` is refused (`comments-only-*`) for a Distill Task, an Acceptance Contract writer, a TaskGraph frozen before the Test-File Classification, a Task whose `file_list` names no implementation file (use `--needs tests`), a regression waiver with no test file to run, a Task with no Review Basis, a basis that cannot be read from `--runs-root` or moved after it was read, a file the basis froze no bytes of, and an implementation file whose worktree bytes already differ from the basis beyond comments (`comments-only-code-changed`: restore the reviewed code, or reopen in full). Its lifecycle is the tests-only scope's: a retry keeps it, `implemented` ends it with the satisfied Proof as the record, and an escalation turns the Task into a full re-implementation. `attest` and `rescope-task` refuse a comments-scoped Task.

### Re-scoping a pending full reopening to comments

A Task reopened with the default `--needs implementation` for a comment Finding owes the I6 order, which a comment edit cannot show: its attempt settles `retry-required` with `proof:red-then-green-unproven`. A Task reopened with `--needs comments` or `--needs refactor` whose attempt escalated is in the same place once it is remediated: the escalation ended its scope, and its fresh attempt is a full re-implementation. Re-scope its pending reopening in place, keeping its attempt history, failure and owed retry:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration rescope-reopening \
  --wave 4 --task T61 --needs comments --runs-root .claude/reviews/wave-gate-runs \
  --reason "T61:comment-analyzer-1: header comment fix only"
```

It requires what `reopen-task` requires of the Wave (the execute Phase, no live Wave Gate run, no reservation, attempt or active subagent, checked before and under the lock) and of the Task: `pending` in the active Wave under the last reopening that named it, that reopening a full one as it stands (it granted no scope, or every scope it or an earlier re-scope granted was [widened](#widening-a-scoped-reopening) or ended by an escalation of that reopening's own lineage, [ADR-0159](../adr/ADR-0159-a-reopen-scope-ended-by-escalation-can-be-restored.md)), the Task holding no scope and not attesting, and its lineage able to derive a dispatch (its first attempt or a retry; an escalated one is remediated instead). It then reads the Review Basis as `reopen-task --needs comments` does and refuses for the same `comments-only-*` reasons; `comments-only-code-changed` here names a non-comment change the stuck attempt already made, which must be reverted first. On success the Task carries the comments `reopen_scope` citing that reopening and the pending comments Proof, and one `pending-reopening-rescoped` audit (Wave, Task, reopening position, `needs`, reason) is appended to `reopening_rescope_history`. `task_reopening_history` is unchanged: a re-scope is not a reopening. Repeating the same command changes nothing. Its refusals are `wrong-wave`, `wave-completed`, `unknown-task`, `foreign-task`, `not-pending` (an implemented Task is reopened with `--needs comments` instead), `attesting`, `already-scoped` (a scope is in force; [widen it](#widening-a-scoped-reopening) if it is the wrong one), `not-reopened`, `reopening-scoped` (the reopening granted a scope the Task no longer carries, and the lineage after that reopening holds fewer escalations than the grants no widening ended, so how the scope ended cannot be told: reopen the Task instead; status and `remediate` say so too), `lineage-not-dispatchable` (an escalated Task is remediated first), the Wave-reopening refusals, and the `comments-only-*` ones. Then dispatch the retry with `brief`; its appendix says the prior `red-then-green-unproven` failure is not this attempt's to satisfy.

### A Finding that needs a behaviour-preserving change

When the Finding asks for a change to implementation files that keeps their behaviour (a type narrowing, a switch made exhaustive, a renamed local, a comment beside such a change), add `--needs refactor` ([ADR-0151](../adr/ADR-0151-a-refactor-reopening-owes-a-green-baseline-not-a-red.md)):

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration reopen-task \
  --wave 4 --task T25 --finding T25:type-design-analyzer-2 --reason "narrow the status union" --needs refactor
```

No `--runs-root`: it is refused with `--needs refactor`. Each named Task stores a protected `reopen_scope` of `{needs: "refactor", implementationFiles, testFiles, reopening}`, its `file_list` split by the frozen Test-File Classification (deleted test files dropped), both lists non-empty. Like a tests-only scope, the Task's first attempt captures `reopen_baseline` at registration, and every attempt is measured from it. The pending Proof is `task-completed`, the passing-tests proof (`regression-test-pass`, or `test-files-pass` over the scope's test files under a regression waiver), `implementation-changed` (at least one scope implementation file differs from the reopen baseline; failure `implementation-not-changed`) and `green-before-implementation-write` over the scope's test files. It owes no `new-tests` and no I6 `red-then-green`.

`green-before-implementation-write` is judged from the attempt's ledger by I6's own reading of the epoch: the first trusted green run of the scope's test files (exit 0, each file collected, ran at least one testcase, failed none) that ran over each implementation file at its attempt-baseline or proof-baseline bytes (the ADR-0127 binding), before the epoch's first write to a scope implementation file. A gap fails the attempt as `proof:green-baseline-unproven:<gap>`: `implementation-write-missing` (the ledger shows no implementation write), `green-missing` (the first write came before every such green; "only untrusted runs" when the epoch held runs that could not count, or the result was Pi-structured), or `ledger-unavailable` (no judgment reached the Proof, as on reconcile). A red suite before the write is a `green-missing`: a change that turns red tests green changed behaviour, and is a full re-implementation. The dispatch appendix "Refactor reopening (BINDING, ADR-0151)" states the order (green first, then the change, then still green), lists both file lists, and says a prior failure such as `red-then-green-unproven` is not this attempt's to satisfy. The audit records `needs: "refactor"`.

`--needs refactor` is refused (`refactor-*`) for a Distill Task, an Acceptance Contract writer (its tests stay red by contract, so no green can run them), a TaskGraph frozen before the Test-File Classification, a Task whose `file_list` names no implementation file (use `--needs tests`), and one that names no test file (a green baseline must run the Task's own tests: reopen it in full and `rescope-task` a test file in, or reopen it with `--needs implementation`). Its lifecycle is the tests-only scope's: a retry keeps the scope and its baseline, `implemented` ends it with the satisfied Proof as the record, and an escalation turns the Task into a full re-implementation. `attest` refuses a refactor Task, reconcile leaves it to its attempt, and `rescope-task` re-classifies its files before its first attempt and refuses once that attempt captured the baseline (`refactor-attempted`), or when the new file list leaves it no test or no implementation file (`refactor-unclassifiable`).

### Re-scoping a pending full reopening to a refactor

A Task reopened with the default `--needs implementation` for a behaviour-preserving Finding owes the I6 order, which such a change cannot show: its attempt settles `retry-required` with `proof:red-then-green-unproven` (often `implementation-write-missing` or `red-missing`). Re-scope its pending reopening to a refactor in place, keeping its attempt history, failure and owed retry:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration rescope-reopening \
  --wave 4 --task T25 --needs refactor \
  --reason "T25:type-design-analyzer-2: behaviour-preserving narrowing"
```

It requires what the comments re-scope requires of the Wave and the Task, reads no Run Directory (`--runs-root` is refused), and refuses for the `refactor-*` reasons above. On success the Task carries the refactor `reopen_scope` citing that reopening and the pending refactor Proof, measured from the bytes its next attempt registers with, and one `pending-reopening-rescoped` audit with `needs: "refactor"` is appended to `reopening_rescope_history`. The State File proves the scope by that audit, so a re-scope recorded for other needs backs nothing. It accepts a re-scope that replaces a granted scope only when an `escalation-required` receipt of that reopening's lineage ended the scope, or a widening did. Repeating the same command changes nothing. Then dispatch the retry with `brief`.

### Widening a scoped reopening

A scoped attempt can show that its Finding needs more than the scope allows: a `--needs tests` attempt writes the missing test, and the test exposes a real bug that only a production change fixes. Its attempt settles `retry-required`, and the settlement report names the command. Widen the reopening before dispatching the retry ([ADR-0189](../adr/ADR-0189-a-scoped-reopening-widens-without-spending-an-attempt.md)):

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration rescope-reopening \
  --wave 11 --task T89 --needs implementation \
  --reason "the new test shows a duplicate provide is never refused"
```

It works on a tests-only, a comments-only and a refactor scope, before their first attempt too, and takes no `--runs-root`. The scope and its `reopen_baseline` are dropped, and the Task owes the Proof its policy derives, the red-then-green order included. The attempt history, the failure and the owed retry are kept and no receipt is written, so widening spends no attempt; the retry it leaves is still the lineage's last. One `pending-reopening-rescoped` audit with `needs: "implementation"` is appended to `reopening_rescope_history`.

A test the scoped attempt left failing is the red: the retry runs it before its first implementation write. When there is none, the retry writes one first. If the scoped attempt had already changed an implementation file, a test of that change starts green. The command then names those files and says what to do: have the retry add a test that fails against the changed code, or, where attempts share the main tree, undo the change before you dispatch. When the last attempt was not judged under the scope (it was blocked, say), the command tells you to check for such a change yourself.

Its refusals are those of the other re-scopes, and `not-scoped` for a Task that carries no scope, whose next attempt is a full implementation already. A Task with an escalated lineage is refused as `lineage-not-dispatchable` and is remediated instead; the escalation has ended its scope.

A comments-only attempt that changes nothing can settle `implemented`, and then there is nothing left to widen. Its brief therefore asks for a `bug` Problem Report naming the file whose code must change when a comment cannot close the Finding (a `scope-need` report names a file outside the Task's list, and is refused for one in it). Answer it by reopening the Task with `--needs implementation`. After a widening the reopening can be narrowed again, for example to a refactor. Repeating the command changes nothing.

## Answering a Problem Report

Use this when status lists an entry under `problemReports`, or a Wave Gate refuses to start with `Wave <N> has <k> open Problem Report(s)`. An implementation agent stated a problem its Task may not repair ([Problem Reports](../verification.md#problem-reports), [ADR-0178](../adr/ADR-0178-an-agents-problem-report-is-typed-and-answered.md)).

1. Judge it. The engine does not know whether the agent is right.
2. If it is right, act on it. Status prints the recovery that fits:

   | The file the report names | Recovery |
   |---|---|
   | is frozen by an Acceptance Contract | `helper revise-contract --apply` with a patch that corrects it ([A frozen acceptance test or contract types file is wrong](../verification.md#a-frozen-acceptance-test-or-contract-types-file-is-wrong)) |
   | is needed by a reporting Task that is still pending, and no other Task of its Wave lists it | [`rescope-task`](#re-scoping-a-pending-task) |
   | belongs to an implemented Task of the active Wave | [`reopen-task`](#reopening-an-implemented-task-to-fix-a-wave-gate-finding) |
   | belongs to a Task of the active Wave that is not implemented yet | that Task's `helper orchestration brief`, with a `--note`, once status owes it a dispatch |
   | belongs to a Task of a later Wave | hand the report to that Task (below), or [`add-task`](#adding-a-task-to-the-active-wave) to change it now |
   | belongs to a completed Wave, or to no Task | [`add-task`](#adding-a-task-to-the-active-wave) |

   The engine checks that the file may be taken before it prints a re-scope or an added Task. The operation can still refuse for another reason, such as a missing test file, and then says what to add.

   To leave the repair to a Task that has not started yet, hand it the report ([ADR-0193](../adr/ADR-0193-a-problem-report-is-handed-to-the-task-that-repairs-it.md)):

   ```bash
   bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration hand-report \
     --report problem-0123456789abcdef --task T9 --reason "T9 rewrites the ledger"
   ```

   The report stays open. It stops holding its own Wave's gate and holds T9's, and T9's brief and its reviewers carry it. Answer it there, once T9 is implemented. The Task must be pending, not started, and list the file; when it does not list it, the refusal prints the `rescope-task` command to run first. Handing it to another Task later replaces the first. A Task that holds one cannot be withdrawn.

3. Answer it:

   ```bash
   bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration answer-report \
     --report problem-0123456789abcdef --as fixed --reason "reopened T4; the discount is applied once"
   ```

`--as fixed` says it was repaired, and `--as dismissed` that it is no problem. `--as filed` says it is real and tracked elsewhere. It also needs `--reference` with an issue id (`#12`, with the owner and repository before it for another repository) or an https URL, which the other two refuse. A reason or a reference is one line of at most 500 characters. The engine records the answer and does not check that a `fixed` problem is gone.

An answer is final. The same command again changes nothing, and a different answer is refused, naming the one that stands. When a later attempt of the Task reports the same problem again, a `dismissed` or `filed` one stays closed. After `fixed` it becomes a new open report with its own id, which holds its Wave's gate and says `it was answered fixed before`, with that answer's reason. Look for why the fix did not hold before you answer it. The operation needs no quiet Wave, so it runs while other Tasks do. A subagent may not run it.

## Recording advisory dispositions

Use this at a Wave Gate's advisory pause, or after abandoning the run to fix some of its advisories, to record what was decided about each advisory ([ADR-0090](../adr/ADR-0090-advisory-decisions-are-recorded-on-the-taskgraph.md), [ADR-0131](../adr/ADR-0131-advisory-and-spec-decisions-are-typed-records-that-close-only-on-what-they-name.md)). `decide {"kind":"approve"}` is refused, naming each open advisory and what it still needs, until every advisory the pending request issued has a decision that closes it.

<!-- wire-example: advisory-disposition -->
```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration disposition <<'JSON'
{"dispositions":[{"finding":"T4:comment-analyzer-1","decision":"fixed","reason":"reopening T4 to fix it"},{"finding":"T4:code-reviewer-2","decision":"deferred","reason":"the retry policy belongs to T9","target":"T9"}]}
JSON
```

`finding` is the identity the decision request names: `<task>:<finding-id>` for a Task's advisory (a legacy advisory claim is `<task>:legacy-advisory-<n>`), or `spec-check:high-<hex>` for a HIGH line of the Wave's spec-check. `decision` is `fixed`, `deferred` or `dismissed`, always with a `reason` of at most 500 characters. A deferral requires a `target`: the id of a Task that exists, is still `pending` and sits in a later Wave than the active one, or `after-run` for work past this orchestration; prose such as `Wave 5` is refused. `target` is refused on any other decision. The whole request is refused, recording nothing, outside the execute Phase, while a subagent is active (checked before and under the lock), for anything but an advisory the active Wave's gate decides, for an advisory named twice, for an invalid target, for `fixed` on a deferral an earlier Wave routed here, and when a Task's review scope changed between observation and commit. The operation accepts exactly the advisories the Wave Gate's decision request issues and its approval check counts.

What closes an advisory for approval:

- `deferred` (with a typed target) and `dismissed` close it.
- `fixed` closes nothing. The advisory stays open until a reviewer judges it resolved (a spec-check HIGH, until a later spec-check of the Wave stops reporting it). Reopen the Task: its brief lists every advisory recorded `fixed` on it. If the fix will not happen in this Wave, record it `deferred` or `dismissed` instead.
- A version 1 deferral (free-text target, written before ADR-0131) closes nothing; record it again with a typed target.
- A deferral names a Task and does not bring its file. When the Task's Wave is current, status lists under `deferralScope` the files it does not list yet, with one `rescope-task` command for those that can be added and the reason for each other file. Run it before you dispatch the Task. A command marked "refused for now" says what it waits for.
- A deferral an earlier Wave routed to a Task of this Wave is issued again here, with its source and reason. Its target Task's brief and every reviewer packet of that Task carried it. It closes only on a decision recorded in this Wave: `dismissed`, naming what resolved it, or `deferred` again.

In a later review round the default changes ([ADR-0190](../adr/ADR-0190-a-later-wave-gate-round-defers-its-advisories.md)). Once a reopening of this Wave named a Finding and a fresh Wave Gate followed, and while the Wave has no open critical, advisories default to `deferred`:

<!-- wire-example: advisory-disposition -->
```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration disposition <<'JSON'
{"dispositions":[{"finding":"T3:code-reviewer-4","decision":"fixed","reason":"a real race","instruction":"yes, fix the race before we go on"}],"remaining":{"decision":"deferred","reason":"round 2: wording and fixture tidying"}}
JSON
```

- `fixed` is refused without `instruction`: the user's explicit word for that advisory, quoted, at most 500 characters. A `fixed` that an earlier round acted on, or that has no `instruction`, does not count, and the Task's brief no longer asks for it. `reopen-task --finding` refuses an advisory without a `fixed` that counts (`advisory-fix-unrecorded`).
- `remaining` defers every open advisory the request does not name, with one reason. It keeps a fix the user ordered in this round, which stays open until a reviewer resolves it. The engine picks each target: the first pending Task of a later Wave whose `file_list` holds the advisory's file, else `after-run`. It is refused in any other round, where each advisory is decided by name.

A deferral routed to a Task binds it: `withdraw-task` refuses the Task until the deferral is decided again, and `complete-orchestration` writes the deferrals still standing past the run (`after-run`, and version 1 free-text ones) to `deferred_advisories-<issue>-<stamp>.md` beside the archived graph.

For a `deferred` or `dismissed` Task advisory the helper records an anchor, read with the observer Wave review issuance uses. When the Finding names a line of a reviewed file, the anchor is that line and up to two lines either side (`kind: "lines"`, a sha256 of those lines and their count), and it holds while that region appears anywhere in the file, so an edit elsewhere in the file keeps the decision. When the Finding names its file but no line in it, the anchor is the whole file; when it names no reviewed file, the Task's whole reviewed artifact set. A spec-check HIGH carries no anchor: it is never reissued to Task reviewers. The bytes are read before the TaskGraph lock; under the lock only the Task's review scope is checked again, not the bytes. An anchor over bytes edited in between is still safe: it matches no later reviewed bytes, so the advisory is issued again at the next review. Each record is appended to `advisory_dispositions` on the TaskGraph (`schemaVersion: 2`; version 1 records keep loading with their meaning), so it survives abandoning the run, reopening Tasks and later gates of the Wave. The latest record per advisory stands until a reopening for that advisory ends it, and repeating a standing one changes nothing. A later Review Run does not issue a deferred or dismissed advisory to its reviewers while its anchor holds; the advisory stays active on the Task and is issued again once its region changes, or once `reopen-task --finding` names it, which ends the decision (ADR-0176). A new advisory of the same Task with the same file and claim takes the decision of the one it repeats. Every reviewer of the Task reads its standing deferrals and dismissals, with their reasons, in the packet's `decided-advisories` section, bound to the records its Review Run was installed with. A `fixed` advisory carries no anchor and is always issued until its reviewer resolves it. Re-population drops the records with the Tasks they named.

A disposition never breaks a carried acceptance ([ADR-0091](../adr/ADR-0091-a-fresh-wave-gate-carries-unchanged-tasks-accepted-reviews.md)). A Task that carries its whole-roster acceptance into a restart or a fresh start is issued to no reviewer, so which advisories a review would be issued does not apply to it, and the disposition leaves its Findings unchanged. Its advisories reach the new run's advisory decision with the dispositions already recorded for them. A partly accepted Task in a restart is different: its reissued slots would be issued the new selection, so a disposition that changed it reissues the whole Task (ADR-0089).

## Re-scoping a pending Task

Use this when a pending Task's `file_list` cannot satisfy its policy, most often a Task that owes red-then-green with no test file in its list (its attempt can only fail I6 with `no-test-files`), or when a pending Task must give a file up or take one on. Do not use `populate-task-graph --force`, which resets every Task.

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration rescope-task \
  --task T8 --add-file tests/unit-test/t8.test.ts --reason "T8 owes I6 but listed no test file"
```

`--add-file`, `--add-sealed-file`, `--remove-file`, `--delete-file`, `--waive-file` and `--may-change-file` are repeatable; name at least one, and no path twice (a path may be both added and declared deleted). `--waive-file` waives a file for every type and function the Task reshapes (ADR-0168), with the `--reason` as the waiver's own. Use it when the start of a Task is refused over a file that depends on a reshaped type or function and the change cannot break that file; take every other named file with the flags the refusal gives. `--delete-file` declares a path of the resulting list a Declared Deletion (ADR-0134): the Task removes the file from the repository, so once it is gone no run owes a deleted test file. Use it when a Task's attempt deletes a test file its plan retires and settlement keeps owing that file a passing run. `--may-change-file` declares a path of the resulting list a May-Change File (ADR-0174): the Task may write it and owes no change to it. Use it when an attempt failed `declared-artifact-not-changed` over a file that was right already. When that is all it failed for, it did change another file it owed, and none of the unchanged files is a Declared Deletion, the settlement prints this command with the files filled in, then how to go on: `attest` where attempts share the main tree, another dispatch where each has its own worktree. Under the TaskGraph lock `rescope-task` requires:

- the precondition `reopen-task` uses (execute Phase, no live Wave Gate run, no executing Task or attempt), and no active subagent (checked before and under the lock);
- the Task to be `pending`, in the active Wave or a later one, not a Distill Task and not armed for attestation (an `implemented` Task is reopened first), and, for a Task reopened for tests only, before its first attempt captured the reopen baseline; the new list must keep a test file, and the scope is re-classified over it;
- every added path to be free: no protected verification path, no path another Task of the same Wave lists, and no frozen Acceptance Contract path unless the Task is that contract's writer;
- a path a completed Wave's Task lists to be named with `--add-sealed-file`, and every `--add-sealed-file` path to be one (ADR-0081); plain `--add-file` refuses a sealed path;
- the Task, after the edit, to list every member of a coupled file set it lists any member of, as far as any Task of the graph lists them: a package manifest and the lockfiles beside it change together (ADR-0082). To move a set onto one Task, first remove the member from the Task that holds it, then add the whole set to the Task that takes it;
- every removed path to be one the Task lists (or one an earlier re-scope of it already removed, so a repeat is a no-op), none the plan's export bindings name, and the list never to become empty;
- every `--delete-file` path to be in the resulting list (`path-not-deletable` otherwise), and none also removed; a removed path loses its declaration with it;
- every `--waive-file` path to be outside the resulting list, and the Task to reshape a type or function (`path-not-waivable` otherwise); a Task that no longer lists the defining file of one loses its declaration;
- every `--may-change-file` path to be in the resulting list and not declared deleted, and one file to be left that must change (`path-not-may-change` otherwise). A removed path loses its mark, and so does one declared deleted. To take back a mark alone, `--remove-file` the file and add it again;
- every `--add-file`, `--add-sealed-file`, `--delete-file`, `--waive-file` and `--may-change-file` path to be a repository path: a glob (`*`, `?`, a brace list, a bracket class) or a directory (a trailing `/`) is refused at argument parsing, naming the flag and the shape (ADR-0142). `--remove-file` takes any stored entry, so a glob an older TaskGraph holds is removed by naming it exactly, single-quoted: `--remove-file 'src/core/{garmin-*,instagram-*}.ts'`. The state guard reads a quoted argument of an engine helper as the literal it spells, so the call passes it like one naming plain paths;
- a Task that owes red-then-green to keep a test file under the frozen classification, counting only the files it keeps: a declared deletion is no test file it keeps;
- every test file the edit adds, or makes its Task show run for the first time, to be one the `affectedRunner` collects ([ADR-0175](../adr/ADR-0175-a-declared-test-file-must-be-one-the-runner-collects.md)). The command runs that runner in an isolated copy first, for up to two minutes. A refusal names the file and any Task of a later Wave that changes the runner's configuration; a `Test collection:` line is a notice, and the edit went through;
- every repository file that references a Declared Deletion to stay in the deleting Task's `file_list`, a pending Task it depends on, or the `deleted_files` of a Task of its Wave or an earlier one (ADR-0143). A dependency that already ran (implemented, completed or failed) holds nothing, since its files are final, but a pending Task beyond it still does (ADR-0145). A `--delete-file` whose importer or documenting file no such Task holds, or a `--remove-file` of such a file, is refused, naming the Task, the deleted file and each file left out. Delete the file that references it in the same request (list it and `--delete-file` it too), or add it to the Task, or to a pending Task it depends on, first. Only references the edit takes out of scope are refused, never ones the graph already had. An edit that only adds paths reads nothing; one that declares or removes reads every repository text file outside the lock (specs, plans, retrospectives and engine state never count), and a repository that cannot be read fails the command without changing state. An `Imports not resolved:` line is a notice, and the edit went through: a `tsconfig.json` or `jsconfig.json` could not be read, so check yourself that none of the imports it names is an alias of a deleted file. It names each import once, with the first file that has it, up to twenty, and those no package can be called (`~/x`, `#x`, `@/x`) first. When it ends in "and N more", search the repository for the deleted file's name too: the imports it only counts are the least likely aliases, not certain packages;
- a non-blank `--reason` of at most 500 characters.

The Task's Proof is re-derived for the new list, recorded skeleton outcomes of removed paths are dropped, and its attempt baseline is cleared for the next registration to capture. A Task that already carries a population baseline (`artifact_baseline`, from population or an earlier attempt) has it extended: the helper reads each added file as Git held it at the Task's `start_sha`, outside the lock, and the commit refuses bytes read at any other revision, so Proof judges an added file from the same boundary as the rest. A request that adds a file to a Task with a baseline but no `start_sha` is refused. One `task-rescoped` audit is appended to `wave_plan_edits` (Wave, Task, added and removed paths, the added paths that were sealed, the paths newly declared deleted, the files newly waived, the files newly marked as May-Change Files, the `start_sha` the added files were read at or `null`, and the reason). Repeating a request that is already applied changes nothing. Then dispatch the Task from `helper orchestration brief --task <id>`.

## Ordering Tasks within the active Wave

Use this when one pending Task of the active Wave must run after another, for example a benchmark after the code it measures. Do not order Tasks with operator notes; the engine does not read them.

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration add-dependency \
  --task T12 --on T25 [--on <task-id>]... --reason "T12 benchmarks the code T25 changes"
```

Under the TaskGraph lock `add-dependency` requires the precondition `reopen-task` uses, no active subagent, and:

- the Task to be `pending` in the active Wave and not a Distill Task. A Task armed for attestation leaves the mode ([ADR-0188](../adr/ADR-0188-a-task-leaves-attestation-with-the-policy-it-entered-with.md)), and the output names it;
- every `--on` Task to exist, to be in the active Wave or an earlier one, and not to be a Distill Task;
- no edge to close a cycle; the refusal names it (`T28 → T12 → T25 → T28`).

A dependency in the same Wave is satisfied once that Task has settled its implementation (ADR-0081); one in an earlier Wave once it is `completed`. Status, registration and the brief withhold the waiting Task under one rule, the `dependency` Dispatch Hold. When a dependency reaches terminal escalation, status escalates the Wave and names the Tasks blocked behind it; remediate the escalated Task and they run. One `dependency-added` audit is appended to `wave_plan_edits`, and the State File refuses a same-Wave edge no such audit records. Repeating an applied request changes nothing.

## Correcting a Task's Export Binding

Use this when the plan bound an export that the design cannot implement, so the Task's completion fails `proof:declared-artifact-contract-violated` on that export every attempt. The usual case is `still-unimplemented`: for example, a `static final` constant bound for state that is built per instance. Do not use `populate-task-graph --force`, which resets every Task ([ADR-0105](../adr/ADR-0105-an-export-binding-is-amended-in-place-by-an-audited-plan-edit.md)).

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration amend-export-binding \
  --task T12 --file src/main/java/com/acme/orchestrator/StatusComposer.java --export status --drop \
  --reason "status is per-replica: each context builds its own query, so no static constant can implement it"
```

`--drop` removes the export from the binding. `--rebind <newName>` renames it instead and keeps its frozen alias, so it still resolves against the same types file. The new name must be an identifier the binding grammar admits: no reserved word, no name the binding already binds and, on a TypeScript file, none of the binding's aliases (`name-collides-with-alias`). Give exactly one of the two.

Under the TaskGraph lock `amend-export-binding` requires the precondition `reopen-task` uses (execute Phase, no live Wave Gate run, no executing Task or attempt in the active Wave), no active subagent (checked before and under the lock), and:

- the Task exists and lists the file;
- the stamp binds the file, and the binding holds the export;
- the Task is `pending`, in the active Wave or a later one, holds no reservation or attempt of its own, and is not a Distill Task. An `implemented` Task is reopened first;
- the binding's contract is frozen. While it is still `awaiting-red`, its contract Task's stop writes stubs from the stamp: correct the plan and re-populate before the contract Wave freezes;
- no other Task that holds skeletons (any Task but a Distill Task) lists the file and has settled (`implemented` or `completed`) against the binding. A settled Distill Task that lists the file does not block the amendment (`shared-with-settled-task`);
- a non-blank `--reason` of at most 500 characters.

A refusal changes nothing. On success, one locked write replaces the binding's exports. Dropping the last export removes the binding. The binding's skeleton record and every Task's recorded skeleton outcome at the file go with it. The file the engine wrote stays as it is: it is now the Task's own code to replace, and status shows it as `exists, not skeletonized (projected)` until the next registration records it.

One `export-binding-amended` audit is appended to `wave_plan_edits`. It holds the Wave, Task, file, contract, the change, the exports before and after, and the reason.

From then on the change applies everywhere:
- A dropped export owes no conformance.
- The brief's plan-agreement check replays the audit onto the plan's bindings, so the brief still renders. A plan corrected by hand agrees too.
- The attempt-2 retry appendix lists a violation of the withdrawn export under its own heading as no longer owed, and no longer demands it. Status, the brief and the spawn gate render that appendix the same way.

Repeating an applied request changes nothing. Re-population drops the audit and stamps the plan's bindings again, so correct the plan too if it will be re-populated. That edit has a cost: accepted reviews are sealed to the bytes of the whole plan file, so after any edit to it the next Wave Gate start or restart of the Wave carries none of them, narrows no roster, and reviews every Task again in full. An edit after a start or restart, before the run's first batch is installed, blocks the run if it carries or narrows a review: restore the plan as it was, or abandon the run and start again ([ADR-0091](../adr/ADR-0091-a-fresh-wave-gate-carries-unchanged-tasks-accepted-reviews.md)). If the plan will not be re-populated, leave it as it is. Then dispatch the Task from `helper orchestration brief --task <id>`.

## Adding a Task to the active Wave

Use this when the active Wave needs a Task decompose did not plan. The common case is a judgement that fails on sealed code: a Task of the active Wave judges code a completed Wave wrote (a budget, benchmark or acceptance test), and its attempt failed because that code breaches the judgement. Neither `reopen-task` (active Wave only) nor `reopen-completed-wave` (drifted bytes only) applies, and the judge cannot change code outside its own file list. Add a Task that takes the sealed code, and make the judge wait for it ([ADR-0086](../adr/ADR-0086-a-task-joins-the-active-wave-through-a-plan-edit.md)):

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration add-task \
  --sealed-file dags/direct-sales/leads/lead-scoring/dag.ts --sealed-file lib/lead-snapshot/recompute.ts \
  --before T12 \
  --description "Bring per-request and recompute memory under the spec budgets" \
  --reason "T12's CI budget test: accountManager request 33.8 MB > 10 MB; recompute 158.3 MB > 150 MB"
```

Under the TaskGraph lock it requires the Wave-reopening precondition `reopen-task` uses (execute Phase, no completed history for the active Wave, no live Wave Gate or a tombstone naming no successor, no executing Task, attempt or subagent), and:

- at least one path, each named once: `--file` for a path no completed Wave wrote, `--sealed-file` for one a Task of a completed Wave lists. A sealed path named with `--file` is refused, and so is an open path named with `--sealed-file`. A glob or directory is no path and is refused (ADR-0142): name each file it covers;
- no path in another Task's file list in the active Wave, no frozen Acceptance Contract path and no protected verification infrastructure, as for `rescope-task`; every member of a coupled file set the Task touches (a package manifest and its lockfile, ADR-0082); and a test file when its policy owes red-then-green;
- every test file the Task must show run to be one the `affectedRunner` collects, asked as for `rescope-task` (`test-file-uncollected` otherwise);
- every `--depends-on` Task exists, sits in the active Wave or an earlier one, and is not a Distill Task: the new Task waits for each;
- every `--before` Task is a pending Task of the active Wave and not a Distill Task: each now waits for the new Task. It need not have failed first. One armed for attestation leaves the mode ([ADR-0188](../adr/ADR-0188-a-task-leaves-attestation-with-the-policy-it-entered-with.md)), and the output names it;
- no edge closes a cycle; the refusal names it;
- a non-blank `--description` (at most 512 characters) and `--reason` (at most 500), one line each, with no `LOOM_` token and no `Task ID:` binding, because the Task's brief carries them. A `{word}` such as a key pattern is fine: the brief is engine-rendered, so the spawn gates never read its protected text as a template variable. `--agent` defaults to `code-implementer-agent` (also `frontend-agent`, `security-agent`), and `--new-tests` to `required` (`existing-tests-sufficient` when existing tests, such as the judge's, are the whole proof).

**A Task that only adds or strengthens tests.** When every `--file` is a test file under the frozen Test-File Classification (for example `--file src/test/java/ATest.java --file src/test/java/BTest.java`), the added Task is a Test-File Task ([ADR-0144](../adr/ADR-0144-a-task-that-declares-only-test-files-owes-the-tests-only-proof.md)). It has no implementation file to write after a red, so it owes no red-then-green order and no `new-tests`, whatever `--new-tests` says. Its Proof owes the change of at least one of its test files and a regression pass (`task-completed`, `regression-test-pass`, `test-file-task-changed`), as a [tests-only reopening](#a-finding-that-needs-only-tests) does. The brief states this. A write to any file outside its file list fails the attempt. Do not attest such a Task after a failed attempt, and do not add a production file to manufacture the I6 order. If the tests cannot pass without a production change, add the production file with `rescope-task --add-file`: the Task then owes I6 like any other.

It appends a pending Task with the next free Task id, its `--depends-on` edges and no Requirement Completion Claim or Contribution, whose plan context names the reason, the sealed paths and the Tasks that wait for it. The `task-added` edit is the Task's trace: a Wave whose Tasks claim no Requirement and contribute to none passes spec-check's trace check when every Task other than its Distill Task is an added Task or an ADR Task. This is how a hardening Task for a Requirement an earlier Wave completed joins the final ADR Wave without inventing a Requirement (ADR-0132). Each `--before` Task gains a `depends_on` edge to it. It retires the Wave's review authority as a reopening does, resets the Wave's gate bits, and appends one `task-added` edit to `wave_plan_edits`, which is what makes its same-Wave edges legal. Completed Waves are untouched. Status then owes the new Task's dispatch and withholds each waiting Task under the `dependency` Dispatch Hold until the new Task is implemented and unreserved; a waiting Task's escalation is deferred until then. Once it settles, status offers the waiting Task's retry, which judges the changed code. An escalated waiting Task is remediated with `helper orchestration remediate` after that. Repeating the same command while the Task is still undispatched changes nothing.

To withdraw an added Task before it was ever dispatched (for example, to correct its text), run:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration withdraw-task \
  --task T24 --reason "re-adding with corrected text"
```

It requires the same active, open Wave, a Task an earlier `task-added` edit appended to it, and that Task still exactly as it joined: no reservation, attempt, settlement, observation or review has written any of its evidence fields (`isUntouchedJoinedTask`). It removes the Task and every `depends_on` edge to it, releasing the Tasks that waited, and appends a `task-withdrawn` edit with your reason. When a waiting Task deletes a file whose referencing file only the withdrawn Task held, the withdrawal is refused, naming them (ADR-0143): rescope the waiting Task to hold the file first. The withdrawn id is never minted again. A Task that was already dispatched is not withdrawn: let it settle, or reopen it.

`add-task` replaced the Forward Fix (add-forward-fix and withdraw-forward-fix, ADR-0077), which demanded a held Task whose attempt had already failed and at least one sealed path. A State File written before then still loads: each `forward_fix_history` audit keeps its held Tasks waiting for its fix Task, as a same-Wave dependency.

**Its verification policy.** Regression is required and new tests are as `--new-tests` says, under the red-window rule population applies ([Executable Models](../executable-models-enforcement.md), item 3; [ADR-0146](../adr/ADR-0146-a-task-added-inside-a-red-window-carries-the-red-window-waiver.md)). When the active Wave sits inside an Acceptance Contract's red window (decided over the roster with the new Task on it), the full suite still fails on the contract's pending acceptance testcases, so the Task carries the engine-only regression waiver `acceptance-red-window` as its populated siblings do: its Proof owes no full-suite pass, the Wave Gate's suite is its regression authority, and its brief says so. A replay of the same request still matches the Task it added.

## Bringing an added Task under the red-window rule

Use this when a Task an engine before [ADR-0146](../adr/ADR-0146-a-task-added-inside-a-red-window-carries-the-red-window-waiver.md) added to a Wave inside an Acceptance Contract's red window still carries `regression: required`, while its Wave siblings carry `{"kind":"waived","reason":"acceptance-red-window"}`. Its attempt fails `proof:regression-tests-failed` or `proof:untrusted-regression-tests-failed` on the contract's pending acceptance testcases, which later Waves turn green, and its retry would fail the same way. A dispatched Task cannot be withdrawn and added again. On a graph pinned to the older engine, adopt the running engine first ([The engine changed under a live orchestration](#the-engine-changed-under-a-live-orchestration)), then run:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration adopt-red-window-waivers
```

It takes no argument: the Tasks are decided from the TaskGraph. It applies to every Task a `task-added` edit appended that is `pending`, is not armed for attestation, still owes a required regression, and sits inside a red window. Each gets the waiver and the pending Proof that policy derives (`regression-test-pass` gone; a tests-only scope owes `test-files-pass` instead, ADR-0106). Every other field stays, including its attempt history, `failure_reason`, `retry_count` and the retry it is owed, so its next attempt is judged under the waiver. A Task never dispatched becomes exactly the record `add-task` now writes. A populated Task, an authored waiver, a settled Task and an attesting Task are never touched. When nothing is owed, it reports so and writes nothing. An owed adoption refuses outside execute, while a Wave Gate run other than an abandoned run's tombstone holds the Wave, while an implementation is reserved, and while a subagent is active, all without changing state. It writes no audit record: the waiver's engine-only reason is the trace. Then re-render the Task's brief with `helper orchestration brief --task <id>` before dispatching it.

## Completed Wave has post-review workspace-integrity loss

A completed Wave may be reopened only through Loom's independent immutable Review Packet authority. This is the recovery for a missed remediation invalidation; do not edit the graph or decrement a Review Generation.

<!-- wire-example: completed-wave-reopening -->
```bash
cat > /tmp/reopen-wave-3.json <<'JSON'
{"runId":"<completed-run-id>","wave":3,"authorityDigest":"<completed-authority-digest>","taskIds":["T19","T22"]}
JSON
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper reopen-completed-wave \
  --runs-root ".claude/reviews/wave-gate-runs" < /tmp/reopen-wave-3.json
```

For modern packets, `workspaceHeadSha` lets the helper derive exactly the completed Tasks whose declared bytes drifted. For historical packets without it, `headSha` is only a batch epoch and is never compared with current bytes: the helper records `legacy-workspace-authority-unverifiable` and requires every completed Task in that Wave. The payload Task list must equal that mode's engine-derived list in protected order. The helper requires execute phase, `current_wave === wave + 1`, no active Wave Gate, and no later-Wave Task progress evidence. It re-proves authority under the StateManager lock, removes only that completed Wave's terminal entry, restores `current_wave`, increments and invalidates reopened Tasks' review generation, and preserves all historical proof, test, artifact, and Finding bytes. Each reopened Task is instead returned to protected `pending` revalidation state; the Wave Gate resets `impl_complete: false`, `tests_passed: null`, and `reviews_complete: false`. Re-spawn **every reopened Task** before starting a new Wave Gate. The implementation Agent may make no production change when current code is correct, but it must run tests and stop with fresh task-linked test evidence; only that stop clears revalidation. An exact replay after success is idempotent; a changed payload is refused. Start a normal fresh Wave Gate only after every reopened Task revalidates. The reopening records the completed run in `retired_wave_review_runs`, and that start carries the accepted review of every Task the reopening left alone while its Subject Digest and the plan are unchanged; a reopened Task is issued only the reviewers its change needs, and in full if the plan changed ([ADR-0091](../adr/ADR-0091-a-fresh-wave-gate-carries-unchanged-tasks-accepted-reviews.md)); pass `--fresh-review` to `start` to review every Task in full.

## Active graph uses the legacy Requirement trace contract

Legacy graphs without `spec_trace_version` remain readable and auditable. To upgrade exactly one active legacy graph, prepare JSON covering the exact existing Task roster in protected order; provide both arrays for every Task:

<!-- wire-example: spec-trace-ownership -->
```json
{
  "spec_trace_version": 2,
  "tasks": [
    {"id":"T1","spec_anchors":[],"spec_contributions":["FR-001"]},
    {"id":"T2","spec_anchors":["FR-001"],"spec_contributions":[]}
  ]
}
```

Then run the sanctioned atomic helper (use `.pi/state/...` through Loom's normal `LOOM_STATE_PATH` under Pi):

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper upgrade-spec-trace \
  < /path/to/exact-trace-ownership.json
```

The helper uses StateManager's lock, validates the resulting v2 graph through the same pure trace parser used by normal loading and `validate-task-graph`, and changes only `spec_trace_version`, `spec_anchors`, and `spec_contributions`. It rejects duplicate, missing, reordered, or foreign roster entries; stale conflicting replays; active subagents; and invalid ownership. An exact replay is idempotent.

By default the helper refuses while protected `active_wave_gate` authority exists. Normally, resume and finish that registered Wave Gate until the engine archives it and clears active authority. If the run is blocked specifically because its legacy Requirement scope is wrong, finishing it is impossible. Use this explicit retirement sequence instead, substituting the exact `runsRoot` and `runId` stored in `active_wave_gate`:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration abandon \
  --runs-root "<exact-protected-runsRoot>" \
  --run "<exact-protected-active-runId>" \
  --reason "legacy Requirement scope prevents this Wave Gate from completing"

bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper upgrade-spec-trace \
  --retire-abandoned-run \
  < /path/to/exact-trace-ownership.json
```

Usually omit `--superseded-by` and start the replacement only after migration. If an already-created successor Run Directory was deliberately named during abandonment, the upgrade re-proves that exact direct child and preserves the pointer as audit data; it does not install the successor as protected authority. The upgrade opens the exact protected Run Directory, proves its engine-owned Wave Gate program (Wave, Task roster, and authority digest), reads the immutable abandonment marker, then repeats those proofs under StateManager's lock. Missing/unreadable/foreign markers, authority drift, missing or foreign supersession targets, and non-abandoned runs cause no TaskGraph mutation.

On success, one immutable `SpecTraceWaveGateRetirement` audit preserves the old run id, Wave, authority digest, revision, runs root, and exact abandonment reason/supersession. The same locked commit installs trace v2 and retires the run's review authority as a successor install would, except that another Wave's `spec_check` and its block are left alone: it clears `active_wave_gate`, `wave_review_epoch`, `active_wave_completion_suite`, the retired Wave's `spec_check`, the Wave's in-flight `review_run`s, and review acceptance granted by the abandoned run (those reviews reopen), and re-derives the retired Wave's block. Tasks, proofs, Findings, Review Generations, Refutations, Resolutions, issued packets, completed/orphan retirement history, and implementation evidence remain intact, so the next `start wave-gate` installs cleanly. An exact replay does not append another audit; a different mapping remains refused.

## Amending the specification's text

When the specification itself must change mid-run (a Requirement rewritten, added or withdrawn), write the new text to a file outside the spec and run:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper amend-spec --from /path/to/proposed-spec.md --reason "<why the spec changes>"
```

Under the TaskGraph lock it requires a trace v2 graph, the Wave-reopening precondition (execute Phase, no live Wave Gate, no executing Task, attempt or subagent), both the current and the proposed text to parse into a Spec Index, and no Task that has not completed still claiming or contributing to an id the change withdraws. Move such a claim first with `amend-spec-trace`. It records a `spec-amended` audit in `spec_amendments` with the reason, both Spec Index observations, the rewritten, added and withdrawn ids, and the completed claims it changed. It refuses, too, when the spec changed outside `amend-spec` since the last amendment. It re-anchors the rewritten claims of every Task that has not completed to the new text, retires the current Wave's review authority and spec-check, and then writes the new bytes to `spec_file`. A rewritten claim of a completed Task is judged again by the next Wave Gate's spec-check, as a row of that Wave, and its completion re-anchors it. A withdrawn completed claim stays completed-claim drift until `amend-spec-trace` drops it. Assign an added Requirement with `amend-spec-trace`. If the command stopped after recording the audit but before writing the bytes, running it again writes only the bytes ([ADR-0087](../adr/ADR-0087-the-spec-is-amended-by-an-audited-operation.md)).

## Amending a v2 Requirement trace

A populated v2 graph whose Completion Claims or Contributions are wrong (a Requirement claimed by the wrong Task, a missing Contribution) is corrected in place, not by `populate-task-graph --force`. Re-population resets every Task to `pending` and discards all settled implementation, review and refutation results; an amendment keeps them. Prepare the same exact-roster JSON as the legacy upgrade, every Task once in protected order (each Distill Task too, with two empty arrays), then:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper amend-spec-trace \
  < /path/to/exact-trace-ownership.json
```

Arrays compare as sets, so a reordering is not an amendment and an exact replay writes nothing. The helper refuses, without writing, when:

- the input is not the exact Task roster in order, or a Task's array repeats an id;
- the graph is legacy (use `upgrade-spec-trace`) or not in the execute Phase;
- any Task is executing or a subagent is active;
- a Wave Gate is live: its review packets froze the old trace, so first run `helper orchestration abandon` on it. A `terminal-abandoned` tombstone is accepted and retired; a legacy terminal (`done` or `terminal-blocked`) registration is refused too and must first be migrated to terminal history;
- any Task in a completed Wave (`wave_gate_history`) would change. Completed Waves are verified scope, so moving a Completion Claim into or out of one is refused too; the one exception is removing an id the Spec Index does not define as a completable FR or AS entry (for example a Success Criterion id left by a graph populated before trace admission), which was never verified scope. That removal needs a readable Spec Index, and the completed Task may add nothing and lose no FR or AS id in the same amendment;
- an added id is not a completable FR/AS entry in the Spec Index observed now, or that Spec Index is unavailable (fail closed; removals still apply), or `spec_file` moved during the call;
- the result breaks v2 ownership (`parseSpecTraceContract`).

On success, one locked write:

- replaces only the changed Tasks' `spec_anchors`/`spec_contributions`;
- keeps the recorded Requirement Content Hash of every retained Completion Claim (drift evidence survives), mints one from the observed Spec Index for every added claim, and drops removed claims' hashes;
- retires the current Wave's trace-derived review authority. Over an abandoned tombstone this is what a successor gate install does: it clears `review_run`, the current Wave's `spec_check`, `wave_review_epoch`, `active_wave_completion_suite`, the tombstone, and review acceptance granted by that run, and re-derives Wave blocks. Another Wave's `spec_check` and its block are left alone. With no gate registered, the same reset runs only if some of that review state is left for the current Wave; otherwise nothing else changes, so an older Wave's `spec_check` survives;
- appends a `spec_trace_amendments` audit naming the Wave, the retired run (or `null`), each change before and after, and the Spec Index observation.

Task status, proof, attempt history, test evidence, Findings, Refutations, Resolutions and completed history are untouched, so nothing is re-implemented. Start the Wave Gate next: it issues fresh packets over the amended trace, and spec-check and reviewers judge the new scope. The State File boundary refuses a graph whose trace contradicts a Task's latest amendment, or whose amendment history for a Task does not chain, and re-population drops the audit together with the Tasks it described.
