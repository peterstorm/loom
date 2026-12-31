# Loom architecture

Loom is a dual-harness orchestration system for software delivery. Claude Code hooks and a Pi extension adapt harness events into one TypeScript engine. The engine combines a protected feature task graph with immutable, run-scoped programs for review, panels, Wave Gates, and remediation.

The central design rule is simple:

> Language models perform semantic work and users make genuine policy decisions. Loom code owns deterministic routing, identity, validation, persistence, retries, aggregation, and state transitions.

## System map

```text
commands / skills / agents / templates / rules
                    |
          harness adapter boundary
       +------------+-------------+
       |                          |
Claude Code hooks            Pi extension
hooks/hooks.json              pi/extension.ts
       |                          |
       +------------+-------------+
                    |
        handlers + parsers (shell boundary)
                    |
       pure domain cores and typed reducers
                    |
      orchestration façade + program drivers
                    |
       +------------+-------------+
       |                          |
protected TaskGraph       immutable Run Directory
(StateManager)            (RunDirHandle)
```

## Layer 1: product resources

Loom is not only an engine. Its package includes the semantic resources agents execute:

- `commands/` — slash-command runbooks. `/loom`, `/wave-gate`, `/review-pr`, `/review-and-fix` and `/security-audit` are the principal operational surfaces.
- `commands/templates/` — parameterized prompts for sequential phases, implementation Tasks, and architecture-panel roles.
- `agents/` — the Agent definitions, each with an explicit model profile and, where needed, a preloaded Skill ([inventory](agents.md)).
- `skills/` — reusable architecture, implementation, testing, security, frontend, lint, review/remediation, deepening, and domain-language knowledge.
- `rules/` — architecture and language guidance supplied to implementation and review Agents.
- `references/` — plan, spec and ADR templates, lens catalogs, and the runbooks `/loom` loads on demand.
- `lint-rules/` and `machines/` — executable policy, not prompt guidance.

These resources are shared source. Claude Code consumes them from the plugin. Pi renders commands, skills, references, and rules into a content-addressed cache and renders Agent definitions into the user Agent directory.

## Layer 2: harness adapters

### Claude Code

`hooks/hooks.json` binds Claude Code lifecycle events to small shell shims under `hooks/scripts/`. Every shim delegates to:

```bash
LOOM_SESSION_DIRECTORY="$(pwd -P)" bun --cwd=/ "${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts" <hook-type> <handler> [arguments]
```

bun starts in `/` because it would run what a bunfig.toml of the repository preloads; the launcher then enters the session's directory ([ADR-0229](adr/ADR-0229-a-hook-starts-no-runtime-in-the-repository.md)).

`engine/src/handler-routes.ts` is the closed routing table (`KNOWN_HANDLERS`). The spawn gates, the direct-edit block and the state guard act only while a State File exists. The routes marked *fail-closed* block when the handler itself crashes (`FAIL_CLOSED_ROUTES`), so a top-level import or stdin failure cannot allow a call by accident. Their shims refuse as well when the engine is killed, hangs or prints no answer (`hooks/scripts/guard-verdict.sh`, [ADR-0226](adr/ADR-0226-a-guard-that-reaches-no-verdict-refuses-the-call.md)).

