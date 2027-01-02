# Operating Loom

This guide covers status, the Run Directory protocol, protected state, the rules gate, and what to do when an orchestration stops. For lifecycle semantics, read [Workflows](workflows.md); for module boundaries, read [Architecture](architecture.md). Its sibling files:

| For | Read |
|---|---|
| Read-only helpers that print what the engine knows | [Helpers](reference/helpers.md#read-only-helpers) |
| The commands that change protected state to recover a run | [Recovery operations](reference/recovery.md) |
| The verification manifest, stop checks, owner verification, the distill pass, Acceptance Contracts and skeletons | [Verification](verification.md#verification) |
| The reviewer protocol, standalone lineage, the plan design review and remediation | [Standalone review](standalone-review.md#standalone-review-and-the-reviewer-protocol) |
| Validating and changing Loom itself | [Development](development.md#developing-loom) |

## Prerequisites

- Linux or macOS 13+. The runtime needs no-follow filesystem authority: `/proc/self/fd` descriptor-relative access on Linux, `O_NOFOLLOW_ANY` on macOS. An older Darwin kernel is refused at startup. Everything in these guides works on both, including the strict report reset before a critical-repair check ([how the two platforms do it](verification.md#enrolling-a-critical-repair-check)).
- Bun (engine runtime and tests)
- Git. `/loom` pushes nothing and opens no pull request; `/review-and-fix` commits its fixes and pushes them, unless you pass `--no-push`
- Claude Code or Pi
- GitHub CLI (`gh`) for the tracking issue `/loom` creates and the issues `/retro` searches, opens and extends

Run commands from the repository being orchestrated unless a command explicitly changes into Loom’s `engine/` directory.

**The CLI path.** Every command in these guides is written `bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper …`. `LOOM_DIR` is the root of the Loom package the harness loaded. The Loom commands set it with `LOOM_DIR="${CLAUDE_PLUGIN_ROOT}"`: Claude Code substitutes `${CLAUDE_PLUGIN_ROOT}` in command source, and under Pi the rendered resources replace that token and export `LOOM_PLUGIN_ROOT` for diagnostics. In your own shell, set `LOOM_DIR` to that package root, or to the checkout when you work in Loom's own repository, as an absolute path.

**Keep the `--cwd=/`.** bun runs what a bunfig.toml in its directory preloads and loads the `.env` there, before Loom's first line. The option starts it outside the repository, and the command then goes to the directory you typed it in, by the shell's `PWD` ([ADR-0230](adr/ADR-0230-a-typed-loom-command-starts-no-runtime-in-the-repository.md)). A program that starts one without a shell, or that changes directory itself (`env -C`, `find -execdir`), names that directory in `LOOM_SESSION_DIRECTORY`.

## Canonical status

Prefer the engine-derived status over hand-written `jq` readiness checks:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration status \
  --runs-root ".claude/reviews/wave-gate-runs"
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration status --json \
  --runs-root ".claude/reviews/wave-gate-runs"
```

Both renderers project one `LoomStatus` value. Status reports:

- active Phase and Wave;
- exhaustive Task counts;
- failed proof obligations;
- test readiness;
- Wave completion-suite outcome and independent `projectVerificationCoverage`;
- owner verification per owned Invariant, when the latest completion result ran it (coverage, mutant counts or the exemption, the time bound; see [Owner verification](verification.md#owner-verification-blocks-a-wave-gate));
- Review Run roster gaps and evidence failures;
- active/advisory/resolved/refuted Finding counts;
- whether a Refutation Panel is needed;
- Wave Gate completion eligibility;
- [Open Stop Checks](verification.md#open-stop-checks): what the current Wave's stops let through without an answer (never blocking);
- exactly one next action and all reasons.

Unreadable or malformed authority is represented as `unavailable` and leads to `blocked`; status never fabricates empty/ready values. Status probes the conventional Wave Gate runs root by default; pass `--runs-root` when the active run was started under a different root. A missing active directory is reported as orphaned, never as a healthy suspended run.

Status re-proves accepted Review Packet authority the way the Wave Gate does: it reads each reviewed Task's declared bytes in the TaskGraph's own project and compares them with the reviewed snapshot. While a gate waits on an advisory decision, unchanged bytes therefore read as intact, and only real drift or a Git observation failure fails the `Review Packet workspace integrity` prerequisite.

Status reports project-verification coverage from the moment the TaskGraph is populated. Modern completion-suite readiness (`required`, `accepted`, `rejected`, or `stale`) includes `projectVerificationCoverage`. `configured` carries non-empty sorted `checkIds`, not a pass. `not-configured` distinguishes `engine-default` (source absent at population), `empty-operator-manifest` (explicit zero project checks), and `historical-unknown` (archived reserved-only receipt without source provenance). Reserved-only suites remain eligible to advance when the existing gates pass; report “Reserved checks accepted; Project verification NOT CONFIGURED,” not “project verification passed.” Completed schema-v2 coverage comes from the archived receipt roster, never today's manifest. Before population freezes the manifest the readiness fact itself is `unavailable`, with no invented coverage. These are read-model facts, not new persisted authority or waivers.

Raw state inspection remains useful for diagnosis, but it is not gate logic:

```bash
jq '.' .claude/state/active_task_graph.json
jq '.tasks[] | {id, wave, status, proof, review_status}' \
  .claude/state/active_task_graph.json
```

Use `.pi/state/active_task_graph.json` under Pi.

## Run Directory operations

Registered programs require a fresh directory that is a direct child of the supplied runs root. A nested path or unrelated basename is rejected.

Typical roots:

| Program | Conventional root |
|---|---|
| Wave Gate | `.claude/reviews/wave-gate-runs/` |
| Standalone review/remediation | `.claude/reviews/review-and-fix-runs/` |
| Architecture panel evidence | `.claude/specs/<slug>/panel-runs/` |

Create the exact root and a fresh `run.*` child. Never reuse a completed or blocked run.

`helper orchestration start` resolves `--runs-root` and fails if it does not exist. It never creates the root, so a mistyped root cannot grow a second tree of runs. It then creates the run's own directory under that root, and tolerates one that is already there, which is why `mktemp -d` under the root also works.

### Registered program protocol

```bash
# Start with program-specific JSON on stdin
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration start <program> \
  --runs-root <root> --run <fresh-direct-child>

# After a returned spawn batch finishes
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration resume \
  --runs-root <root> --run <same-child>

# Supply a requested user decision
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration decide \
  --runs-root <root> --run <same-child> --request <decision-id>
```

On a Wave Gate each of the three may run the completion suite and take up to an hour or more. [Following a running suite](verification.md#following-a-running-suite) says how to run them and read their progress. A run takes one call at a time, of any program: a second is refused while the first still runs, and changes nothing.

`resume` is idempotent. Execute only the returned `spawn-batch`, `await-user`, `blocked`, or `done` action. Do not build request lists, Context Packets, verdict manifests, transcript files, model choices, or result artifacts by hand.

The façade also exposes `submit` and `correlate` for transport integration and compatibility. Normal Pi and Claude Code operation records native correlations and captures final bytes automatically, through the same mechanism on both harnesses: every `spawn-batch` (and every `done` with a `result.json`) the façade returns is first published as a **session run binding** — a registry file `<session-id>.orchestration-runs.json` under `LOOM_SUBAGENT_DIR` (default `/tmp/claude-subagents`) naming the run and the request ids it issued, stamped with the harness that owns the session. On Pi the session is `PI_SESSION_ID` (with `PI_CODING_AGENT=true`); on Claude Code it is `CLAUDE_CODE_SESSION_ID` (with `CLAUDECODE=1`), which Claude Code exposes to the main agent's Bash commands. A missing session id under either harness withholds the spawn batch with an error rather than issuing requests nobody could capture. The SessionStart sweep keeps the registry while a run it names is still open, however long the session idles, up to seven days past the one-hour TTL (ADR-0101); after that, `orchestration resume` republishes the binding.

The harness side reads the binding back by its own session id, and a registry stamped with the other harness is refused. Both harnesses read a task's `LOOM_REQUEST_ID` and `LOOM_CONTEXT_DIGEST` markers with one parser and resolve the run with one rule: the one binding whose run issued that request under that Context Packet digest ([engine internals §4.4](engine-internals.md#44-capture--how-a-result-comes-home-provably), ADR-0099). Pi's extension resolves the run from the markers in its spawn batch. On Claude Code, hook payloads carry the parent session's `session_id` for subagents too: PostToolUse on `Agent` records the native `agent_id` against the one run that issued the prompt's request and digest, and SubagentStop captures into the bound run whose correlator records that `agent_id`. Because a foreground Agent call finishes before it returns, its SubagentStop can precede that PostToolUse; the stop then records the same correlator from the agent's own spawn prompt (the transcript's opening message) before capturing. Claude Code subagents that finish with `SubagentHandback` are captured from that call's `message`. An agent no binding claims is left alone; malformed markers (one without the other, two different values, a non-canonical value), a request and digest no binding (or several) issued, an unreadable registry, or a correlator in several runs is a hook error, never silent passthrough. `LOOM_ORCHESTRATION_RUNS_ROOT` and `LOOM_ORCHESTRATION_RUN_DIR`, when set, take precedence and pin the hooks to that one run (both or neither). Deterministic operations are executed internally.

To see what state one run is in, and whether it is recoverable or stale, use [`helper orchestration inspect`](reference/helpers.md#inspecting-one-run). It is a pure read. To compare the reviews of the models you had them done by, use [`helper review-backends`](reference/helpers.md#which-model-reviews-best).

### Retiring a superseded run

Run directories are never deleted — they hold the evidence. When a newer run replaces one, record it so the directory listing stays honest:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration abandon \
  --runs-root <root> --run <retired-run> \
  --superseded-by <replacement-run> \
  --reason "<why this run was retired>"
```

The marker removes nothing. It is written once and is immutable: an identical repeat succeeds, a different one is refused, a run may not supersede itself, and the replacement must already exist as a direct child of the same runs root. Afterwards `inspect` still reads the run’s evidence, but every operation that would advance it — `resume`, `submit`, `correlate`, `decide`, `restart` — refuses, and no recovery can adopt it as a pristine replacement. `--superseded-by` is optional; omit it when a run is retired without a successor.

When the abandoned Run owns the matching protected Wave Gate, the same command also stamps that registration `terminal-abandoned` under the TaskGraph lock and clears its `active_wave_completion_suite`. This protected-state mutation authorizes a later successor start without deleting the tombstone audit. The immutable Run marker is published first; if the subsequent protected-state stamp fails, the command reports the marker-only partial outcome. Repeat the **identical** `abandon` command: marker publication reconciles idempotently and the helper retries the state stamp. Do not choose a new reason or successor, delete the marker, or edit protected state by hand.

`orchestration status` reports both leftover shapes (issue #50):

- **A marker without a stamp.** The run was abandoned before the stamp existed, or its stamp failed. Status reads the marker, refuses to call the run resumable, and prints the exact `abandon` to repeat, with the recorded reason and successor.
- **A tombstone that names a successor.** Status keeps the Wave in the implementation window and, once the Wave can start, returns the `start-successor-wave-gate` recovery carrying that successor's run id. Registration admits only that run, so start `/wave-gate` with exactly that id.

### Batch width

Claude Code runs at most twenty subagents at once, and Pi’s native subagent transport accepts at most eight requests per call. Every engine-issued batch is printed with `spawnWidth` and `spawnChunks` sized to the harness that ran the command (ADR-0156). Send each chunk in one message, in order, without changing any request, and resume only after the last. Implementation dispatch is capped by status itself: it offers no more Tasks than the width less those still active.

## Protected state rules

Do not write `active_task_graph.json`, machine bindings, or evidence ledgers directly.

Protection is layered:

1. TaskGraph mode is `0444` at rest.
2. `guard-state-file` denies Bash segments that may write guarded paths. The decision is pure (`core/guard-state-file.ts`); the hook (and Pi's `tool_call` twin) arms it only while a task graph exists and resolves the guarded directories — every task-graph state directory, the verification-manifest directory, `LOOM_SUBAGENT_DIR` and `LOOM_MACHINES_DIR` — at decision time, so a re-pointed directory is guarded without a restart.
3. `guard-subagent-authority` (ADR-0067 D6, amended; Claude Code `Bash` hook, Pi `bash` `tool_call` twin) fences every subagent off from the writing `helper security-audit|orchestration` operations (every operation whose table entry declares the `subagent: "parent-only"` trait), `helper revise-contract` (ADR-0215), Loom hook entrypoints, nested harnesses and a registered audit run's authority files. It also keeps an implementation attempt from changing its project's Git state (`git add`, `commit`, `stash`, `switch` and the like, ADR-0221); an operator's own commands are not covered, and that rule is stated in [ADR-0221](adr/ADR-0221-an-implementation-attempt-writes-no-git-state.md). The invariant this list relies on: the guard is a shell-string fence with documented gaps, not the proof — a ballot counts only when it matches the capture attestation the capturing harness persisted, and on Pi the parent's `helper security-audit verify --from <run>` is checked against those persisted attestations by the same proof `verify --from` runs, so a Pi restart does not strand a captured run. The full contract of the authority rule — the caller signal on each harness, what is refused and normalised, the run registry and the Pi import gate — is stated once, in [the subagent authority guard](security-audit.md#the-subagent-authority-guard).
4. Under Pi, a content-addressed Runtime Revision handshake rejects stale-extension/fresh-CLI mutations before dynamic import; `StateManager` repeats the check before chmod or lock creation.
5. `StateManager` serializes writes with a lock and atomic rename.
6. Only hooks and narrowly allowlisted helpers receive write authority.
7. Run-scoped programs publish immutable evidence outside the protected graph and commit protected state only through typed effects.
8. The shipped machine definitions are admitted only when their bytes match the digests the engine pins ([ADR-0076](adr/ADR-0076-shipped-machines-are-pinned-by-digest.md)). The fences above cannot see a write a Git hook or a package script makes; a definition rewritten, added or deleted that way loads as invalid, and its agent's gate blocks. A `LOOM_MACHINES_DIR` that names another directory is the operator's own and is not pinned ([Pinned definitions](../machines/README.md#pinned-definitions)).

If a helper says a direct write is blocked, use the named canonical operation; do not use `chmod`, output redirection, an interpreter, or path obfuscation to bypass it.

## Rules gate (Claude Code and Pi)

One decision, two thin adapters. `engine/src/core/rules-gate.ts` (pure) holds the policy, full-read coverage, adherence check and block text; `engine/src/core/bash-code-mutation.ts` classifies Bash mutations. Each harness only maps its own evidence into the core's `TranscriptEvent`s:

| Harness | Adapter | Entry |
|---|---|---|
| Claude Code | `engine/src/handlers/pre-tool-use/claude-transcript-events.ts` (transcript JSONL → events) | `rules-gate` PreToolUse hook, `hooks/scripts/rules-gate.sh`, matcher `Edit\|Write\|MultiEdit\|Bash` |
| Pi | `pi/rules-gate.ts` (`buildContextEntries()` → events) | standalone Pi extension; an operator installs a one-line shim in their Pi extensions directory that loads it through the runtime loader |

`engine/tests/pi/rules-gate-parity.test.ts` runs one scenario matrix through both adapters and requires the same decision — change policy in the core only, and a drifting adapter fails there.

The gate blocks a code mutation until the Loom rules and skills are in the main agent's **current context**:

1. `rules/architecture.md` and the language rule for the target extension (`typescript-patterns.md`, `java-patterns.md`, `rust-patterns.md`) were fully read. A read in the same assistant message as the edit does not count. A read counts only for the lines it **returned**, not the lines it asked for: Pi cuts a read at 2000 lines or 50 KB and Claude Code cuts one at its own token limit, and both record how many lines they returned. Partial reads add up, so a long file is read in `offset` slices, and the block lists the lines still unread (`still unread: lines 301-310`). A single line over 50 KB, which Pi can never show, counts as read once a read has started on it.
2. The `deepen` and `distill` skills were loaded: with the `Skill` tool (Claude Code), by the user's skill command (`/loom:deepen` on Claude Code, `/skill:deepen` on Pi), or by a full read of the skill's own `skills/<name>/SKILL.md`. The SKILL.md read is the path a Pi agent takes — Pi has no Skill tool. The block text names the mechanisms of the harness that raised it.
3. An existing target file was fully read (counted the same way), or written or edited earlier in the session. The gate let that edit through only once the file was known, so lines the edit added need no new read.
4. An assistant text line `LOOM: applying <rule|skill> — <how>` names a required rule or skill. A completed shell command carrying the marker (`: 'LOOM: applying …'`) also counts — commands are stored verbatim, while a harness may persist a rewritten copy of assistant prose that drops the line.

Evidence is read from the session transcript (`transcript_path`) and resets at the last compaction boundary, so after `/compact` the rules must be read and stated again. Non-code targets (`.md`, `.json`, …) are not gated. Bash is gated only through a path heuristic (redirects, `tee`, `cp`, `mv`, `sed -i`, `patch`, `rsync`, `install` onto a code file); an interpreter opening a file for write is not recognized.

Subagents are exempt — the orchestrator owns their compliance (Claude Code: `agent_id` present in the hook input; Pi: only a provable child agent — the explicit `LOOM_PI_SUBAGENT=1` marker, or a headless launch (`json`/`rpc`/`print` mode) whose inherited `LOOM_PI_PARENT_PID` names another process — or `LOOM_GATE_MODES` to choose modes explicitly. A headless parent started without the marker, an interactive `pi` that merely inherited a parent marker, and any malformed marker are gated; an interactive process the subagent authority guard treats as a subagent gets a stderr notice saying so). The Claude Code hook fails **closed**: an unreadable transcript or a missing runtime blocks the call.

| Env | Effect |
|---|---|
| `LOOM_GATE=off` | Disable the gate |
| `LOOM_GATE_MODES=tui,rpc` | Pi only: gate just these modes (overrides the subagent exemption) |
| `LOOM_RULES_DIR=/path` | Rules directory (default: `rules/` of the owning Loom package) |
| `LOOM_SKILLS_DIR=/path` | Skills directory whose `<name>/SKILL.md` satisfies a skill requirement (default: `skills/` of the owning Loom package) |

The gate proves context and articulation, never genuine adherence; the substance of the `LOOM:` line is judged in review.

## Common operating states

Find what you see in the first column. An entry that has mechanics of its own is linked; the short ones follow the table.

| You see | It means | Do |
|---|---|---|
| A Task stays `pending` | its Agent is still running, it crashed, or its proof failed | [Task remains `pending`](#task-remains-pending) |
| `proof:red-then-green-unproven:<gap>` in a settlement line | the attempt did not show a red run, then a write, then a green run | [Task fails I6](#task-fails-i6-red-then-green) |
| `implementation-escalation-required` in status | both semantic attempts failed, or an attestation drifted | [Implementation escalation](reference/recovery.md#implementation-escalation-semantic-attempt-2-exhausted) |
| A stop blocked under `## Acceptance stop check`, `## Affected-test stop check`, `## Task mutation check`, `## Task owner check` or `## Lint of the changed files` | a stop check found failing tests, surviving mutants, an owned invariant's matrix test missing a sibling or a mutant, or a changed file that fails lint, and the same agent keeps working | [Stop checks](verification.md#stop-checks) |
| The Wave Gate reports critical Findings, or waits on advisories | reviewers found work to do | [Critical Findings](#wave-gate-reports-critical-findings), [advisory disposition](#wave-gate-awaits-advisory-disposition) |
| The Wave Gate rejects with owner-verification findings | an owned invariant's matrix test misses a sibling or leaves a mutant alive | [The remedy table](verification.md#owner-verification-blocks-a-wave-gate) |
| The Wave Gate is blocked with `stopped at its time limit of … ms` | a completion check ran out of time, so it decided nothing | [Stopping a command](verification.md#stopping-a-command): free the machine, then resume the same run. When the limit is too short, [raise it](reference/recovery.md#raising-the-time-limit-of-a-wave-check) first |
| `loom:full-tier-lint` refuses an import the branch's own rules allow | the loaded runtime's lint rules are older than the branch's | [Full-tier lint](#wave-gate-full-tier-lint-refuses-imports-the-branch-allows) |
| `frozen acceptance drifted: CT-n '<path>' changed` | a frozen Acceptance Contract path changed, or a `helper revise-contract --apply` died before it recorded its patch | restore the frozen bytes, or run that same command again: [Contract Revision](verification.md#a-frozen-acceptance-test-or-contract-types-file-is-wrong) |
| `skeleton-bindings-unresolved` in status | the plan's export bindings and the frozen types disagree | [Skeletons](verification.md#skeletons-and-contract-stubs) |
| The completion suite's formatter check rejects untouched engine skeletons after an engine update | they hold an earlier engine's canonical bytes | [Rewriting skeletons after an engine update](reference/recovery.md#rewriting-skeletons-after-an-engine-update) |
| A decompose spawn refused with `plan-design-review (…)` | the plan has no accepted design review, or changed after it | [Plan design review](standalone-review.md#decompose-is-blocked-on-the-plan-design-review) |
| A reviewer result refused for unread units | the reviewer did not page through the whole frozen diff | [Read coverage](standalone-review.md#read-coverage) |
| Remediation returns `blocked`, or `required report reset failed before launch` | the candidate drifted, a check failed, or its old report could not be removed | [Remediation and Git safety](standalone-review.md#remediation-and-git-safety), [enrolling a check](verification.md#enrolling-a-critical-repair-check) |
| Status reports the active Wave Gate run as orphaned | its Run Directory is missing | [Active Wave Gate Run Directory is missing](#active-wave-gate-run-directory-is-missing) |
| A completed Wave's reviewed bytes drifted | a remediation invalidation was missed | [Reopen the completed Wave](reference/recovery.md#completed-wave-has-post-review-workspace-integrity-loss) |
| Pi refuses a mutation for runtime version skew | the loaded extension and the checkout differ | [Reload](#pi-reports-runtime-version-skew) |
| `populate-task-graph` refuses the spec or a Requirement id | the authored trace cannot be proved against the Spec Index | [Population refuses](#population-refuses-the-spec-or-a-requirement-id) |
| Status is blocked: `the execute Phase holds no Tasks` | an older engine left the graph at `execute` without installing the approved Tasks | [The execute Phase holds no Tasks](#the-execute-phase-holds-no-tasks) |
| A call is refused with `reached no verdict` or `cannot run` | the guard died or could not start, so nothing judged the call | make the call again; when every call is refused, [repair Loom from outside the session](reference/recovery.md#a-guard-reaches-no-verdict) |
| The load boundary directs a repair | the State File is malformed | [State is malformed](#state-is-malformed) |

### Task remains `pending`

- If its Agent is still in `executing_tasks`, wait or diagnose a hang.
- If the Agent crashed, SubagentStop/cleanup clears execution attribution; respawn the exact Task.
- If proof is unsatisfied, inspect `proof.obligations` rather than trusting completion prose. How an attempt is checked, settled and retried is in [Implementation attempts and settlement](verification.md#implementation-attempts-and-settlement).
- The settlement line (`Task T1 settlement: …` on Claude Code, `loom(pi): T1 settlement: …` on Pi) and the Task's `failure_reason` both say why a failed attempt was not implemented. A `task-byte-scope-violation` names the paths written outside the Task's declared files: the first 10, then `and N more`. Remove stray files that are not the Task's work, such as a killed test run's leftovers, before the retry, or that retry fails the same way.
- An `infrastructure-blocked` settlement names each failure's own reason in parentheses (a longer reason is cut to its first 1,000 characters followed by `…`), for example `implementation-observation-unavailable (transcript-malformed: Claude JSONL transcript record 16 is malformed or truncated: …)`, where `transcript-malformed` is the environment fault. A reason that repeats an earlier one is named once. The settlement then says which block it is (`environment block 1 of 3 on semantic attempt 1`), how many more escalate the Task, and the fix for each fault. A block never uses up the retry, but the third consecutive block on one semantic attempt escalates the Task at the Environment Block Cap (ADR-0130): the settlement and `orchestration status` then name each fault's fix and the exact `helper orchestration remediate --task <id> --receipt <id> --reason '…'` command. Fix the named cause, then run it; the next dispatch is a fresh attempt 1.
- A `retry-required: agent-fault (<kind>: <detail>)` settlement is the agent's own defect, not the environment's: a write path that leaves the repository through a `..` or a symlink, or that no resolution can reach (`unsafe-write-path`), or, on Pi, a malformed tool call (`malformed-tool-call`). A write to an absolute path outside the repository, such as an agent scratchpad, is set aside on both harnesses: it cannot change repository bytes, so it is neither evidence nor a fault. A write path whose directories the engine could not inspect is the environment's (`write-path-unprobeable`). It uses up the semantic attempt like any failed Proof; the retry's appendix names the defect, and a second agent fault escalates. The classification of every fault kind is the table in ADR-0130.
- Claude Code writes harness records into a subagent transcript beside the conversation: `attachment`, `system`, and request telemetry (`api-request`, `api-request-shape`, `api-request-blob`). An `api-request-blob` carries a copy of earlier turns, sometimes with a `system` role. Only `user` and `assistant` records are read as the agent's activity (`core/claude-record-kind.ts`). Harness records are accepted without reading their message and never count as written files, test output or tool results. A transcript that a strict check still refuses names the exact record in its reason.

### Test evidence is missing or degraded

The implementation Agent must run recognizable tests. For trusted Claude evidence, prefer a supported machine-readable report. A nonzero exit is trusted failure; a zero exit without an acceptable report may remain untrusted. Pi structured tool results retain their distinct provenance.

Do not use `mark-tests-passed` to fabricate evidence. It is an evidence/status operation, not an escape hatch.

### Task fails I6 (red-then-green)

A Task owes the red-then-green obligation (I6) when it requires new tests, is neither an Acceptance Contract claimant nor a contract Task, and its TaskGraph was populated after I6 existed, which means its frozen manifest carries `testFiles`. A contract Task is exempt because it cannot satisfy I6: its contract Wave Gate requires every acceptance testcase it writes to be collected and failing, so those tests never go green in its attempt, and a test-only contract has no implementation file to write. The gate's observed red window is the contract Task's red evidence. Its Proof still owes `new-tests`, and its brief carries no I6 section. A Task that owes I6 settles `implemented` only when its attempt epoch's ledger shows three things in order:
1. a qualifying red on one of its test files;
2. then its first write to an implementation file;
3. then a qualifying green covering every one of its test files.

The order is held while the attempt runs (ADR-0124). The attempt's first write to an implementation file is refused while its epoch records no qualifying red (under a refactor reopening, no green baseline of its test files, ADR-0151), and the refusal names the run to make (Claude Code: the `guard-red-then-green` PreToolUse hook; Pi: the child's `tool_call` guard). A green recorded after the red with no implementation write is told to the agent at once. Both read the progress the verdict reads, so neither can disagree with settlement. Both fail open and say why they could not judge a call. On Claude Code the guard, and a notice that fails after the call's facts are recorded, say it as a hook `systemMessage` (and on stderr). The Pi guard and notice, a watch that stands down before the append, and the shim's "runtime unavailable" line say it on stderr only. Only an ungated session and a caller that owes no order (neither I6 nor a green baseline) pass without a word.

A qualifying run is a ledger `TestRun` with an exit code and a parsed structured report that records per-file results; in a TaskGraph with engine-run test evidence it must also be an engine run (`helper run-tests`). A project whose runner Loom reads no report from (mocha, say) gets qualifying runs only this way: declare an `affectedRunner` that writes a JUnit report before population, or adopt engine-run evidence with `helper orchestration adopt-engine-run-tests --reason <text>` once its manifest has one. What a run must be, the green rule and the order of the gaps are in [Red-then-green (I6): what a run must be](verification.md#red-then-green-i6-what-a-run-must-be); the soundness limit is in [Guarded Skill Machines](../machines/README.md#known-residual-limits).

A failure reads `proof:red-then-green-unproven:<gap>` in the settlement line and in the retry receipt. Each gap points to a likely cause:

- `no-test-files`: the `file_list` matches no frozen test suffix. Population now refuses such a roster ([Population refuses an unprovable roster](verification.md#population-refuses-an-unprovable-roster)), so this gap appears only on a graph populated before that check. Re-scope the Task, or declare `testFileSuffixes` in the manifest before the next population.
- `implementation-write-missing`: the ledger holds no write to a non-test `file_list` entry. Either the agent wrote only through an unlogged path, such as an interpreter or a generator, or it wrote nothing. If the Task was reopened to add tests only, it should not owe I6 at all: reopen it with `--needs tests` ([A Finding that needs only tests](reference/recovery.md#a-finding-that-needs-only-tests)) rather than making a production edit to manufacture the order. That holds under a regression waiver too: the tests-only Proof then owes `test-files-pass`, a passing run of the scope's test files, in place of the waived regression run ([ADR-0106](adr/ADR-0106-a-tests-only-reopening-under-a-waived-regression-owes-a-passing-run-of-its-test-files.md)).
- `red-missing` or `green-missing` with `untrustedOnly: true` in a TaskGraph with engine-run test evidence (`test_evidence`, see [Engine-run test evidence](verification.md#red-then-green-i6-what-a-run-must-be)): the agent ran its own test command instead of the `helper run-tests` call its brief prints. Re-dispatch with a note naming that call.
- `red-missing` or `green-missing` with `untrustedOnly: true`: tests ran, but no run was qualifying. Usual causes are a chained, piped or redirected command, a missing report option, or Pi-structured evidence with no ledger run. On Claude Code a failing run reaches the ledger only through the `PostToolUseFailure` hook; a runtime whose `hooks/hooks.json` predates that wiring records no red at all.
- `red-missing` with `untrustedOnly: false`: qualifying runs exist, but none shows red on a Task test file. Either the tests never failed, or they only failed to collect in a Task that creates no implementation file. A collection or import error is red only when the Task creates an implementation file, meaning one whose Task-level `artifact_baseline` entry is `missing`. The brief names those files.
- `red-after-first-implementation-write`: the code came before the failing test.

The retry brief tells the agent to return its implementation files to their proof baseline (`artifact_baseline`, the bytes the Task found at its first registration) with one Bash call, observe red, and then implement ([ADR-0158](adr/ADR-0158-the-i6-repair-returns-a-file-only-to-bytes-its-proof-baseline-records.md)). When a brief with this repair is rendered, and only then, the engine reads the Task's start commit (`start_sha`, or the commit `HEAD` names when none was recorded, which the brief then names; no other brief reads git for the repair) and decides each file from recorded facts (`restorePlan`, `core/i6-restore-scope.ts`). A file the proof baseline records absent is deleted (`rm -f`). A file the proof baseline records present is restored (`git restore`) only when the start commit holds exactly those bytes. Every other file is left alone: an earlier Wave's uncommitted file the start commit lacks or holds at older bytes, a file with no proof-baseline entry, a file the commit's snapshot has no entry for, or every file when the commit cannot be read. The brief names each one with its reason, and the agent shows red for it with a new test that fails against its current bytes before its first write to it. The call runs from the repository root and first checks that the revision it names is a commit; if not, it fails before changing anything. When there is nothing to restore or delete, step 1 says so. Neither the restore nor the delete mints a `FileWrite`. The call covers only implementation files no other authored Task lists. A shared file, such as a `package.json` or a report an earlier Wave also wrote, holds that Task's work, often uncommitted, so the brief names its co-owners, leaves it alone, and has the agent show red for it with a new failing test before its first write. The Wave's Distill Task is not a co-owner: it runs only after every other Task of the Wave settles. A `ledger-unavailable` gap, or an unreadable ledger at settlement, is infrastructure. It does not use up the semantic attempt.

An attempt can also start on work that an earlier attempt left: a retry after a failure that was not I6, or an attempt after an interrupted or blocked one. When the Task was never implemented and its own implementation files no longer hold their proof baseline, the brief names those files and gives the agent two ways to show red ([ADR-0210](adr/ADR-0210-an-attempt-that-finds-a-predecessors-work-is-shown-how-to-prove-it.md)): a new test that fails against the files as they are, when work is still missing; or the repair above, then red, then the implementation written back, then green, when the work is complete. When the repair can return none of those files, the brief says why and offers only the new test. When the agent cannot show red it stops and says so. Read the files yourself then: if the work is complete, `helper orchestration attest` checks it without a red; if that stop escalated the Task, run `remediate` first ([Implementation escalation](reference/recovery.md#implementation-escalation-semantic-attempt-2-exhausted)). It is weaker proof, so it is your decision, and status never offers it for this.

To see the facts settlement judged, numbered the way the gap and the stored evidence cite them, read the attempt's epoch (see [Reading an attempt's ledger epoch](reference/helpers.md#reading-an-attempts-ledger-epoch)). For the I6 judgment itself, use [`helper red-then-green-status`](reference/helpers.md#where-does-a-task-stand-on-i6).

### Reviewer evidence is missing

Registered programs derive the exact missing slots and issue retry requests. Resume the program; do not re-run the whole roster or manually write a transcript.

A malformed semantic output gets one retry. Attempt-2 rejection is terminal for that run. A Wave reviewer payload that leaves an issued prior Finding out is malformed on every attempt: attempt 1's retry names the omitted IDs and says it is final. When attempt 2 omits one again, the slot fails as `prior-unassessed` ([ADR-0128](adr/ADR-0128-an-issued-prior-closes-only-on-an-admitted-answer-and-exhaustion-blocks.md)). Status, the gate check and the blocked `resume` diagnostic (`Wave reviewer attempt 2 exhausted …`) all name the slot, the omitted Findings and the exact command that re-issues it:

```bash
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration restart --runs-root '<runs-root>' --run '<exhausted-run-id>' --new-run <fresh-run-id>
```

The engine never records a verdict the reviewer did not give, so the gate stays blocked until that restart's reviewer answers every issued prior. Wave reviewer exhaustion of any kind uses this `orchestration restart` path.

A standalone review is restarted in its own run, so its command takes no `--new-run` ([ADR-0204](adr/ADR-0204-an-exhausted-standalone-review-is-restarted-in-its-own-run.md)). The blocked action prints it as `restart`, for an exhausted reviewer (`terminal-blocked`) and for an exhausted verifier (`refutation-verifier-exhausted`):

```bash
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration restart --runs-root '<runs-root>' --run '<exhausted-run-id>'
```

It returns a batch with a fresh request for each exhausted slot, and any other request that nobody has answered yet. Accepted answers are not asked for again. Spawn the batch and `resume` as usual. Look at why the attempts were refused first: a cause that is still there exhausts the fresh slot too. Never edit the files of the run.

### Active Wave Gate Run Directory is missing

Do not recreate the old directory or edit `active_wave_gate`. Create a pristine
replacement direct child, copy the exact run ID/wave/digest from protected state,
and use the atomic recovery operation:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration recover-orphan \
  --runs-root ".claude/reviews/wave-gate-runs" \
  --run-id "<active-run-id>" --wave "<active-wave>" \
  --digest "<active-authority-digest>" \
  --new-run "<fresh-replacement-run-directory>"
```

It refuses if the old entry exists or any subagent is active, preserves review
history and generations, records the retirement, installs replacement authority
atomically, and returns the exact new spawn batch. `cleanup-state` remains a
history-discarding last resort, not normal recovery.

### Wave Gate reports critical Findings

Fix surviving criticals through implementation Agents, then open a new Wave Gate run. Each affected Task is `implemented`, so it is owed no dispatch until it is reopened (see [Reopening an implemented Task to fix a Wave Gate Finding](reference/recovery.md#reopening-an-implemented-task-to-fix-a-wave-gate-finding)). Reopening increments its Review Generation. Do not remove Findings from the graph. The next Review Run verifies every prior id against a new Review Packet.

### Wave Gate awaits advisory disposition

Present the advisories the engine's request references, and record the operator's disposition of each (`fixed`, `deferred` or `dismissed`, with a reason) through `helper orchestration disposition` ([Recording advisory dispositions](reference/recovery.md#recording-advisory-dispositions)). The only decision a Wave Gate records is exactly `{"kind":"approve"}` through `decide`; any other object is refused without writing, and approval itself is refused, naming each open advisory and what it still needs, until every advisory has a decision that closes it: `deferred` to a pending Task of a later Wave or `after-run`, or `dismissed`. `fixed` closes nothing until a reviewer judges the advisory resolved, and a deferral an earlier Wave routed here closes only on a decision recorded in this Wave ([ADR-0131](adr/ADR-0131-advisory-and-spec-decisions-are-typed-records-that-close-only-on-what-they-name.md)). Once a fix round is spent and no critical is open, advisories default to `deferred`: fixing one more needs the user's quoted word ([ADR-0190](adr/ADR-0190-a-later-wave-gate-round-defers-its-advisories.md)). Dispositions live on the TaskGraph, so they survive abandoning the run, and a later gate does not reissue a deferred or dismissed advisory to reviewers while the lines it was decided over are unchanged. To fix an advisory first, record it `fixed`, `abandon` the run with a reason, reopen the Task, re-dispatch it, and start a fresh Wave Gate (see [Reopening an implemented Task to fix a Wave Gate Finding](reference/recovery.md#reopening-an-implemented-task-to-fix-a-wave-gate-finding)). That start reviews the reopened Task and carries the other Tasks' accepted reviews ([ADR-0091](adr/ADR-0091-a-fresh-wave-gate-carries-unchanged-tasks-accepted-reviews.md)); the dispositions recorded on them do not stop that carry. Do not classify advisories silently in parent reasoning.

In a contract Wave, `helper orchestration status` adds an `acceptance-freeze-pending` reason at this pause. It lists every advisory whose file is a frozen path of a contract still `awaiting-red` there. When the completion suite accepts, only its receipt is installed. The Acceptance Freeze is stamped by the locked completion commit, so the contract is still `awaiting-red` at the pause, and abandoning the run freezes nothing ([ADR-0044](adr/ADR-0044-the-acceptance-freeze-is-stamped-by-the-completion-commit.md)). Approval lets the gate complete and stamp the Acceptance Freeze over those bytes, so after it each fix needs a Contract Revision. Fix a relevant advisory before approving, by the same recipe on the contract Task. The fresh gate reports no frozen-path drift for the fixed files. The reason is a status projection only; the decision request and its identity are unchanged.

### Pi reports runtime version skew

Do not repair state. The mutating CLI route compared the Runtime Revision published by Pi's loaded extension with the current checkout and refused before writing. Run `/reload` (or fully restart Pi while preserving the session), then retry the same idempotent operation. Canonical `orchestration status` remains available during skew.

A missing handshake means the Pi session predates this protocol or did not load Loom; it is also resolved by reload/restart, not by deleting fields from the TaskGraph.

### Pi refuses a batch's children: checkout moved

`Loom refused N of M children of this batch before launch: checkout moved: admitted at X, now Y — /reload and resume` means the plugin checkout moved while the batch was in flight. A merge or pull landed after the batch was admitted. The refused children never started, and each is named with `<agent>[i] was refused before launch by the batch's dispatch guard`. Their results were not captured or rejected, and a refused implementation attempt is released without spending retry budget. On an unpinned TaskGraph that release happens at once. On a TaskGraph pinned to the old revision, the write boundary refuses that release after the move, and it surfaces as a processing error: the attempt is not released then. A refused child never started, so no agent claims its Task's reservation: the next dispatch reclaims it as `unclaimed` once its 10-minute start window has passed and no implementer that may be serving it is left live or unknown on the graph, as for any pinned-graph refusal ([ADR-0115](adr/ADR-0115-a-pinned-taskgraph-runs-its-materialized-engine.md), [ADR-0123](adr/ADR-0123-a-reservation-is-reclaimed-only-when-its-agent-is-proven-gone.md)). Run `/reload`. If the TaskGraph is pinned to the old revision, run the `adopt-engine-revision` command the message names. Then dispatch the refused children again (a refused implementation Task once its reservation has been reclaimed); their issued requests are still valid ([ADR-0121](adr/ADR-0121-a-pi-batch-dispatches-only-at-its-admission-revision.md)). `checkout unreadable` is the same refusal for a checkout that could not be hashed mid-move.

A batch whose every slot came back absent or unusable for another reason is named once as a shared-infrastructure signature, with each launcher cause. Read those causes before dispatching again.

### Wave Gate full-tier lint refuses imports the branch allows

Full-tier lint runs twice: `wave-gate-start` lints the Wave's files before the gate opens and refuses to start on a violation, and the reserved `loom:full-tier-lint` suite check lints them again at completion. Both fail closed.

Both read the files in the TaskGraph's project, not in the directory the command runs in ([ADR-0116](adr/ADR-0116-a-declared-working-directory-is-resolved-once-before-its-taskgraph-is-located.md)), and lint the same scope, `waveLintPaths` in `engine/src/handlers/helpers/lint-wave-gate.ts` (`helper lint-wave-gate` does both too). It starts from the union of the Wave's Task `files_modified`, which is cumulative across a Task's attempts, and leaves out a path only when every Task that wrote it proves its current bytes equal to each baseline that Task recorded before it ran: its `artifact_baseline` entry for that path and the path's bytes at its `start_sha` (an empty `start_sha` counts as none). `engine/src/core/wave-lint-scope.ts` decides which baselines count. A file an earlier attempt edited and the Task then restored byte-for-byte (and rescoped off) is therefore not linted, so its pre-existing violations do not block the gate. A path the Wave changed, created or has no baseline for is still linted whole-file. Every skipped path is named on stderr (`lint-wave-gate: wave N — skipped K path(s) restored to their baseline: …`). When nothing is left to lint, `helper lint-wave-gate` says `no files to lint: every written path is restored to its baseline or no longer exists` instead of reporting a pass. An unreadable `start_sha`, or an `artifact_baseline` that does not parse, blocks with an engine error naming the Task.

The Wave Gate's `loom:full-tier-lint` check runs against the branch's files (the repository that holds the Run Directory, wherever the process runs), but the lint rule code is the loaded runtime's, not the branch's. A branch that changes a rule, for example a new per-file capability grant in `no-cross-boundary-imports` for a `node:` builtin or an exact-specifier package, therefore fails the gate with a boundary refusal that its own rule would admit. The branch's files are correct; the runtime is older.

This is the Runtime Revision design working as intended: infrastructure the gate depends on must be loaded before the gate can use it. Land the rule change on the checkout Loom is installed from (merge it, or port it there), run `/reload` (or restart Pi), then start a fresh Wave Gate. Do not weaken the branch's imports or its rules to get past the check.

The refusal names this case itself. When the full-tier lint fails, the gate's diagnostic carries the lint's refusal (`loom:full-tier-lint: …`). If the gated repository is a Loom checkout whose `lint-rules/` or `engine/src/linter/` files differ from the loaded runtime's, the refusal opens with a `⚠` sentence naming the loaded runtime and the differing rule files. A plain project carries no lint rules of its own and never gets the sentence. A replayed rejection keeps only the lint's exit code, so its diagnostic tells you to run `helper lint-wave-gate`, which prints the same refusal and the same skew sentence.

### Wave Gate start refuses on a runtime seam

`wave-gate-start` also runs the runtime-seam check the gate's completion would run, over the repository's current bytes, and refuses to start with `wave N's Wave Gate would refuse its completion for runtime seams, so it cannot start: CT-n: …`. No Run Directory is claimed and no reviewer spawns. The sentence after the colon is the one the completion would print, so fix what it names: make the acceptance file, or a support module it imports from its own test directory, name the seam in code. If the world that reaches the seam is a later Wave's work and this is the contract Wave, import a stub support module that exists now and that the later Task lists in its file_list. The freeze then defers the seam to the contract's first GREEN judgement ([Runtime seams](verification.md#runtime-seams-when-the-engine-checks-them), ADR-0140). The Task that writes the stub must list it too: add it with `helper orchestration rescope-task --add-file` ([Re-scoping a pending Task](reference/recovery.md#re-scoping-a-pending-task); reopen an `implemented` Task first). Then start a fresh Wave Gate.

### Population refuses the spec or a Requirement id

`populate-task-graph` proves the authored trace against the Spec Index before writing anything. It refuses, naming the cause:

- a declared `spec_file` that cannot be read, is not UTF-8, or does not parse as a canonical specification (every required section, including `## Appendix: Glossary`), even when no Task claims from it;
- a Task whose `spec_anchors` or `spec_contributions` name an id the Spec Index does not define as a completable FR or AS entry (`NFR-`, `SC-` and Out-of-Scope ids included), listed as `T3 → NFR-001`;
- any Requirement trace when the plan has no `spec_file`.

Fix the specification or the decompose output and re-run population. The rule is the one `amend-spec-trace` applies to added ids (`unprovenRequirementTrace`), so an id population admits is one the Implementation Brief can render.

### A phase does not end: its document is refused

The end of a phase runs the parser the later phase runs ([ADR-0202](adr/ADR-0202-a-phase-ends-only-when-the-later-phases-parser-accepts-its-artifact.md)). When the agent did not repair its document, `current_phase` stays and the refusal names each defect:

- a spec that is no canonical specification, or a plan or rule file with a defect: re-spawn the phase's agent with the refusal in its prompt;
- `this run has N plans on disk`: keep one plan and delete the others, then re-spawn the architecture agent. Do delete them: the refused plans are not remembered, so an agent that writes none of them is judged only on the recorded plan, or on the one named after the spec directory.

`helper set-phase` refuses to move forward past a spec, plan or rule file the parser refuses. Moving back is always allowed. It does not apply the other rules of a phase's end: it does not see a second plan, it does not count open `NEEDS CLARIFICATION` markers, and it lets a missing document pass. Check those yourself before you move forward. When it answers that the TaskGraph changed while the move was judged, nothing was written: run it again.

An older engine may have let a run past such a document. Decompose or population then refuses it. The way out is a loop-back: `helper set-phase --phase specify` for the spec, or `--phase architecture` for the plan or a rule file. Re-spawn that phase's agent with the refusal in its prompt; it edits the document in place, and its end checks it again. When nothing else changed, `helper set-phase --phase decompose` then goes straight back.

### The execute Phase holds no Tasks

`populate-task-graph` atomically installs the validated graph. That install is the only way out of `decompose`: the decompose agent finishing leaves the phase alone, and population moves it to `execute` in the same write, so `execute` never holds an empty TaskGraph. `helper set-phase` cannot enter `execute` either, so its loop-back cannot strand an empty graph there. Status reports a graph an older engine left at `execute` with no Tasks as blocked, and names both recoveries: populate the approved graph, or return to `decompose`.

### State is malformed

Use only when the load boundary explicitly directs recovery:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper repair-task-graph
```

The repair path parses rejected bytes, applies conservative repair, refuses loss of Findings/audit data, validates both full and typed forms, installs atomically, and restores mode `0444`.

## Recovery operations

The commands that change protected state to recover a run (remediation, reopening a Task or a completed Wave, upgrading or amending the spec trace) are in [Recovery operations](reference/recovery.md).

## Edit-time feedback

### Advisory type diagnostics

After an Edit/Write/MultiEdit on a supported source — TypeScript (`.ts`, `.tsx`, `.mts`, `.cts`; not `.d.ts`), Rust (`.rs`), or Java (`.java`) — Loom runs the matching compiler diagnostic adapter (`tsc --noEmit --incremental`, `cargo check --message-format=json`, or Maven/Gradle compile where the project manifest and build tool exist) and gives the model:

- the touched file's diagnostics, each with a remedy for common error codes;
- errors this edit introduced in other files, judged against the previous run, so errors that were already there are not repeated. A second identical error on another line counts as new.

When the same diagnostics survive 3, 5 and 8 consecutive edits of a file, an escalating repeat reminder tells the model to stop patching and change approach.

It is **advisory and fail-open**: it never blocks an edit. Claude Code receives it as PostToolUse `additionalContext` (`hooks/scripts/type-diagnostics.sh`, 45s hook timeout). Pi appends it to the edit's tool result. Both harnesses go through `adviceForEdit` (`engine/src/handlers/type-diagnostics-edit.ts`) to `engine/src/handlers/type-diagnostics-runner.ts` (`DEFAULT_DIAGNOSTIC_ADAPTERS`).

- **Project and compiler:** for TypeScript, the nearest `tsconfig.json` and `node_modules/typescript`; for Rust, the nearest `Cargo.toml` and `cargo`; for Java, the nearest `pom.xml` or `build.gradle` / `build.gradle.kts` with `mvnw` / `mvn` or `gradlew` / `gradle`. Without a project manifest and compiler, the check is silent. A compiler that exits nonzero without printing diagnostics (a crash) is reported to the operator, never treated as a clean program.
- **Deadline:** a run waits up to 30s. A cold build that misses the deadline keeps running in the background to warm the cache, and the operator sees one note. Later edits take the warm path (seconds on this repository).
- **One run per project at a time:** a run slot (`<key>.slot` in the cache; `engine/src/handlers/type-diagnostics-run-slot.ts`) allows one check per project manifest (`tsconfig.json`, `Cargo.toml`, `pom.xml`, or `build.gradle` / `build.gradle.kts`). A run that misses the deadline hands the slot to its detached build. A second edit while a check, or a detached cold build, is still running gets no advisory. A slot whose owner has died, is older than 10 minutes, or is unreadable is reclaimed. Every run writes its own output file.
- **Memory window:** the baseline and repeat counts live in the user cache and outlive a session. They count only within a 30-minute window, so an earlier session's edits never escalate the reminder or get blamed on this edit. If memory cannot be saved, the model still gets the diagnostics and the operator gets a note.
- **Pi timing:** lint and the type check share one `tool_result` handler, so on a cold build Pi's lint feedback waits for the type check, up to the deadline.
- **Pi operator notes:** notes go to the UI, or to stderr in a headless session.

| Variable | Effect |
|---|---|
| `LOOM_TYPE_DIAGNOSTICS=off` | Disable the check on both harnesses |
| `LOOM_CHANGE_GATE_DIR=/path` | Where the [Change Gate](verification.md#the-change-gate) keeps its receipts (default `$XDG_STATE_HOME/loom/change-gate`, else `~/.local/state/loom/change-gate`) |
| `LOOM_BRANCH_REVIEW_DIR=/path` | Where completed reviews and closed Fix Rounds are [recorded per repository](standalone-review.md#the-fix-review) (default `$XDG_STATE_HOME/loom/branch-reviews`, else `~/.local/state/loom/branch-reviews`) |
| `LOOM_TYPE_DIAGNOSTICS_CACHE=/path` | Build-info and repeat memory location (default `$XDG_CACHE_HOME/loom/type-diagnostics`, else `~/.cache/loom/type-diagnostics`) |

### Lint coverage at session start

A fresh session checks the lint coverage of the project it opens in: a Claude Code session on `startup` or `clear` (not on `resume` or `compact`), and every Pi session start ([ADR-0075](adr/ADR-0075-every-rule-family-is-on-or-declined.md)). When the project has no Loom lint setup, or an opt-in rule family (`boundaries`, `pureModules`, `requireGovernance`, `docReferences`) that is neither configured nor declined, the user sees one line and the model gets the details with the commands to act on them: `lint-project --init` to turn on what the layout allows, a `declined` entry for a family left off on purpose, or the ignore list for a repository the user does not want Loom in.

It never blocks and never writes to the repository. A config the linter refuses, or an ignore list that does not parse, is said in the same place. Claude Code runs it as the `lint-coverage.sh` SessionStart hook; Pi tells the operator at session start and the model with the first prompt. A Pi subagent stays quiet.

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper lint-coverage status                       # each family: configured, declined or a gap
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper lint-coverage ignore --reason "not ours"   # silence the reminder for this repository
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper lint-coverage unignore                     # and turn it back on
```

The commands act on the project the working directory sits in.

| Variable | Effect |
|---|---|
| `LOOM_LINT_COVERAGE_IGNORE=/path` | The ignore list's location (default `$XDG_CONFIG_HOME/loom/lint-coverage-ignore.json`, else `~/.config/loom/lint-coverage-ignore.json`). The file is `{ "ignore": [{ "path", "reason" }] }`, each path a project root |

## Ending an orchestration

### Completing an orchestration

After the final Wave Gate, run `/retro` for the whole run, then retire the TaskGraph:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper complete-orchestration
```

The helper refuses, listing every reason, unless the graph has Tasks, all of them `completed`, no Wave Gate run is registered as active, and a whole-run retro is recorded in `retro_records` (ADR-0083). Under the TaskGraph lock it publishes the exact graph bytes beside the live graph as `.claude/state/completed_task_graph-<issue|no-issue>-<UTC stamp>.json`. The publish is exclusive and whole: the bytes are prepared under a temporary name and hard-linked into place, so an existing archive is never overwritten and a partial archive is never visible. It then removes the live graph. The archive is published before the removal, so a failure leaves both files, never neither.

Every Loom guard keys on the live graph path: `block-direct-edits`, the Task/Agent spawn gates and the state guard. So they all lift, and a post-gate `/review-and-fix` can run in the same checkout. While a finished graph stays live, those guards stay on: Write and Edit into the Orchestrated Repository are refused, and spawns are phase-checked. `block-direct-edits` guards the repository that owns the live graph, meaning the canonical root of the Git working tree holding the State File. It also always guards Loom's protected directories, wherever they lie: the subagent directory (`LOOM_SUBAGENT_DIR`, default `/tmp/claude-subagents`, holding the evidence ledger, `.active`, `.machine` and `.task_graph` files) and the machine-definitions directory (`LOOM_MACHINES_DIR`). A parent write there would forge evidence or rewrite the gate, and the state guard covers them only for Bash. Writes whose every symlink-resolved target lies outside that root and outside both protected directories are allowed. That covers a session scratchpad, another worktree of the same repository, and a sibling directory such as `<root>-other/`. Worktrees nested under the root (for example `.claude/worktrees/`) are still inside. A target or root the guard cannot resolve (a dangling symlink, malformed input, a `LOOM_STATE_PATH` outside Git and outside the documented layouts) stays guarded. The state directory keeps its separate state guard. See [ADR-0046](adr/ADR-0046-the-direct-edit-guard-protects-only-the-orchestrated-repository.md).

An `.active` entry with no running agent behind it needs no hand removal. Each entry is judged by its own harness's evidence ([ADR-0123](adr/ADR-0123-a-reservation-is-reclaimed-only-when-its-agent-is-proven-gone.md)). A Claude Code agent is gone once its roster line is two minutes old and it has no transcript (a spawn refused after SubagentStart), or once its transcript ends in an API error record (a usage limit, say, so SubagentStop never ran), its SubagentStop record or the interrupt marker and has not changed for two minutes. A Pi entry names the process that wrote it (`host:<pid>:<start>`) and is gone once that process exits. A Pi entry whose start time could not be read is written `host:<pid>:?` (with a stderr note) and still judged by its pid, but a process that reuses that pid cannot be told apart, and the judgment says so. Any other entry, such as a Pi entry written before that column, is unknown until its whole session has been silent for an hour, then gone. A session tracking file that exists but cannot be stat'ed is no silence: such an entry stays unknown until the file is repaired. The quiescence checks ignore gone entries and the next SubagentStart removes them (`core/roster-liveness.ts`). A refusal names every entry still holding the graph, its liveness and its roster file, from the same observation that decided the refusal. A bound roster that cannot be judged at all (an unparseable session id, an unreadable file) and an implementation sidecar whose file name keys no agent hold the graph as themselves: the refusal reads `roster <path> cannot be judged (<error>); repair or remove it`, and only that repair releases them.

An implementation reservation follows the agent serving it. A reservation its agent has claimed is held while that agent is live or unknown and reclaimed at the next dispatch once it is gone. A reservation no agent has claimed (its spawn never started, or a Pi child serves it) is held for a 10-minute start window, then while any implementer on the graph that could be serving it is not proven gone. It is also held while a roster or sidecar of the graph that may name its agent cannot be judged, and every reservation is held while the graph's agents cannot be observed at all; the refusal then says why. No reservation is reclaimed by age alone. The "already executing" refusal and the status await message say why each reservation is held, and each reclaim records its reason (`unclaimed`, `spawn-withdrawn`, or `agent-` plus the agent's gone reason), which `helper retro-facts` lists per Task and tallies per Wave.

### Retrospectives

Every TaskGraph records its own friction: attempt receipts, escalations and remediations, reopenings, plan edits (added and withdrawn Tasks among them), legacy Forward Fixes, retired Wave Gate runs and Finding counts. `helper orchestration status` shows each started Wave's friction digest in its `retro` report, and suggests `/retro --wave <N>` for the active Wave or the Wave that completed last when it crossed a threshold: a terminal escalation, a second Wave Gate run, a plan change (plan edit, a legacy Forward Fix or its withdrawal, Wave reopening), repeated Task reopenings, or the engine revision moved under the run. The suggestion ends once `helper record-retro` has recorded that Wave's retro, or one for the whole run, written or skipped; a whole-run record also ends it for the Waves still to come. A suggestion never blocks (ADR-0083).

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper retro-facts [--wave <N>] [--graph <archived graph>]   # the facts, as JSON
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper record-retro --file .claude/retros/<name>.md [--wave <N>]
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper record-retro --skip --reason "<why the run needs no retro>"
```

`/retro` reads the facts first and the session only for the why, and records the retro it writes. A written retro is bound to the sha256 of its bytes; an identical record changes nothing. `complete-orchestration` needs a whole-run record, written or skipped.

### Abandoning an orchestration

`/loom --complete` and `--abort` are not implemented lifecycle flags. To abandon an unfinished orchestration, use the guarded teardown, which keeps no copy:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper cleanup-state
```

Use it only with explicit operator intent. Preserve specs, plans, review runs, and the GitHub Issue as audit/recovery material.