| Hook shim | Event and matcher | Purpose |
|---|---|---|
| `validate-phase-order.sh` | PreToolUse: Task/Agent/subagent | Phase sequencing: refuses a phase agent whose prerequisite phase is incomplete, and the decompose spawn until the plan design review is accepted for the plan's current bytes (or skipped). An agent is placed in a phase by its identity, never by its prompt. An agent outside Loom's catalog (Claude Code's general-purpose agent, another plugin's agent even when its bare name matches a Loom agent's) is not phase work and passes, because what it may write in the orchestrated repository is `block-direct-edits`' decision. An unknown `loom:` name and a spawn naming no agent type are refused; on Pi, whose agent names are bare, an unknown name cannot be told from a foreign agent and passes. *Fail-closed* |
| `validate-task-execution.sh` | PreToolUse: Task/Agent/subagent | Expands a spawn marker (a review request or an implementation brief) and rewrites the call to carry its text; appends the answer format of a role whose prompt the parent wrote (ADR-0214), which is all it does to such a spawn when there is no TaskGraph; refuses a duplicate spawn of an issued request; checks Wave and dependency order and path ownership; reclaims a reservation only when its agent is proven gone, recording why (ADR-0123); writes skeletons; captures baselines; registers attempt and retry authority atomically. *Fail-closed* |
| `validate-template-substitution.sh` | PreToolUse: Task/Agent/subagent | Refuses a parent-assembled prompt that still holds an unfilled Loom template variable (a `{name}` declared by `commands/templates/`; any other `{word}` is text). A spawn marker only has to expand: the engine-composed text is not re-judged. *Fail-closed* |
| `validate-agent-model.sh` | PreToolUse: Task/Agent/subagent | Refuses a spawn whose model does not match the agent's LLM Profile. *Fail-closed* |
| `validate-agent-skill.sh` | PreToolUse: Task/Agent/subagent | Refuses a spawn whose prompt does not name the agent's required skill. *Fail-closed* |
| `block-direct-edits.sh` | PreToolUse: Edit, Write, MultiEdit | Keeps the orchestrator from editing; a phase agent writes only under its artifact roots, and an implementation agent only once its exact Implementation Attempt is bound (pending is a retriable block, refused a hard block) and never while its Task is in attestation mode (ADR-0085). Scoped to the Orchestrated Repository: a write whose every canonical target lies outside the root owning the live graph passes (ADR-0046). *Fail-closed* |
| `enforce-phase-tools.sh` | PreToolUse: Edit, Write, MultiEdit | Guarded-skill machine: denies a tool the bound agent's phase does not allow. *Fail-closed* |
| `guard-state-file.sh` | PreToolUse: Bash | Deny by default on guarded state paths: only read-only commands, read-only `git`, `gh`, `sort`, `uniq`, `find` and `awk` invocations (`core/read-only-git.ts`, `core/read-only-gh.ts`, `core/read-only-filters.ts`, `core/read-only-awk.ts`; a pattern, pathspec or PR body may mention state), reads redirected to known unguarded files, bindings, `cd` (a move toward guarded state judges every chain of its line, ADR-0113), and the helpers in `WHITELISTED_HELPERS` (`core/guard-state-file.ts`) pass. A quoted literal argument of a sole engine helper invocation (`bun …/cli.ts helper …`, not piped, no substitution) is read as the literal it spells, never as a glob or brace pattern (`inertHelperPatterns`, ADR-0142). Covers the task graph, subagent evidence and binding files, and machine definitions. *Fail-closed* |
| `guard-subagent-authority.sh` | PreToolUse: Bash | A subagent may not change audit or orchestration authority (ADR-0067 D6) or run `helper revise-contract` (ADR-0215), an implementation attempt may not change its project's Git index, `HEAD`, branches, stash or files with Git (ADR-0221), and an attesting one may not write, move, delete or restore a file of its scope; only the bare `helper run-tests` (ADR-0127) and the bare `helper report-problem` (ADR-0178) are exempt. *Fail-closed* |
| `rules-gate.sh` | PreToolUse: Edit, Write, MultiEdit, Bash | Blocks code edits until the Loom rules and skills are in the model's context and adherence is stated. *Fail-closed* |
| `guard-red-then-green.sh` | PreToolUse: Edit, Write, MultiEdit, Bash | Refuses an implementation attempt's first write to a Task implementation file while its ledger epoch records no qualifying red run, or, under a refactor reopening, no green baseline (ADR-0151): after that write no run can come first, so settlement would refuse the attempt. Names the failure kind and the exact trusted run to make, and reads the same progress fold as the verdict (ADR-0124). *Fail-open*: stop stays the authority |
| `ready-attempt-worktree.sh` | PreToolUse: Read, Grep, Glob, LSP | In a project that gives each attempt a worktree of its own (ADR-0167), makes that worktree ready before the agent's first read, so it never reads the last commit in place of the main tree's uncommitted work. Its writes and commands wait for the same readiness in their own guards. *Fail-closed* |
| `mark-subagent-active.sh` | SubagentStart | Tracks active subagents and binds the guarded-skill machine; binds an implementation agent's exact attempt when its prompt is already on disk, else leaves it pending |
| `record-evidence.sh` | PostToolUse: Read, Edit, Write, MultiEdit, Bash; PostToolUseFailure: Bash | Appends epoch-stamped facts (file reads, file writes, test runs, sandbox runs, Problem Reports) to the evidence ledger. Claude Code fires PostToolUse only when a call succeeded, so a failing test run reaches the ledger only through the failure event |
| `lint-file.sh` | PostToolUse: Edit, Write, MultiEdit | Immediate-tier lint: regex rules plus the immediate-tier programmatic rules; the full tier runs at Task stop and settlement (ADR-0164), in the Change Gate (ADR-0162), and at the Wave Gate |
| `type-diagnostics.sh` | PostToolUse: Edit, Write, MultiEdit | Runs the project's incremental type check after a TypeScript edit and reports what no longer typechecks. Advisory; never blocks |
| `record-orchestration-spawn.sh` | PostToolUse: Task/Agent | Binds an engine-issued request id to the harness's child agent id |
| `surface-stop-check-notes.sh` | PostToolUse: Task/Agent | Hands the orchestrating session the stop-check notes its agents left |
| `confine-bash-session.sh` | SessionStart | Has every Bash command of the session read `confine-bash.sh` first, which starts the shell again inside a sandbox when it runs in an attempt's prepared worktree (ADR-0167): the main tree and the shared Git directory are read-only there. Does nothing anywhere else. It records the session's environment file as `<session-id>.bash-environment`, by which each spawn sees whether its agent's shells will read the script, and tells the operator when it cannot set them up |
| `cleanup-stale-subagents.sh` | SessionStart | Sweeps stale subagent tracking and binding files |
| `resume-after-clear.sh` | SessionStart: clear | Restores the `/loom` execution context after `/clear` |
| `lint-coverage.sh` | SessionStart: startup, clear | Tells the model and the user when the session's project has no lint setup or a rule family neither configured nor declined ([ADR-0075](adr/ADR-0075-every-rule-family-is-on-or-declined.md)). Silent for a repository on the user's ignore list; never blocks |
| `dispatch.sh` | SubagentStop | Runs the stop checks, then routes by agent type to the handlers below (`engine/src/handlers/subagent-stop/`) |
| ↳ `capture-orchestration-result` | via dispatch, first | Request-bound capture of an engine-issued agent's result into its Run Directory |
| ↳ `advance-phase` | via dispatch | Advances `current_phase` once the phase's artifact is on disk and the later phase's parser accepts it (ADR-0202), and records `spec_file` and `plan_file` |
| ↳ `update-task-status` | via dispatch | Settles an implementation attempt: implemented, retry-required, escalation-required or infrastructure-blocked |
| ↳ `store-reviewer-findings` | via dispatch | Parses review findings |
| ↳ `store-spec-check-findings` | via dispatch | Parses spec-check findings |
| ↳ `cleanup-subagent-flag` | via dispatch, always | Removes subagent tracking and machine bindings |

Three details the table does not show:

- **Implementation brief marker.** The parent sends only a marker (`LOOM_IMPLEMENTATION_BRIEF: T5`, optionally followed by `LOOM_OPERATOR_NOTE: <text>` lines that become the brief's Operator Note section). `validate-task-execution` renders the brief, runs every spawn veto and the reservation on it, and returns it as the call's `updatedInput`. Its sibling gates expand the marker themselves, because hooks on one matcher see only the original input (`engine/src/handlers/pre-tool-use/implementation-brief-marker.ts`).
- **Review request marker.** Under a Claude Code parent the façade prints a licensed review request as `LOOM_REVIEW_REQUEST: <request-id>`, and the orchestrator spawns it with that one line. The gates recompose the request's issued text from the run that issued it (`engine/src/handlers/pre-tool-use/review-request-marker.ts`) and judge that text; `validate-task-execution` returns it as `updatedInput`. Both markers expand through one composition, `engine/src/handlers/pre-tool-use/spawn-markers.ts`, the review request first ([ADR-0119](adr/ADR-0119-an-issued-request-is-spawned-once-and-may-travel-as-its-marker.md)). Pi expands the same marker at its spawn preparation; any other parent is printed the full text. The protocol documents tell the orchestrator to pass whichever `task` it was printed, unchanged, and never to retype or rebuild a request's text.
- **Stop checks.** At SubagentStop, `handlers/subagent-stop/stop-checks.ts` runs up to five checks in order: the Acceptance Stop Check and then the Affected-Test Stop Check from one planner (`planStopChecks`), the Task Mutation Check and the Task Owner Check (each reads the record its helper — `helper mutation-check`, `helper owner-check` — left, sharing one pure core `core/task-record.ts` and one file module `orchestration/task-record-file.ts`, [ADR-0071](adr/ADR-0071-the-task-mutation-check-names-surviving-mutants-before-the-stop.md), [ADR-0092](adr/ADR-0092-owner-verification-runs-at-the-stop-of-a-task-that-writes-the-family.md)), and full-tier lint of the changed files ([ADR-0164](adr/ADR-0164-a-task-settles-only-when-its-changed-files-pass-lint.md), also judged again at settlement). On Pi (from 0.87.0) the child runs the same five checks in its own process before ending ([ADR-0216](adr/ADR-0216-a-pi-child-is-held-open-by-the-same-stop-checks.md)). What each check does is in [verification](verification.md#stop-checks).

### Pi

`pi/extension.ts` is the Pi registration shell. It maps Pi's `tool_call`, `tool_result`, Agent lifecycle and resource discovery events to the same core decisions, and owns the per-process session state those handlers share. Because a Pi subagent is a separate process, the adapter adds three things Claude Code does not need: one-time write grants for children, a binding from Pi's native batch-item identity to the engine's request identity, and a recorder that writes a child's tool calls into the parent's evidence ledger. Interactive phase Agents run as RPC children, or on `claude` or `agy`; either way their questions are relayed to the parent TUI.

The module inventory and the contributor checklist are in [Pi adapter](pi-adapter.md); installation and operation are in [Using Loom with Pi](pi-usage.md).

## Layer 3: handler shell and parsing boundaries

`engine/src/handlers/` turns untrusted harness payloads and CLI arguments into calls to the core. Handler families mirror harness lifecycle events; `handlers/helpers/` exposes explicit operator/program operations.

Important parser boundaries include:

- `runtime-compatibility.ts` — binds fresh Pi-launched CLI mutators to the exact extension/engine bytes loaded in memory;
- `state-manager.ts` — parses the complete protected TaskGraph before use;
- `parsers/parse-phase-artifacts.ts` — reads the files a completed Agent wrote, from which its phase artifacts are derived;
- `core/parse-plan-models.ts` — parses exact lifecycle, pipeline, invariant (including ownership), and contract declarations;
- `core/acceptance-contract/wire.ts` — parses persisted Acceptance Contracts and their freeze, and the gate expectation and per-check report facts a suite result or receipt records (`core/completion-suite.ts` parses the observation envelope around them);
- `core/completion-check-passes.ts` — parses the recorded passes of completion checks and decides which a suite may reuse (ADR-0194);
- `core/completion-time-limits.ts` — parses the operator's raises of Wave checks' time limits, each against the limit before it (ADR-0200);
- `core/structured-test-report.ts` — reads a structured test report once (`readTestReport`) and projects it: the TestRun summary (declared counts held to the executed count, ADR-0100), the executed-count completion counts, and a strict JUnit report's testcases for acceptance judgment;
- `core/review-output.ts` and `core/findings.ts` — parse, identify, reconcile, and classify review Findings;
- `core/review-packet.ts` — parses immutable code-review scope packets;
- `core/panel-contract.ts` / `core/review-panel.ts` — validate architecture and refutation verdicts;
- `core/orchestration-contract/` — parses request identity, exact rosters, artifact references, external actions, effects, and receipts.

The project follows “parse, do not cast”: untrusted JSON, transcripts, paths, and persisted checkpoints do not become domain values until a parser has reconstructed their invariants.

## Layer 4: deterministic domain cores

`engine/src/core/` contains harness-neutral policy and reducers. Major bounded areas are:

| Area | Primary source | Responsibility |
|---|---|---|
| Spawn validation | `validate-phase-order.ts`, `validate-task-execution.ts`, `validate-template-substitution.ts` | Enforce lifecycle and prompt prerequisites |
| Protected Bash policy | `guard-state-file.ts` (state-file policy; pure — the guarded directories arrive as a `GuardedLocations` value from `guarded-locations.ts`, which the hook shell and the Pi extension resolve from `config.ts` per decision), `subagent-authority.ts` (a subagent's audit and orchestration authority writes; defence in depth, never the proof; see [the subagent authority guard](security-audit.md#the-subagent-authority-guard)), over one pure shell grammar: `shell-command-head.ts`, `shell-heredoc.ts`, `shell-inline-program.ts`, `shell-nested-programs.ts`, `shell-match-views.ts`, `shell-path-pieces.ts`, `shell-normalize.ts`, `shell-ansi-c.ts`, `shell-substitution.ts` | Detect guarded-path writes through shell syntax and fail closed |
| Completion evidence | `proof-obligations.ts`, `wave-gate-model.ts` | Derive whether a Task earned `implemented` |
| Operator reopening | `task-revalidation.ts` (the active-Wave transition Contract Revision and Task Reopening share), `task-reopening.ts` (`helper orchestration reopen-task`: preconditions, audit, idempotent replay), `reopening-findings.ts` (the Findings a reopening is for, ADR-0176), `reopen-scope.ts` (`--needs tests`, `--needs comments` and `--needs refactor`: the tests-only, comments-only and refactor Reopen Scopes a Task carries until its lineage settles, ADR-0093, ADR-0149, ADR-0151), `comments-only-reopening.ts` (whether a Task can take the comments-only scope, from the shell's Review Basis read in `comment-scope-observation.ts`), `refactor-reopening.ts` (whether a Task can take the refactor scope), `green-baseline.ts` (the refactor Proof's judge: a green over the pre-change bytes before the first implementation write, ADR-0151), `reopening-rescope.ts` (`helper orchestration rescope-reopening`: a pending full reopening, or a scoped one whose scope ended by escalation, re-scoped to comments only or to a refactor, or a scoped one widened to a full re-implementation, keeping its attempt history, ADR-0149, ADR-0151, ADR-0159, ADR-0189), `reopen-scope-end.ts` (what a Task owes once its scope ended), `reopen-scope-standing.ts` (how the scope a reopening granted stands, from the audits and the Task's receipts, by the pairing rule the State File applies too, ADR-0159), `task-rescope.ts` (`helper orchestration rescope-task`: a pending Task's file list and Declared Deletions under population's rules, its baseline extended from `start_sha`, ADR-0134), `task-dependency-edit.ts` (`helper orchestration add-dependency`: same-Wave ordering with cycle refusal, ADR-0081), `export-binding-amendment.ts` (`helper orchestration amend-export-binding`: one export of a pending Task's Export Binding dropped or renamed in place, ADR-0105), `phase-artifact-relocation.ts` (`helper orchestration relocate-phase-artifacts`: absolute Phase Artifact paths from a former checkout re-anchored project-relative, ADR-0107), `coupled-file-sets.ts` (a package manifest and its lockfile belong to one Task, ADR-0082) | Make settled Tasks dispatchable again, and repair a pending Task's scope, without discarding evidence |
| Problem Reports | `problem-report.ts` (the content, its one parser and the receipt), `problem-report-record.ts` (the stored record and its answer), `problem-report-collection.ts` (settlement's copy from the ledger), `problem-report-holds.ts` (which are open, the Wave each holds), `problem-report-handover.ts` (handing one to a Task), `problem-report-state.ts` (the answer, the gate's reason, the recovery), `problem-report-brief.ts` (what a brief says of it) ([ADR-0178](adr/ADR-0178-an-agents-problem-report-is-typed-and-answered.md), [ADR-0193](adr/ADR-0193-a-problem-report-is-handed-to-the-task-that-repairs-it.md)) | What an implementation agent may not repair is answered by the operator before its Wave Gate starts |
| Judgements of sealed code | `judged-paths.ts` (decompose: a judge never runs after the Wave of the code it judges), `task-addition.ts` (`helper orchestration add-task` and `withdraw-task`: a Task appended to the active Wave, ordered by dependencies, ADR-0086; under the red-window rule population applies, with `adopt-red-window-waivers` for a Task an older engine added, ADR-0146), `dispatch-holds.ts` (the one hold rule status, registration and the brief share, Distill Task included) ([ADR-0077](adr/ADR-0077-a-judgement-lands-while-its-subject-is-open-and-is-fixed-forward-otherwise.md)) | Keep every judgement repairable without reopening completed Waves |
| Finding lifecycle | `findings.ts`, `review-output.ts`, `review-packet.ts`, `review-citation.ts` (whether a v6 citation holds) over `citable-source.ts` (what the request issued to check it against, [ADR-0182](adr/ADR-0182-a-reviewers-citation-is-typed-and-checked-at-admission.md)) | Stable identity, generations, packet-bound remediation verification |
| Advisory dispositions | `advisory-disposition-wire.ts` (the record's one constructor, its parser and the identities the records are keyed by), `advisory-anchor.ts` (the anchor a Finding is decided over, and whether it still holds; the only mint of `AnchorDigest`), `advisory-disposition.ts` (what the records mean: `standingDispositions` (the latest decision per advisory, less those a reopening ended, ADR-0176), `advisoryDecisionTasks` (the Tasks a gate counts advisories over), `waveAdvisories` (the advisories a decision request issues: own, routed deferrals and spec-check HIGH), `openAdvisories` (the closure rule approval refuses on), `taskAdvisoryObligations` (what a Task's brief carries), and `issuedPriorFindings`, the rule behind `waveReviewPriorFindings` in `wave-review-authority.ts`, the one prior selector Wave review issuance and the restart carry read), `advisory-disposition-record.ts` (`helper orchestration disposition`: the stdin parse, target resolution and the pure append), `advisory-fix-round.ts` (the review round a Wave is in, and the default it gives advisories, read by the disposition operation, `reopen-task` and the approval refusal, [ADR-0190](adr/ADR-0190-a-later-wave-gate-round-defers-its-advisories.md)), `decided-advisories-section.ts` (the reviewer packet section), `advisory-lines.ts` (how an advisory and a routed deferral read as text, shared by the packet section, the brief and the completion export), `disposition-count.ts` (a Review Run's `dispositions_seen`, the only mint of `DispositionCount`) ([ADR-0090](adr/ADR-0090-advisory-decisions-are-recorded-on-the-taskgraph.md), [ADR-0131](adr/ADR-0131-advisory-and-spec-decisions-are-typed-records-that-close-only-on-what-they-name.md)) | Decisions on advisories outlive the gate run; a deferral reaches the Task it names; a deferred or dismissed advisory is not reissued while its lines hold; approval needs a closing decision on each, and `fixed` closes nothing |
| Architecture panel | `panel-kernel.ts`, `panel-contract.ts`, `panel-program.ts`, `panel-judging.ts` | Lenses, exact candidates/criteria, verdict validation, ranking, retries; the judges' own program (ADR-0213) |
| Refutation panel | `panel-kernel.ts`, `review-panel.ts`, `persistent-panel.ts` | Exact critical set, verifier lenses, majority tally, retained audit |
| Standalone review | `standalone-review.ts`, the one owner of source, disposition and successor preparation, issued admission, roster aggregation and the review reducer; `standalone-successor-reviewer.ts` is a named entry surface into it | Frozen scope/roster, successor admission, aggregation, current refutation work, authoritative result |
| Standalone lineage | `standalone-lineage-contract.ts` (the wire contract below the aggregate), `standalone-disposition-machine.ts` (advisory publication without Agents) | Original identity and history, explicit policy and source joins, complete current assessment |
| Plan design review | `plan-design-review.ts` | The kind and its roster, the State File record, the gate decision |
| Wave Gate | `wave-gate-machine.ts` (the reducer, readiness snapshot, next-action proof and the completion commit, which stamps the Acceptance Freeze from the archived suite receipt), `wave-gate-checks.ts`, `wave-completion-suite-readiness.ts`, `wave-gate-preparation.ts`, `wave-gate-registration.ts`, `wave-status-facts.ts`, `loom-status.ts` (canonical status read model), `task-implementation-dispatch.ts` | Review/refutation/advisory/completion lifecycle and canonical status |
| Acceptance Contracts | `acceptance-contract/` behind one curated `index.ts`: `model.ts`, `tasks.ts` (writer rule, claimants, red window, population), `binding.ts`, `gate.ts` (expectation, attribution, red/green judgment), `freeze.ts`, `wire.ts`; `contract-revision.ts`, `contract-patch.ts` (the patch a revision applies, limited to the contract's frozen paths, ADR-0215) | Contracts before code: frozen acceptance tests observed red, then green by Requirement |
| Owner verification | `owner-verification/` (pure), with `obligations.ts` as the one owner of which obligations a Wave or Task owes; `core/family-sites.ts` beside it | Sibling coverage, deterministic mutation plans, report-only outcome classification, per-Invariant verdicts, the reviewer owner map |
| Engine revision pin | `engine-revision-pin.ts` (pure: the pin population records, the write refusal, the audited adoption); `StateManager` enforces it at its one write boundary, and `orchestration adopt-engine-revision` moves it (loom#198, Cause 4). `engine-store.ts` (pure) with `engine-materialization.ts` and the `cli.ts` launcher (`engine-launch.ts`) run a pinned graph's materialized engine under Claude Code; a refusal inside a hook reaches the orchestrator as a "Loom refused to write the TaskGraph" note (`engine-revision-refusal.ts`, `engine-revision-refusal-note.ts`; ADR-0115) | A State File is only ever written by the engine revision it is pinned to, and its hooks run that revision |
| Engine-owned paths | `engine-owned-paths.ts`, the one definition of every repository path class the engine writes or protects (Git metadata, each harness's state and review directories, Run Directory layouts, completion reports); `engine-runtime-paths.ts` adds the State File's own lock and staging leaves. the workspace digest, defect accounting and remediation each exclude the classes they mean (Task scope judges the State File's own companions through `engine-runtime-paths.ts`), and remediation records the digest of the one evidence table its predicate interprets, and the lint rule `.claude/linter/rules/inv-10-one-engine-owned-path-module.json` refuses a module that restates one of the paths (loom#198, Cause 2) | One answer to "is this path the engine's?" |
| Remediation | `remediation-machine.ts` | Scope authority, excluded evidence paths (`isEngineEvidencePath`, for both harnesses; an authority recorded under the earlier Claude-only policy digest stays readable and is held to the current policy), audit/stage/install lifecycle |
| Model policy | `model-profiles.ts` (profile and Agent Catalog, resolution, issuance eligibility), `agent-catalog-projections.ts`, `pi-spawn-input.ts`, `model-calibration.ts` | Explicit cross-harness bindings, catalog-derived dispatch sets, deterministic calibration scoring |
| Spawn request identity | `spawn-task-text.ts`: `renderSpawnTaskText` writes a task's `LOOM_REQUEST_ID` / `LOOM_CONTEXT_DIGEST` markers and `parseIssuedTaskIdentity` is their one reader (unbound, malformed or bound; identical repeats are one identity); `orchestration/session-run-bindings.ts` holds `resolveIssuingRun` (with its session half, `resolveIssuingSessionBinding`), the one rule for the run that issued them. Claude's correlator and SubagentStop, Pi's spawn and result paths, the issued emission capability and the grandfathered model rescue all cross it, and the lint rule `.claude/linter/rules/inv-11-one-request-marker-parser.json` refuses a module that restates a marker (ADR-0099). The `LOOM_REVIEW_CONTEXT: standalone` line beside them is the issuing run's registered program, projected by the one render (`handlers/helpers/programs/spawn-task.ts`) and never supplied by a caller; Pi's extraction-only dispatch re-renders it from the same registration, so a marker changed in flight is refused (loom#258) | One answer, on both harnesses, to "which issued request and run does this task name?" |
| Request attempts and the review request marker | `request-attempt.ts` (pure: `decideSpawnAttempt` admits, re-observes or refuses a spawn against an attempt's unspawned, live, withdrawn, captured or rejected state; `judgeAttemptChild` lets only the claim's child answer a capture; `decideClaimWithdrawal` lets only the live holder withdraw); the run directory's `recordHarnessCorrelator` takes the claim under the slot's capture lock, `judgeSpawn` is the one read-only judgment every spawn gate makes, and `resolveCorrelatedRequest` refuses a superseded child's capture. `review-request-marker.ts` writes and reads `LOOM_REVIEW_REQUEST: <id>` (lint `.claude/linter/rules/inv-12-one-review-request-marker-parser.json`), licenses which requests may travel as one and the appendix each observes, and projects it under an expanding parent; `handlers/helpers/programs/review-request.ts` (`expandReviewRequest`) recomposes the text through `resolveRequestIssuingRun` (ADR-0119) | A request attempt has one child that answers it on both harnesses, and a marker expands to exactly the text the engine issued or a named refusal |

### Algebraic state machines

The Wave Gate, standalone review, refutation/architecture panels, and remediation are represented as closed state/event unions. Terminal and illegal transitions are explicit. Examples:

- Wave Gate: `preparing → awaiting-review-results → awaiting-refutation? → awaiting-advisory-decision? → ready-to-complete → done`.
- A malformed semantic result gets one retry; an attempt-2 semantic rejection reaches a typed terminal block.
- Infrastructure-effect failures preserve the predecessor and expected effect so a receipt can reconcile the operation without replaying semantic work.
- Complete rosters are parser-produced values; aggregation cannot accept a partial roster. A slot's identity binds its lens or criterion, so caller prose cannot swap it.

The public action algebra is deliberately small:

- `spawn-batch` — execute exact engine-issued Agent requests, each `task` passed exactly as printed: under a Claude Code or Pi parent a licensed request's one-line `LOOM_REVIEW_REQUEST: <request-id>`, which the spawn boundary expands, else the full issued text; the parent never retypes or rebuilds it;
- `await-user` — obtain one explicit decision;
- `blocked` — stop with typed diagnostics;
- `done` — report an authoritative completion receipt.

The parent does not build event arrays, retry policy, reviewer lists, model lookups, or result JSON.

## Layer 5: orchestration shell

`engine/src/orchestration/` is the imperative shell around the reducers.

### One façade

`engine/src/handlers/helpers/orchestration.ts` (`helper orchestration <operation>`) is the parent-facing interface:

```text
status                  # canonical status; read-only
brief                   # engine-rendered implementation brief and spawn invocation; read-only
inspect                 # one run's program, state, captures and event tail; read-only
start <standalone-review|standalone-disposition|wave-gate|remediation|security-verification|architecture-panel>
resume
restart                 # an exhausted Wave Gate (into --new-run) or standalone review (in its own run)
recover-orphan          # a Wave Gate whose Run Directory is missing
abandon                 # retire a run; deletes nothing
submit                  # compatibility/manual capture path
correlate               # harness-native id → request authority
decide                  # user decision; a Wave Gate's approval is refused while an advisory it issued has no closing disposition
disposition             # record fixed/deferred/dismissed per advisory of the active Wave on the TaskGraph (ADR-0090, ADR-0131)
remediate               # retire a terminal implementation escalation
attest                  # arm implementation re-attestation
reopen-task             # return implemented Tasks of the active Wave to pending for the Findings --finding names (ADR-0176); --needs tests owes new tests only (ADR-0093), --needs comments comment-only changes (ADR-0149), --needs refactor a green baseline and a changed implementation (ADR-0151)
rescope-reopening       # re-scope a pending full reopening, or restore a scope an escalation ended, to comments only or a refactor, or widen a scoped one to a full re-implementation, keeping its attempts (ADR-0149, ADR-0151, ADR-0159, ADR-0189); audited in reopening_rescope_history
rescope-task            # add, remove or declare deleted files of a pending Task (sealed ones named explicitly); audited in wave_plan_edits
add-dependency          # make a pending Task of the active Wave wait for others; cycles refused; audited in wave_plan_edits
amend-export-binding    # drop or rename one export of a pending Task's Export Binding (ADR-0105); audited in wave_plan_edits
relocate-phase-artifacts # re-anchor absolute Phase Artifact paths from a former checkout (ADR-0107); audited in phase_artifact_relocations
refresh-skeletons       # rewrite untouched engine skeletons in the running engine's canonical bytes, re-stamping their records (ADR-0138); edited ones never touched
add-task                # append a Task to the active Wave (sealed paths named explicitly); ordered by dependencies; audited in wave_plan_edits
withdraw-task           # remove a never-dispatched added Task and every edge to it; audited in wave_plan_edits
raise-time-limit        # raise the time limit of one Wave check for the rest of the run (ADR-0200); audited in completion_time_limits
adopt-engine-run-tests  # adopt engine-run test evidence on a pre-existing TaskGraph whose manifest declares an affectedRunner
adopt-engine-revision   # move a pinned TaskGraph to the running engine revision under audit and materialize it (ADR-0115)
adopt-red-window-waivers # give each pending Task added inside a red window under an older engine the acceptance-red-window waiver and its Proof (ADR-0146)
hand-report             # hand an open Problem Report to the pending Task that repairs it, whose Wave's gate it then holds (ADR-0193)
answer-report           # record the operator's one answer to a Problem Report, which holds its Wave's gate until then (ADR-0178)
```

The registered programs are driven by `handlers/helpers/programs/`. The façade materializes Context Packets and complete request authorities for Agent work; advisory publication has no Agents. Harness adapters capture results directly; the parent never rewrites transcripts. Flags and recovery use: [operations](operations.md#run-directory-operations).

### Program durability

Each program persists in its Run Directory (ADR-0029). Durable history is an append-only journal of dedup-keyed events (the record format and its parser in `orchestration/program-journal.ts`; `RunDirHandle` owns the append, read and checkpoint operations). A checkpoint is only a projection beside it.

A **Refutation Panel** inside a review persists as a checkpoint whose event prefix must replay exactly to its recorded state, and that state is re-proved on every read. The persistent panel program in `core/persistent-panel` is this panel's alone. The architecture panel as a whole is not a registered program: `/loom --panel` keeps its evidence as files in its panel run directory and replays its dispatch journal through the stateless `helper panel-program architecture` (ADR-0096). Its judges are one, `architecture-panel`, whose run lives inside that directory (ADR-0213).

Because an append is idempotent on its dedup key, a crash between publishing an artifact and journalling its event resumes by republishing the same bytes and journalling the event once.

Each program's drive function is plain shell code over this journal and the pure reducers (ADR-0005). There is no workflow runtime or DSL; each domain retains its own state/event algebra.

### Effects and idempotency

Reducers emit typed effect intents. `orchestration/effect-runner.ts` executes them and records receipts. On resume, an already-receipted effect is reconciled, not run again. This separates “the domain authorizes this effect” from “the shell performed it.”

Each effect reaches only the adapter it needs: run-artifact publication through the anchored `RunDirHandle`, the protected-state commit through `StateManager`, and Git-index operations through `git-remediation`. Pure validation and routing code receives none of them.

## Two persistence domains

### Protected TaskGraph

The active feature lifecycle lives in the State File:

- Claude Code: `.claude/state/active_task_graph.json`
- Pi: `.pi/state/active_task_graph.json`

It is orchestration authority: an Agent that could edit it could forge phase completion, tests, Findings or Wave advancement. Protection has four layers:

1. mode `0444` at rest;
2. a deny-by-default Bash guard over state, evidence, binding and machine paths;
3. the `StateManager` lock plus temporary-file/rename writes;
4. narrow hook and helper ownership of mutations.

`StateManager` is the only general writer. The graph contains phase artifacts, skipped phases, Tasks/Waves, proof results, review generations/runs, Findings, Wave Gate records, Acceptance Contracts with their freeze and revisions, and GitHub tracking metadata.

**The Bash guard.** Bash can reassemble the same path through quotes, ANSI-C strings, parameter expansion, brace and glob forms, substitutions, wrappers and heredocs. `core/guard-state-file.ts` evaluates reveal-monotonic views of the command and recursively judges live substitutions and script-bearing heredoc bodies. It distinguishes data from executable stdin: prose in a quoted heredoc is not treated as a command unless the heredoc feeds an interpreter or evaluator. Common wrappers and fused spellings are normalized before judgment. Unparseable or unbounded forms fail closed. On a line that names guarded state, each segment is judged by what it can write, not by what it mentions (#216). A read may mention any path and may redirect its output to a file whose one static spelling names no guarded state. Bindings (`NAME=value`, `for NAME in …`, `read NAME`) write nothing, but a line that binds is judged whole, because `$NAME` can carry a guarded path into any chain. A line that may rebind a command name trusts no head by its name; `commandNamesRebound` in `shell-command-head.ts` is the one rule both Bash guards apply. It judges each segment by the command it runs, as the head walker resolves it (behind reserved words, case patterns, assignment prefixes, quotes, backslashes and wrappers): a function definition, `alias`, `hash`, `enable`, `source`, `trap`, `mapfile`, or an `eval` of runtime text or of literal text that does any of these. It also fires on a mention of `PATH`, `BASH_CMDS`, `BASH_ALIASES` or an `LD_*`/`DYLD_*` variable, in any spelling bash may give the line.

**Runtime Revision (Pi).** The extension hashes `engine/src/`, `pi/`, and runtime package metadata when it loads. Mutating CLI routes hash the checkout again before dynamic import, while `StateManager` repeats the check immediately before any chmod/lock/write. A missing or unequal Runtime Revision refuses the operation with a `/reload`/restart diagnostic. Status remains available during skew. This prevents a fresh CLI writer from emitting state that the stale in-memory extension cannot parse.

**Admission Revision (Pi).** A spawn batch is admitted once, at the loaded Runtime Revision, but its children start over minutes and each one loads the checkout. The staged batch therefore records that revision as its typed `admittedAt`. The launcher's resolve handshake, answered in the parent just before each child spawns, re-hashes the checkout through `core/checkout-move.ts`. After a move, that child and every later child of the batch are refused before launch with one Checkout Move, `checkout moved: admitted at X, now Y — /reload and resume`. At settlement `core/slot-disposition.ts` disposes each slot of the batch once, so refused children are not captured or rejected and stay retriable ([ADR-0121](adr/ADR-0121-a-pi-batch-dispatches-only-at-its-admission-revision.md)).

**Shape at initialization.** `cli.ts init-state` writes the State File before the first phase. Nobody authors it by hand.

| Field | At `init-state` | Later |
|---|---|---|
| `current_phase` | `init`, or the first phase the skip flags leave | Advanced by `advance-phase`; `populate-task-graph` moves `decompose` to `execute` |
| `phase_artifacts` | `{}` | One entry per completed phase |
| `skipped_phases` | From the skip flags: `--skip-specify` adds `brainstorm`, `specify`, `clarify`; `--skip-plan-alignment` adds `plan-alignment` | Unchanged |
| `plan_design_review` | `{"status":"required"}`, or `{"status":"not-required","reason":"skipped"}` with `--skip-plan-design-review` (a gate, so `skipped_phases` is unchanged) | Set to `accepted`, bound to the plan's bytes, only by `accept-plan-design-review` |
| `spec_dir` | `.claude/specs/<date-slug>` | Unchanged |
| `spec_file`, `plan_file` | `null` (`spec_file` is set at once with `--skip-specify`) | Recorded when the phase artifact appears |
| `tasks`, `wave_gates` | `[]`, `{}` | Installed by `populate-task-graph` with `github_issue`, `current_wave` and `executing_tasks` |

Task status moves `pending` → `implemented` (the exact attempt satisfies proof within its byte scope) → `completed` (its Wave Gate passed). A Task stays `pending` through an infrastructure block (the third consecutive one on a semantic attempt escalates the Task at the Environment Block Cap, ADR-0130), through a failed attempt 1 (one attempt-2 retry is issued) and through a failed attempt 2 (status then publishes a terminal escalation; there is no attempt 3).

### Immutable Run Directories

Review/panel/remediation evidence lives in fresh direct-child Run Directories. `orchestration/run-directory-handle.ts` anchors every access and exposes no arbitrary-path write API.

Canonical layout:

```text
run.<id>/
├── authority.json
├── abandoned.json    # present only once an operator retires the run
├── call.json         # the engine call that works on the run: removed when it ends, left behind when it crashes (ADR-0201)
├── program.json
├── checkpoint.json
├── events/
├── requests/
│   └── correlators/
├── contexts/       # packet files: section identity only
├── blobs/          # section bytes, one file per section digest
├── transcripts/
├── receipts/
└── artifacts/
```

Authority, abandonment, request, context, section-blob, transcript, event, and receipt slots are immutable/exclusive. A symlink swap, a traversal component, a duplicate publication or a mismatched run identity fails closed, which protects evidence from both path bugs and prompt-chosen output paths.

Context Packet digests cover section identity (label, length, digest), not an inline byte encoding, so a packet file lists its sections and their bytes live once in `blobs/<section-digest>`. A frozen Wave source shared by a Task's reviewers and their retries is one blob, not a JSON byte array copied into every packet (a 34 MB Wave Gate run stores 1.9 MB). Every read restores section bytes through one resolver and re-hashes each section; packet files written before blob storage carry inline bytes and remain readable. The handle verifies the direct-child relation, rejects unsafe identity/path shapes, and reopens path components with no-follow filesystem operations. Checkpoints are projections; append-only events and immutable evidence remain the audit history.

A Run Directory is never deleted, so `abandoned.json` is how a retired run says so: it records the operator's terminal decision and, optionally, the run that replaced it. It is written once and never removes anything. Afterwards `helper orchestration inspect` still reads the run's evidence, but every operation that would advance the run refuses it, and no recovery can adopt it as a pristine replacement. It is deliberately not a program event: the event log is folded by each program's machine on every replay, and this is metadata about the run, not a transition within it.

## Request and evidence authority

Every engine-issued semantic request binds:

- Run and request identity;
- exact roster slot and attempt;
- program and Agent role;
- semantic model profile plus both harness bindings;
- required Skill;
- immutable Context Packet digest;
- fixed transcript output slot.

A result is accepted only against that authority. The harness-native correlator is recorded separately so transport identity cannot silently replace domain identity.

Context Packets split fixed and variable byte sections, hash the complete content, and are published before the spawn action. This avoids repeatedly asking a parent model to reconstruct scope and protocol prose.

### Evidence ledger

The evidence ledger (`<session>.evidence.jsonl`) holds facts stamped with an agent epoch; judgments such as trusted, passed or red-then-green are computed from those facts when they are read. Both harnesses mint facts through one rule:

```text
Claude PostToolUse/PostToolUseFailure payload ─ claudeToolCall ─┐
                                                                ├─ HarnessToolCall ─ recordToolEvidence ─ extractEvidence (pure) ─ ledger append
Pi child tool_result event ─ piToolCall ────────────────────────┘
```

The fact kinds, the minting rules, the trust judgment, attribution and the ledger's known limits are described once, in [Guarded Skill Machines](../machines/README.md#the-evidence-ledger). The decision is [ADR-0027](adr/ADR-0027-pi-ledger-capture-through-one-shared-minting-rule.md).

## Review authority model

A review Finding is identified by Agent plus emission ordinal, never by model-supplied id. A Task implementation write increments its Review Generation. A Review Packet binds that generation to exact base/head revisions, exact path scope, diffs, postimage bytes, plan context, and proof obligations. Artifacts are files: a scoped directory is reviewed through its Git-visible leaves at either revision (deleted leaves included, ignored files excluded, symlinks by target), and every scoped path must cover at least one artifact.

The protected graph records an engine-issued packet registration atomically with Review Run creation. A packet's self-hashes prove integrity; the registration proves issuance. A caller-authored file with recomputed hashes is not authority.

A Review Run freezes:

- packet identity;
- exact reviewer roster;
- ordered active Finding ids;
- generation and repository revisions.

A Wave Task's roster is derived, never configured: `waveTaskReviewRoster` (`core/wave-review-authority.ts`) answers one of four closed rosters (`WaveReviewRoster`, `core/agent-catalog-projections.ts`): the base five, the base five without `pr-test-analyzer` when the Task's review scope holds only documents, and either of those with `architecture-tech-lead` appended last when the Task's review carries the architecture lens. Every roster, its type and the closed set `parseWaveReviewRoster` reads back are derived from one ordered role table, each role issued always or for one roster reason, so no roster can drift from it. `WaveReviewRosterReasons` is the closed record of why: the Task's packets carry the owner map (ADR-0047), the Task writes an Acceptance Contract's types file (ADR-0069), and the Task owes test coverage (`TestCoverageReason`): its scope holds a source or test file (`reviewedScopeClassOf`, `core/wave-review-authority.ts`, ADR-0114; the same file classifier and frozen suffixes the ADR-0094 Change Class uses), or a run installed before ADR-0114 was issued with `pr-test-analyzer`. Each architecture-lens reason is also a fixed, digest-bound packet section rendered from the same derivation, so a section and the roster cannot disagree: `owner-map` for code-reviewer and architecture-tech-lead, `contract-surface` (`core/contract-surface-section.ts`) for type-design-analyzer and architecture-tech-lead. Both are schema-2 only and leave every other packet byte-identical. The derivation reads one persisted value, the Task's installed Review Run: a run installed with the roster the Task has without the contract-surface reason keeps it, and a run derived with `pr-test-analyzer` before ADR-0114 keeps it.

Every expected reviewer must assess every prior Finding exactly once before finalization. A `still_present` assessment keeps it active. A Finding becomes **resolved** only when the complete roster verifies remediation. A Finding becomes **refuted** only through adjudication (or an audited manual override); refutation is not resolution. Finalization is atomic: old Findings resolve and new Findings activate together, or neither change occurs. The user-facing rules are in [Workflows](workflows.md#wave-gate).

### Plan design review

The architecture plan is design-reviewed before decompose ([ADR-0070](adr/ADR-0070-the-plan-design-review-gates-decompose.md)). The review is a Standalone Review of kind `plan-design`; no program, phase or reviewer protocol was added. `core/plan-design-review.ts` owns every rule: the kind and its fixed roster, the State File record (`not-required | required | accepted{planSha256, runId, resultDigest}`), the gate decision, the judgement of a completed review, and the lens text. These consume it:

- `core/standalone-review-scope.ts` holds the one per-kind review profile (`standaloneReviewProfile`): the fixed roster, the one-file scope, the whole-document read obligation, the lens, whether a part is shown the imports that leave it, and the successor ban. Reviewer selection, registration, successor ingress and `programs/standalone-requests.ts` (the read obligation and the `plan-design-lens` and `crossing-imports` packet sections) read the kind's policy there, not from their own string compares.
- `handlers/helpers/accept-plan-design-review.ts` takes the evidence from the programs volume (`readPlanDesignEvidence`, which reads the Run Directory in one authenticated walk and parses every value into its branded or closed type), hands it to the pure `judgePlanDesignEvidence`, and makes the one locked State File write, re-hashing the plan under the lock. It reads the plan through the `ArtifactProbe` port, whose filesystem adapter, `orchestration/artifact-probe.ts`, is bound to one graph: the gate and the acceptance read a relative plan in that graph's project.
- `core/validate-phase-order.ts` asks the gate on a decompose spawn, with the plan's digest from the `ArtifactProbe.sha256` port, resolving the plan once for the plan-alignment and design gates.
- `handlers/helpers/populate-task-graph.ts` asks the same gate (`populationPlanDesignRequirement`) on first population, with the digest of the plan bytes it read once for the binding check, before the lock and under it.

The coupling runs one way. The gate reads a digest from the State File and never opens a Run Directory; the Run never reads the State File.

### Standalone lineage

A standalone review reuses per-role Finding ordinals, so two independent reviews cannot share identity by id or similarity. Lineage makes the join explicit ([ADR-0010](adr/ADR-0010-standalone-finding-lineage.md)):

- **Advisory publication.** The `standalone-disposition` program records the parent's complete ordered accepted, deferred and dismissed decisions immediately, without Agents. The policy is declared, not observed; a correction names the exact earlier publication. A v2 record names the Fix Round it closes and carries the engine's convergence report over the branch's rounds, and an accepted advisory needs an Operator Instruction when that report defers by default ([ADR-0160](adr/ADR-0160-the-disposition-records-its-fix-round.md)).
- **Successor review.** An explicitly selected successor joins one exact predecessor result and policy revision, keeps its scope and roles, freezes source bytes, modes and absence, and conserves every original Finding with its id, assertion, severity, evidence and votes. Every current reviewer assesses every origin. Only new criticals and an evidence-bound reopening reach a fresh Refutation Panel; an unchanged upheld blocker stays active without re-adjudication.
- **One reducer.** The existing standalone review reducer admits the successor's assessments; there is no second lifecycle. A current origin binds its Run, request, transcript and ordinal and takes its result identity from the enclosing publication, which avoids a self-digest cycle.

In the shell, three lower modules hold what the per-program drivers share, so the drivers never import each other: `program-result.ts` (the result vocabulary and the closed `FacadeAction` union every driver emits), `standalone-evidence.ts` (checkpoint-independent evidence, source observation and refutation replay) and `standalone-disposition-source.ts` (authentication of published advisory revisions). The drivers stay per program (ADR-0005), and the façade exports parent operations, not every internal parser (ADR-0007).

Lineage adds no automatic predecessor, branch join, similarity merge, severity override or review reuse, and a digest or a formally phrased claim is not semantic proof. Inputs, limits and commands: [standalone review](standalone-review.md#standalone-lineage).

## Owner verification in the completion suite

A plan may declare that an Invariant is owned by one function, with the sibling entry points that must go through it. Those declarations become Wave Gate obligations through the existing Wave completion suite, not a new gate stage:

```text
plan ─parsePlanModels─► obligationsFromInvariants (ownerObligationOf) ─► owner_obligations (stamped at population, [] included)
Wave Gate ─ ensureWaveCompletionSuite ─ authorizeGraphCompletionSuite(graph, workspaceDigest)   (readiness and the State File loader call the same)
  ownerCheckAuthorityOf(waveOwnerDuty(graph, wave)) ── null (no stamp: older graph) ──► suite roster and digest unchanged
        │ non-null
        ▼
  authorizeWaveCompletionSuite(…, authority) ─► loom:owner-verification { obligationsDigest, owed }
  re-read plan_file ─► planModelsIntegrityFailure (stampAgreement) ─► blocked on unreadable / malformed / drifted plan
  owed = [] ─► verified, no verdicts
  owed ≠ [] ─► runOwnerVerification (shell, outside the StateManager lock)
                 coverage: siblingCoverage walks the import graph over duePaths(tasks, wave), reading through readRepositoryText
                 mutation: Wave base ─► changedHeadLines ─► mutationPlan ─► detached worktree:
                           baseline, then each mutant via the frozen affectedRunner ─► classify*
                 invariantVerdict per owed obligation; real-workspace digest before = after
  result.ownerVerification ─► evaluateWaveCompletionSuite ─► receipt or rejection
```

- **One selection owner.** `core/owner-verification/obligations.ts` decides which obligations a Wave owes, the family schedule, which Tasks touch an owned family, and which obligations owe mutation. Callers never filter the raw stamp; they ask `waveOwnerDuty` or `taskOwnerDuty`, and each answers an absent stamp with its own variant, so "absent" and "empty" are never confused. Every caller is a row in `engine/tests/core/owner-obligations.matrix.test.ts` ([ADR-0032](adr/ADR-0032-owner-obligations-stamped-at-population-gate-fails-closed-on-drift.md), [ADR-0034](adr/ADR-0034-family-scope-keeps-changesfamily-selection-has-one-owner.md), [ADR-0063](adr/ADR-0063-owner-verification-follows-the-family-schedule.md)).
- **Pure core, effects in three modules.** Coverage, the mutation plan, outcome classification, the verdict and the plan-integrity check are pure functions in `core/owner-verification/`. `orchestration/owner-verification-runner.ts` sequences coverage and mutation; `orchestration/mutation-run-steps.ts` holds the repository file read, Git base resolution and runner execution, shared with the Task mutation check's runner so the two cannot drift; the isolated worktree lives in `orchestration/owner-mutation-workspace.ts`. The command is always the frozen `affectedRunner`'s, with the matrix test as its only file; no command text comes from the plan ([ADR-0035](adr/ADR-0035-sibling-coverage-is-direct-imports-closed-under-re-exports.md), [ADR-0036](adr/ADR-0036-deterministic-mutation-plan-over-changed-owner-lines.md), [ADR-0038](adr/ADR-0038-isolation-via-one-detached-worktree-per-invariant.md)).
- **One per-obligation run, two callers.** `verifyObligations` in `orchestration/owner-verification-runner.ts` is the coverage-then-mutation run of one obligation. The gate pairs each run with `duePaths` by its Wave and launches it with `runOnce`; the Task Owner Check (`orchestration/task-owner-check-runner.ts`) pairs each run with the due paths its duty computed (`duePathsAtStop`) and launches it with `runOnce` behind its 480 s deadline. Only that differs, so the two cannot drift on the Wave base, the mutation plan, the isolated copy or the verdict ([ADR-0092](adr/ADR-0092-owner-verification-runs-at-the-stop-of-a-task-that-writes-the-family.md)).
- **Fail closed.** The runner never throws: an unreadable file, a missing report, an unparseable owner, a missing Wave base and a changed real workspace are each a named infrastructure result, never a kill and never a pass ([ADR-0037](adr/ADR-0037-outcome-classification-reads-only-the-structured-report.md)).
- **Receipt semantics unchanged.** The check is part of the suite digest, so receipt reuse, workspace binding, replay and status come from the existing suite ([ADR-0031](adr/ADR-0031-owner-verification-is-an-engine-reserved-completion-suite-check.md)).
- **Review and brief.** A Task that touches an owned family gets the `owner-map` packet section and `architecture-tech-lead` on its roster ([ADR-0039](adr/ADR-0039-the-second-copy-lens-is-an-engine-issued-packet-section.md), [ADR-0047](adr/ADR-0047-the-wave-review-roster-is-derived-per-task-from-owner-map-presence.md)), and its implementation brief states its coverage and mutation duty ([ADR-0040](adr/ADR-0040-brief-duties-and-status-projection.md)). A standalone review builds no Wave packet, so it never carries an owner map.

Operator detail, status fields and remedies: [verification](verification.md#owner-verification-blocks-a-wave-gate). Plan grammar: `references/executable-models.md`. Mechanics and limits: [Executable models: enforcement](executable-models-enforcement.md).

## Security and failure posture

Loom’s default is refusal when authority is incomplete or ambiguous:

- guarded spawn routes fail closed on handler crashes;
- Pi runtime/CLI version skew is rejected before Run Directory or TaskGraph mutation;
- state and evidence paths are denied to arbitrary Bash writers;
- decisions that probe a path through `utils/path-presence.ts` treat it as absent only on ENOENT: "present but unreadable" is its own answer, so an unreadable routing config, rule, run marker or agent definition refuses instead of reading as missing (`helper family-sites` counts the raw `existsSync` checks that remain; see [development](development.md#measuring-second-sites-the-family-site-metric));
- a test command counts as evidence only at a real top-level position: a runner inside `$(…)`/`<(…)` never owns the line's exit or output;
- Run Directory paths must be direct children and are accessed no-follow;
- model and Skill bindings are explicit;
- exact rosters reject missing, duplicate, foreign, and surplus results;
- publication is batch-atomic where partial visibility would alter authority;
- remediation excludes state/review evidence and installs only an audited temporary index;
- legacy formats are isolated in a read-only archive, not expanded in canonical parsers.

## Dependency direction

The intended dependency direction is:

```text
core domain values/reducers
        ↑
handlers and orchestration shell
        ↑
harness adapters and command runbooks
```

`engine/src/core/` must not depend on Pi or Claude APIs. Every non-test file under `engine/src/core`, `machine`, `linter` and `parsers` is held to `no-io-in-pure-modules` unless the project config declares it a shell with the I/O it does, and `machine-purity.test.ts` proves the whole declared core's import closure stays pure. `core/` never imports `config.ts`: env-derived facts (protected directories, the task graph's presence) are resolved by the shells and passed in as domain values. Non-empty lists are proven, never asserted: `nonEmptyOf(head, ...tail)` and `nonEmpty(values)` (a `NonEmpty<T> | null` narrowing, so the empty case is an explicit branch) in `core/orchestration-contract/identity.ts` replace every `as NonEmpty` cast. The anchored no-follow filesystem primitives live in `utils/no-follow-fs.ts`, the lowest shell layer, so the machine shell, the protected state writer, the CLI and the orchestration adapters all import them inward. `no-cross-boundary-imports` governs every `engine/src` directory and top-level file (`requireGovernance`): a file no boundary names is a violation, so a new module states its dependency direction before it can hold code.

## Guarantees and honest limits

Loom uses models for judgment and code for authority. A model may design, implement, review, or argue that a Finding is wrong. It may not decide whether an exact roster is complete, whether evidence belongs to a request, whether a Wave may advance, or which files enter a commit. Prompt-only coordination drifts in predictable ways; each row below is one of them and the mechanism that replaced it.

| Concern | Prompt-only failure | Deterministic authority |
|---|---|---|
| Task completion | Agent says “done” | Engine-derived proof obligations |
| Tests | Transcript text looks green | Provenance-preserving ledger/structured evidence |
| Review rerun | Old blocker omitted | Generation + packet + exact prior-id assessments |
| Panel | Caller swaps or skips verdicts | Exact slots and complete-roster parser |
| Retry | Parent improvises | Typed attempt-1/attempt-2 lifecycle |
| Workflow order | Markdown sequence | Reducer state/event algebra |
| Transcript persistence | Parent copies output | Harness captures exact bytes into fixed slots |
| State writes | Agent edits JSON | Guard + StateManager + typed commit effect |
| Run artifacts | Prompt chooses paths | Anchored fixed-layout RunDirHandle |
| Git staging | Broad `git add` | Audited temporary index and witness recheck |
| Security coverage | “We looked at everything” | Enumerated cells, settled ledger, refusals on publish |
| Invariant | Reviewer remembers | Checkable lint rule or honest advisory prose |
| Generated pipeline | Hand-wired drift | Fugue stamp + Loom integrity verification |
| Phase gate definitions | Gated agent rewrites its machine | Shipped machines admitted only through their engine-carried digest pin ([ADR-0076](adr/ADR-0076-shipped-machines-are-pinned-by-digest.md)) |

The last two rows are the executable-models policy: a model in a plan either executes or it does not exist. A lifecycle is an imported reducer, a pipeline is generated code with an integrity stamp, and an invariant is either a lint rule loaded fail-closed or prose that says it is advisory ([Executable models: enforcement](executable-models-enforcement.md)).

### Honest limits

Determinism is scoped to what Loom can observe and own:

- semantic design/review correctness still depends on models and user judgment;
- a tool call with no `agent_id` cannot be attributed in a contended session, so it is neither recorded nor gated; Pi children run without the live phase gate, because Pi cannot name a tool call’s caller;
- an implementation result that holds no engine-minted attempt authority settles nothing: every executing Task of a loadable State File carries an attempt (ADR-0098), so the engine never guesses a Task from the executing set or a parent's spawn prompt;
- report artifacts remain in an Agent-writable environment, with documented same-call forgery residuals; likewise a security sandbox receipt's nonce binds it to its artifact path but does not authenticate it against a hunter that writes the artifact itself, and a security ballot is bound to its issued verifier spawn, but against a subagent that evades the shell-string guard (on either harness) a verification run's capture file stays writable (no capture attestation backs it, so neither harness imports or counts such a slot; see [Running a security audit](./security-audit.md#honest-limits));
- the shell guard judges command text, not an abstract Bash execution graph;
- a machine's digest pin is engine source the user's account can write, so code an agent gets executed indirectly (a Git hook, a package script) could rewrite a machine and its pin together; pinning turns that into a coordinated change of shipped code, and only OS isolation would close it;
- Pi's Interactive Phase Transport supports standard relayed dialogs but not `ctx.ui.custom()` components inside RPC children;
- legacy State File shapes, including Wave Gates that predate registration, are refused at load (ADR-0098); the manual standalone-review and review-panel helpers and their unversioned formats are retired (ADR-0096), so their historical run directories are inert.

These are documented boundaries, not silent claims of enforcement. The evidence ledger's own limits, including what red-then-green does not prove, are in [Guarded Skill Machines](../machines/README.md#known-residual-limits).

## Where to continue

- User-visible lifecycle: [Workflows](workflows.md)
- Persistence and recovery: [Operations](operations.md)
- Pi: [Using Loom with Pi](pi-usage.md) and [Pi adapter](pi-adapter.md)
- Architectural rationale: [ADR-0004](adr/ADR-0004-engine-owned-orchestration-automation.md) and the [ADR index](adr/README.md)
