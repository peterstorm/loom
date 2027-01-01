# Loom workflows

Loom supports one full feature-delivery lifecycle and several standalone quality workflows. They share Agents, policy, parsers, and review machinery, but not all of them use the protected TaskGraph.

## Capability map

| Workflow | Entry point | Protected TaskGraph | Run Directory | Main result |
|---|---|---:|---:|---|
| Full feature delivery | `/loom` | Yes | Panels/Wave Gates only | Implemented, reviewed Waves |
| Architecture panel | `/loom --panel[=N]` | Phase state | Yes | One user-selected architecture plan |
| Plan design review | inside `/loom`, before decompose | Records the acceptance | Yes | The plan accepted for its exact bytes, or Findings to fix |
| Wave quality gate | `/wave-gate` | Yes | Yes | Advance, await decision, or block |
| Standalone review | `/review-pr` | No | Yes | Adjudicated `result.json` |
| Review and remediation | `/review-and-fix` | No feature graph | Review + remediation runs | Verified Git index, commit, optional push |
| Diff quality gate | `helper change-check [--fix]` | No | Receipt outside repo | Lint, typecheck, affected tests, changed-line mutation, optional fix-proof ([ADR-0162](adr/ADR-0162-the-change-gate-checks-any-diff-without-a-taskgraph.md)) |
| Branch review check | `helper branch-review` | No | Reads review records | Verifies every changed file's present bytes were read; prints Fix Review or import-split full review inputs ([ADR-0166](adr/ADR-0166-a-branch-is-reviewed-when-its-present-bytes-were-read.md)) |
| Security audit | `/security-audit` | No | Yes | Verified findings and a coverage-accounted report |
| Spec alignment | `/spec-check` | Reads active context when present | No standalone program | Per-requirement drift findings |
| Requirements only | `/specify`, `/clarify`, `/brainstorming` | Only when invoked by `/loom` | No | Requirements/design artifact |
| Retrospective | `/retro` `[--wave <N>]` | No | No | A retro report under the run project's .claude/retros/ directory, from the friction the engine recorded |
| Project lint | `/lint-project` or script | No | No | Regex + structural violations |

Two terms recur. The **TaskGraph** (the State File) is the protected record of one feature run: its phase, Tasks, Waves and evidence. A **Run Directory** is the immutable folder one review, panel, gate or remediation writes its evidence into. Both are described in [Architecture](architecture.md#two-persistence-domains).

## Full `/loom` lifecycle

```text
brainstorm → specify → clarify? → architecture → plan alignment → plan design review → decompose
                                                                                           |
                                                                                           v
                                                                           Wave 1 implementation Tasks
                                                                                           |
                                                                                      Wave Gate
                                                                                           |
                                                                           Wave 2 ... → final Wave
```

The initial TaskGraph is created before the first phase, which activates the ordering, direct-edit, state, model, Skill and prompt guards.

### Phase 0: brainstorm

`brainstorm-agent` explores intent, constraints, alternatives, and scope. It writes:

```text
.claude/specs/<date-slug>/brainstorm.md
```

Skip only with `--skip-brainstorm` when the problem and approach are already understood.

### When a phase ends

A phase ends when its document is on disk and the parser of the later phase accepts it. A spec that is no canonical specification, a plan with a broken executable model, an invariant's rule file the linter cannot load, or a second plan is refused with that parser's own message. The same agent is held open, up to three times, to fix it. After that, and at once on a Pi before 0.87.0 or for a child on `claude` or `agy`, the phase stays where it is and the orchestrator is told what to fix. See [ADR-0202](adr/ADR-0202-a-phase-ends-only-when-the-later-phases-parser-accepts-its-artifact.md).

### Phase 1: specify

`specify-agent` turns the feature into WHAT/WHY requirements:

- prioritized user scenarios;
- `FR-NNN` functional requirements;
- measurable success criteria;
- non-functional constraints;
- out-of-scope boundaries;
- `[NEEDS CLARIFICATION]` markers.

It writes `.claude/specs/<date-slug>/spec.md`. `--skip-specify` also skips brainstorm and clarify and requires an existing spec.

### Phase 2: clarify

More than `CLARIFY_THRESHOLD` (currently 3) unresolved markers makes clarify mandatory unless the user explicitly passes `--skip-clarify`. `clarify-agent` updates the spec and records the dialogue under the spec directory.

### Phase 3: architecture

Standard mode uses `architecture-agent`:

1. read the spec and codebase;
2. run the architecture questionnaire;
3. present 2–3 approaches with trade-offs;
4. let the user choose;
5. write `.claude/plans/<date-slug>.md`.

The plan defines boundaries, data flow, file structure, decisions, implementation phases, testing, and—only when genuinely present—executable lifecycles, pipelines, or checkable invariants. See [Executable Models](../references/executable-models.md).

#### Architecture panel mode

`/loom --panel` replaces only Phase 3’s approach generation. Default size is three designers; `--panel=N` accepts 2–5 because every designer must have a distinct design lens.

1. **Interview once.** `arch-interviewer-agent` writes a labeled digest. The panel contract rejects missing, duplicate, empty, or invalid fields.
2. **Select distinct design lenses.** `simplicity-first` and `type-driven-fp` are baseline; sensitive boundaries, performance priority, and brownfield maturity influence additional lenses.
3. **Design in parallel.** One `arch-designer-agent` writes one manifest-bound candidate per lens.
4. **Judge in parallel.** The `architecture-panel` program issues three `arch-judge-agent` requests. Each scores every candidate against one criterion: the interview’s primary axis, its testability bar, and codebase fit plus effort. A refused verdict is retried once, and a candidate that changes meanwhile stops the run ([ADR-0213](adr/ADR-0213-the-architecture-panels-judges-are-an-issued-program.md)).
5. **Aggregate in code.** Verdicts must cover the exact candidate set. Ranking uses total, then ordered criterion scores, then lexical candidate filename.
6. **Choose and finalize.** Ranking is a recommendation. The user still chooses; `architecture-agent` may graft compatible strongest ideas and records `AD-1: Approach selection (panel)`.

Candidates, verdicts, ranking, and authority stay in a fresh run beneath the spec directory. A plan-alignment loop-back uses standard single-Agent architecture, not a second panel.

On Pi, the interviewer and the other roles that question the user run through `loom_interactive_subagent`; see [Using Loom with Pi](pi-usage.md#interactive-phase-agents).

### Phase 3.5: plan alignment

`plan-alignment-agent` maps the plan back to every requirement and writes:

```text
.claude/specs/<date-slug>/plan-alignment.md
```

If gaps remain, the user either loops back to architecture with the report or explicitly proceeds. Skip with `--skip-plan-alignment` only when that check is intentionally unnecessary.

### Phase 3.6: plan design review

Before decompose, the plan's design is reviewed by `code-reviewer`, `type-design-analyzer` and `architecture-tech-lead` as a Standalone Review of kind `plan-design` whose only file is the plan. `helper accept-plan-design-review` then records the acceptance in the State File, bound to the plan's SHA-256. A critical that survives refutation is resolved by editing the plan and reviewing it again; advisories need a published disposition. Any edit to the plan after acceptance blocks the decompose spawn until a fresh review is accepted.

It is a gate, not a phase: `current_phase` does not change. Skip it with `--skip-plan-design-review`. The exact commands are in the [plan design review runbook](../references/loom/plan-design-review-runbook.md); the rules are in [ADR-0070](adr/ADR-0070-the-plan-design-review-gates-decompose.md).

### Phase 4: decompose

`decompose-agent` emits JSON. When the agent stops, the engine admits its reply (the Decompose Admission, [ADR-0129](adr/ADR-0129-a-decomposition-is-admitted-only-when-every-obligation-is-answered.md)) and names every defect at once:

- every field of every Task answered (`[]` or `""` for none), and no unknown field;
- known implementation Agents, unique Task ids and valid dependencies;
- Wave order and bounded parallelism;
- declared files, and test policy waivers that agree with each path's class (a `documentation-only` waiver covers only documents);
- spec anchors;
- executable lifecycle/pipeline/invariant bindings from the plan;
- for each contract two or more Waves build toward before a gate can require one of its tests, a reason in `late_contracts`, and no reason for any other contract ([ADR-0227](adr/ADR-0227-a-contract-built-untested-for-two-waves-needs-a-reason.md));
- one ADR Task per plan `AD-N`, the pipeline codegen Task and one Task per pipeline node;
- for each declared file a test references, one of those tests in the same Task or an earlier Wave, or a typed `pinning_waivers` pair;
- for each symbol or string-literal member a Task deletes or renames (`removed_symbols`), every other file of its language family that spells it in the Task or a Task it depends on, declared deleted, or a typed waiver ([ADR-0133](adr/ADR-0133-a-task-that-removes-a-symbol-holds-its-callers.md), [ADR-0143](adr/ADR-0143-a-removal-travels-with-the-files-that-reference-it.md)).
- for each existing type a Task gives a new case, constructor component or required member, and each existing function whose callers must change (`reshaped_types`), every file that depends on that shape or spells that function in the Task itself, declared deleted, or a typed waiver ([ADR-0168](adr/ADR-0168-a-reshaped-type-travels-with-the-files-that-depend-on-its-shape.md)); the Task's first attempt starts only while this still holds over what earlier Waves wrote.
- each file a Task deletes from the repository named in its `deleted_files`, a path of its own `file_list` ([ADR-0134](adr/ADR-0134-a-task-declares-the-files-it-deletes.md)); once a deleted test file is gone no run owes it, and a deleted test file still on disk is a test file like any other.
- each declared file a Task may rightly leave unchanged named in its `may_change_files`, never all of its files ([ADR-0174](adr/ADR-0174-a-declared-file-may-stay-unchanged.md)); every other declared file owes a change, unless the engine itself excuses it: a frozen path its contract writer holds ([ADR-0104](adr/ADR-0104-a-contract-writer-may-hold-frozen-bytes.md)), or a file whose coupled set changed ([ADR-0137](adr/ADR-0137-a-coupled-file-set-owes-one-change-not-one-per-member.md)). A Test-File Task, a scoped reopening and an attestation have their own rules.
- for each deleted file, every repository text file that imports it (resolved to one file, as TypeScript resolves it) or names its path in the Task, a Task it depends on, or declared deleted by a Task of the same Wave or an earlier one, with no waiver ([ADR-0143](adr/ADR-0143-a-removal-travels-with-the-files-that-reference-it.md)). Specs, plans, retrospectives and engine state never count. `rescope-task` and `withdraw-task` refuse an edit that would take such a file out of scope, but never one the graph already had. On those edits, a dependency that already ran (implemented, completed or failed) holds nothing for a deletion: only a pending one can still change its files ([ADR-0145](adr/ADR-0145-a-dependency-that-already-ran-answers-no-removal.md)).
- each test file a Task must show run collected by the project's `affectedRunner`, asked by running it over unloadable copies in an isolated worktree ([ADR-0175](adr/ADR-0175-a-declared-test-file-must-be-one-the-runner-collects.md)). It is asked last, of a reply that passes everything else. A Task that changes the runner's configuration in the same Wave or an earlier one, a Task that can settle without the file, or a runner whose answer cannot be read gives a notice instead.

An admitted reply is recorded by digest as the TaskGraph's `decompose_capture`. A refused one is sent back to the agent with every defect; once the agent cannot answer again, the re-spawn must carry that list verbatim, for as long as the run's plan is the one the refusal judged. Nothing is defaulted or repaired: `--fix` is refused for a decompose payload. `validate-task-graph --decompose-payload` runs the same admission read-only and prints the digest the stop captures.

The user approves the Tasks and Waves. Loom opens a GitHub Issue and `populate-task-graph` installs the graph and moves the phase to `execute` in one write. It installs only the captured reply, and runs the same admission again first. Nothing else can enter `execute`. A decompose agent with no usable output, or a plan rejected at approval, leaves the run in `decompose`, ready for a re-spawn.

Typical guidance is 8–12 Tasks, 4–5 Waves, and 4–6 parallel Tasks per Wave. These are planning bounds, not a license to force a small feature into needless Tasks.

### Verification manifest

A project may declare the commands every Wave must pass (build, typecheck, tests) in `.loom/verification-manifest.json`. The file is the operator's, not the decompose agent's: it is installed before population through `helper write-verification-manifest`, population freezes it into the TaskGraph, and with no manifest the Wave Gate runs only the engine's own checks, such as full-tier lint.

Status and the Wave Gate report which project checks are configured as `projectVerificationCoverage`. "Configured" does not mean "passed": a configured check must still produce accepted evidence at the gate.

[Verification](verification.md#the-verification-manifest) has the keys, the [executable allowlist and argv policy](verification.md#command-policy), [installation](verification.md#installing-the-manifest) and [enrolling a critical-repair check](verification.md#enrolling-a-critical-repair-check).

### Phase 5: execute

For each Wave, the orchestrator spawns all dependency-ready implementation Tasks in parallel. The selected Agent receives a complete prompt with:

- Task/Wave identity and dependencies;
- required Skill;
- exact spec anchors and plan context;
- declared file list;
- architecture and stack-specific rules;
- test and proof contract.

Direct parent edits are blocked while an orchestration is active. Implementation happens through Agents so completion, files, test evidence, and proof can be attributed.

A Wave with implementation files also carries one engine-added Distill Task (`distill-agent`, [ADR-0068](adr/ADR-0068-the-distill-pass-is-an-engine-added-task-per-wave.md)). Status offers its dispatch only after every other Task of the Wave has settled, and the Wave Gate starts after it settles. See [The distill pass](verification.md#the-distill-pass-distill-task).

**Completion.** A Task reaches `implemented` only when its proof obligations are satisfied and its attempt wrote only files the Task owns. The engine issues each attempt its own authority, so completion prose, a guessed Task id or a late result from an earlier attempt cannot complete a Task. The engine runs no project commands while a Wave's Tasks are still writing: Agents run their Task's tests themselves, and whole-project build, typecheck and test commands run once, at the Wave Gate.

**Retry.** A failed attempt gets one retry. Status publishes the retry's exact context, naming what the first attempt failed, and the spawn gate accepts only those bytes. A second failure is a terminal escalation that an operator must resolve; there is no third attempt. A failure of the infrastructure (an unreadable baseline, a Git error) does not consume the retry. Recovery commands: [recovery](reference/recovery.md#implementation-escalation-semantic-attempt-2-exhausted). The attempt and settlement rules: [Implementation attempts and settlement](verification.md#implementation-attempts-and-settlement).

**After the final Wave Gate.** `/retro` writes the run's retrospective from the friction the engine recorded (see [`/retro`](#retro)), and `helper complete-orchestration` archives the TaskGraph and lifts the guards. To abandon an unfinished run deliberately, `helper cleanup-state`. Both are described in [Ending an orchestration](operations.md#ending-an-orchestration).

## Task proof obligations

The engine derives proof from declared requirements and observed evidence. Depending on Task policy, obligations include:

- Agent completion;
- a passing regression test result;
- newly written tests, written test-first: a failing run before the first implementation write, then a passing one;
- every declared artifact changed, with engine-written skeleton bytes subtracted, and, where completion conformance is owed, conforming to the frozen contract (a violation fails as `declared-artifact-contract-violated` before the changed test runs). A contract Task re-freezing a revised contract may leave a frozen file it writes byte-identical: a file that is present counts as held for the contract's freeze, which checks its bytes at the Wave Gate ([ADR-0104](adr/ADR-0104-a-contract-writer-may-hold-frozen-bytes.md)).

Evidence retains provenance:

- report-backed ledger evidence can produce `trusted-pass`/`trusted-fail`;
- Pi’s paired structured result remains `pi-structured`;
- Claude Code's transcript fallback is explicitly untrusted/degraded; a Pi run without a paired structured result records no test result at all (`test-result-missing`);
- a pass invalidated by later writes does not remain a pass.

A Task carries an explicit `verification_policy` with independent `regression` and `new_tests` requirements. Each arm is either `required` or `waived` with a typed reason. For example, `existing-tests-sufficient` waives new-test creation while retaining regression execution; `documentation-only` may waive both. Neither policy waives declared-artifact proof or review. How evidence is recorded and trusted: [Guarded Skill Machines](../machines/README.md#the-evidence-ledger).

## Wave Gate

`/wave-gate` starts a fresh registered Wave Gate program. The engine, not the parent model, owns readiness checks, Review Packet publication, reviewer/model/Skill selection, retries, aggregation, refutation routing, advisory suspension, full-tier lint, and protected Wave advancement.

The parent executes only the returned action and resumes the same run.

### Review stage

For every Wave Task except the Wave's Distill Task, which is exempt from review, Loom creates an immutable Review Packet and issues the exact reviewer roster:

- `code-reviewer`;
- `silent-failure-hunter`;
- `pr-test-analyzer`, unless every file the Task declared or modified is a document ([ADR-0114](adr/ADR-0114-a-first-reviews-roster-follows-what-the-tasks-scope-holds.md));
- `type-design-analyzer`;
- `comment-analyzer`;
- `architecture-tech-lead`, appended last, only for a Task that touches an owned Invariant's family (ADR-0047) or writes an Acceptance Contract's types file (ADR-0069).

A document is a `.md`, `.mdx`, `.markdown`, `.rst`, `.adoc` or `.txt` file that the frozen Test-File Classification does not call a test. Any other file, config included, counts as source, so tests-only, source and mixed Tasks keep all five. An `adr-writer-agent` Task with one ADR is reviewed by four reviewers. Its `type-design-analyzer` and `silent-failure-hunter` still check the decision against the plan and the code.

A re-reviewed Task gets only the roles its change needs ([ADR-0094](adr/ADR-0094-a-re-reviewed-tasks-roster-follows-what-changed.md)). Its Review Basis is its last accepted review, which `reopen-task` and a completed-Wave reopening keep as `review_basis`. `start` reads the basis run's frozen packet bytes, proves them against the accepted head, and compares them with the current bytes and Task context:

- comment-only or doc-only change: `comment-analyzer`;
- test-only change: `code-reviewer` and `pr-test-analyzer`;
- a mix: the union;
- any code, a scope or context change (description, plan context, Requirement trace, owner map, contract surface), an edited plan, no change at all, or a basis that cannot be read and verified: the full roster;
- always the owner of every prior Finding the Task is issued.

Comment-only is judged by a conservative lexer for TypeScript, JavaScript and Java. Anything it cannot read counts as code, including a lone carriage return, U+2028 or U+2029. The selection is frozen into the registration (`narrowedReviews`), with the head of the files it was decided over. A restart inherits it only while those files and the plan are unchanged, and otherwise issues the full roster; if they change before the first batch is installed, the run is blocked. The run and its acceptance record it as `narrowing`, and a new acceptance replaces the kept basis. In a narrowed run a prior Finding retires only on its owner's vote. `start` reports each Task's roster in a `wave-gate-start-roster` line on stderr. If a narrowed Task's derived roster has moved since the start, it is reviewed in full: registration refuses the narrowing, or batch install reports it in a `wave-gate-narrowing-widened` line.

`spec-check-invoker` runs once for the Wave. Each reviewer returns exactly one JSON payload under the schema and rubric its packet carries; the engine derives counts and Finding ids. A critical must state its full basis and an advisory its reason. Structure is not proof of truth or impact. Malformed output is recorded as failed evidence, never as a Finding. The refusal names every finding the refused attempt reported, so the retry is told to re-emit each one that still holds and the operator's status shows them ([ADR-0110](adr/ADR-0110-the-engine-owns-the-prior-assessment-ledger-and-a-refused-attempts-findings-reach-its-retry.md)). See [protocol operations](standalone-review.md#reviewer-protocol).

### Remediation-aware reviews

Implementation changes increment `review_generation`. A new Review Run snapshots prior active Finding ids. Every expected reviewer must give each prior Finding one verdict of its own. Since Wave Reviewer Protocol v5 the request carries that obligation: `prior_findings` is an object keyed by the issued IDs, the packet's schema requires every key and admits no other, and the task prints a skeleton with every ID already present ([ADR-0128](adr/ADR-0128-an-issued-prior-closes-only-on-an-admitted-answer-and-exhaustion-blocks.md)). A payload that leaves an issued ID out is never admitted, on any attempt; nor is one that names an unissued ID or writes one twice ([ADR-0110](adr/ADR-0110-the-engine-owns-the-prior-assessment-ledger-and-a-refused-attempts-findings-reach-its-retry.md)). Attempt 1's retry names the omitted IDs beside the attempt's findings and says it is final. A final attempt that still leaves one out fails its slot as `prior-unassessed`: the Wave Gate cannot pass until the slot is re-issued with `orchestration restart`. The engine never writes a verdict in the reviewer's place.

Under Reviewer Protocol v6 each verdict also carries typed citations: `resolved_by_remediation` a non-empty `fixedAt`, `still_present` a non-empty `counterEvidence`. The engine checks every one against the frozen scope. A line that does not exist, or a file the review was not issued, refuses the whole payload and the retry names the Finding and the citation ([ADR-0182](adr/ADR-0182-a-reviewers-citation-is-typed-and-checked-at-admission.md)). The one exception is an `outside-scope` citation of the file the prior Finding itself names, when the frozen source has no entry for it: it is admitted on its form, because the engine observed nothing of that file. Then:

- it retires into `resolved_findings` when the reviewer role that raised it (its owner) assesses `resolved_by_remediation` and no other reviewer's `still_present` counts against it. An admitted v6 dissent always counts, because admission refuses one without a citation that holds. A dissent stored under an earlier protocol counts only when its reason holds a `file.ext:line` reference;
- the owner's own `still_present`, or a dissent that counts, keeps it active; under an earlier protocol a bare "not re-verified" or a file name without a line does not;
- a `not_assessed` vote, which only evidence stored before ADR-0128 can hold, is neither a resolution nor counter-evidence: the owner's keeps its Finding active, and another reviewer's never blocks the owner;
- a Finding whose owner is not on the roster (recovered view claims, operator overrides) still needs `resolved_by_remediation` from the complete roster;
- new Findings become active only at atomic finalization.

This prevents a clean rerun from silently erasing an old blocker by omission.

### Refutation panel

If critical Findings exist, Loom selects refutation lenses and issues one `review-verifier-agent` per lens. Every verifier covers the complete critical set.

Baseline lenses are `reproduction` and `intent`; signals can add `blast-radius`, `security`, or `test-coverage`. The default panel size is three.

A strict majority must refute a Finding. `uncertain` is neutral and ties keep the Finding. Refuted Findings move to `refuted_findings` with all reasoning; they are never deleted.

Only criticals are refuted; advisories are the user's decision, not verifier work. The panel judges whether the assertion holds, including its preconditions, contract and consequence. A true assertion is not refuted because fixing it seems unimportant, and a surviving critical blocks. There is no severity downgrade. The explicit operator override is separate and is never an automatic fallback for malformed reviewer evidence.

### Advisory decision

A Wave with surviving advisories reaches `await-user`. The user records a disposition and reason. The lifecycle has one “decision accepted” transition; fixed/deferred/dismissed meaning remains in the decision payload.

### Completion suite, full lint, and completion

After every implementation Agent of the Wave has stopped and Task proof passes, the Wave Gate runs the frozen completion suite against the integrated workspace: the project's manifest checks, full-tier lint (`loom:full-tier-lint`), and owner verification where the plan declares owned Invariants. Exit code, timeout, signal, spawn failure and report production are recorded as separate facts. A missing, duplicate, stale, malformed or conflicting result fails closed, and an infrastructure failure stays distinct from a failing check. A rejection whose report holds a Class-Level Error (a JUnit testcase with no name and an error: Surefire's record of a test class that failed outside its tests, such as a Testcontainers start) is infrastructure: it names each class and its exception, it is not published, and the next `resume` runs the suite again at the same workspace once the environment is repaired ([ADR-0111](adr/ADR-0111-junit-file-level-entries-and-test-support-files.md)). The same holds for a check stopped at its `timeoutMs`: it decided nothing, so free the machine of other work and `resume` the same run ([ADR-0200](adr/ADR-0200-a-check-that-ran-out-of-time-decided-nothing.md)).

The exact result is published immutably in the Wave's Run Directory and, when accepted, bound into protected state together with the workspace digest. Resume reuses that receipt; it never reruns commands over evidence it cannot tell apart. A fresh gate runs the suite again, except a check that nothing changed since its last clean pass could affect, by its operator's `unaffectedBy` ([ADR-0194](adr/ADR-0194-a-completion-check-is-not-repeated-for-paths-that-cannot-affect-it.md)). `/loom --status` reports `required`, `accepted`, `rejected`, `stale` or unavailable suite authority without executing anything.

The final protected-state commit re-observes the workspace and checks implementation proof, completion-suite authority, reviews, spec alignment, surviving criticals, and required lifecycle artifacts. Success marks Tasks completed and advances the Wave; otherwise a typed diagnostic explains the block.

### Exhausted reviewer restart

A semantic result receives at most one retry. If Wave reviewer attempt 2 is durably rejected, `/wave-gate` can invoke the registered `restart` operation with a fresh replacement Run Directory. The engine retires stale authority and issues a fresh packet/epoch, but only for spec-check and the exhausted slots. Every accepted reviewer slot carries into the replacement by reference, keeping the identity it was accepted under ([ADR-0089](adr/ADR-0089-wave-gate-restart-carries-accepted-review-evidence.md)). A Task whose evidence no longer matches its bytes, Review Generation, prior Findings, roster, reviewer protocol or Subject Digest is reissued in full. Historical transcripts are not copied or edited. A standalone review is restarted differently, in its own run (see [Restarting an exhausted review](standalone-review.md#restarting-an-exhausted-review)).

### Re-gating after an abandon or a reopen

A run abandoned to fix a Finding (abandon, `reopen-task`, re-dispatch) and a completed Wave reopened for drifted bytes both end with a fresh `/wave-gate` start. That start succeeds the retired run, which Loom records in `retired_wave_review_runs`, and carries the accepted review of every Task whose Subject Digest is unchanged: the digest of everything its reviewer packets present (bytes, description, plan context, Requirement trace, proof, test result, owner map, contract surface, roster, protocol), sealed with the Findings the acceptance left ([ADR-0091](adr/ADR-0091-a-fresh-wave-gate-carries-unchanged-tasks-accepted-reviews.md)). So the batch is spec-check plus the changed Tasks' rosters, whatever their siblings did. An acceptance recorded before the Subject Digest existed is reviewed in full once. `start` reports each Task it reviews in full and why; `start wave-gate --fresh-review` carries nothing. Spec-check always re-runs, and so does the completion suite but for checks answered by an earlier pass (ADR-0194); carried Findings reach the new run's Refutation Panel and advisory decision.

## Standalone `/review-pr`

A standalone review does not invent a synthetic Task or mutate the feature TaskGraph.

The registered Standalone Review Program:

1. freezes explicit files or the canonical union of committed branch changes, staged changes, unstaged tracked changes, and untracked non-ignored files;
2. excludes Loom state/review evidence layouts;
3. computes metadata and deterministically selects reviewers for the requested aspects;
4. publishes Context Packets and exact spawn requests;
5. captures the complete transcript roster unchanged;
6. aggregates identified Findings;
7. runs the registered refutation panel when criticals exist;
8. publishes authoritative `result.json` at the Run Directory root.

The result separates `surviving_critical_findings`, `advisory_findings`, and `refuted_critical_findings`. A missing roster member or invalid panel result blocks publication. For counts, use `helper orchestration inspect --runs-root <root> --run <run>`, which renders them from the published result; do not compute them by hand.

Review aspects are `code`, `errors`, `tests`, `types`, `comments`, `architecture`, `simplify`, and `all` (default):

- `simplify` runs `code-simplifier` (the `distill` skill in review mode). Under `all` it joins whenever the scope changes source or test files.
- `architecture` runs `architecture-tech-lead` (the `deepen` skill in review mode). Under `all` it always joins. For any other aspect it joins automatically when the scope has more than 500 additions, more than 10 files, or new structure.

A review of kind `contract` is started by `/loom`, not as an aspect: `type-design-analyzer` and `pr-test-analyzer` read one Acceptance Contract's files after its contract Task wrote them and before a Wave Gate freezes them. Status names the contract and the exact start input under `contract-review-owed` ([ADR-0170](adr/ADR-0170-a-contract-is-reviewed-before-its-wave-gate.md)). When the contract has a types file and the plan declares lifecycles, the lens shows the `LC-N` blocks (or names them when too long) and asks `type-design-analyzer` to follow their transitions through the types. In such a plan a Contract Revision that changed the types file owes another review ([ADR-0222](adr/ADR-0222-a-contract-review-compares-the-types-with-the-plans-lifecycles.md)).

A later review of the same work can be started as an explicit successor of an earlier one, which keeps the earlier Findings and their history ([standalone review](standalone-review.md#standalone-lineage)).

## `/review-and-fix`

This workflow composes two registered programs around semantic remediation:

1. **Standalone review and adjudication.** Produce authoritative review `result.json`.
2. **Plan and account.** Copy every surviving-critical Finding ID exactly once into a disposition. Repaired dispositions point to separately named Declared Repair Groups; unresolved and out-of-scope dispositions are allowed but block installation. Advisories are dispositioned as accepted, deferred or dismissed outside the critical groups, and refuted criticals are kept for audit without being repaired.
3. **Implement and validate.** Fix only repaired criticals and accepted advisories, declare root cause, invariant, sibling accounting and the historical failing state, and run real development checks. `--dry-run` stops before implementation.
4. **Registered remediation.** A critical repair needs a check from the verification manifest; a project without one gets it while the fix is planned ([installing the manifest](verification.md#installing-the-manifest)). The engine authenticates the source review, selects the operator's fixed report-producing checks for critical repairs, observes them on the repaired state, binds the observations to the unchanged candidate bytes, audits paths, and installs exactly the verified set into the Git index.
5. **Commit/push.** Read the installation receipt from `done`, commit that installed index, and push unless `--no-push`. Loom never force-pushes.
6. **Review the fix.** `helper branch-review` says whether some review read every changed file as it is now. A fix nobody read owes a [Fix Review](standalone-review.md#the-fix-review): two reviewers over the fix alone, criticals only. The workflow repeats until the branch is reviewed.

What the result means: `repair-checked` says the repaired-state checks were observed by the engine on unchanged candidate bytes. The grouping, root cause, invariant and sibling accounting are the parent's declarations, not engine observations, and an operator-owned command can still write a valid-looking report. `repair-checked` is not proof that the defect family is closed.

The parent must not substitute its own `git add` recipe or inject process outcomes, report bytes, manifests, installation receipts, or Run JSON through remediation input or hand-built run artifacts. Exact staged-set installation is a security and correctness boundary, not convenience automation. See the [Review and Fix Skill](../skills/review-and-fix/SKILL.md) and [remediation and Git safety](standalone-review.md#remediation-and-git-safety).

## `/security-audit`

A security audit is a registered program with its own run directory. It enumerates the coverage units it will examine, assigns one hunter per unit, has an independent verifier on a different model profile try to refute each claim, and has a critic check the coverage claim against the recorded work. A claim is confirmed only with a sandbox receipt and a verifying ballot; anything less is recorded as a lead without a severity. Publication refuses while coverage is unsettled. Everything else is in [Running a security audit](security-audit.md).

## `/retro`

A retrospective of one Wave (`--wave <N>`), a whole run, or any session, inside or outside Loom. It reads what the engine recorded before anything else: `helper retro-facts` prints, per Wave, the gate runs, reopenings, plan edits, retries, escalations, remediations, Finding counts and the Waves that crossed a retro threshold. Each finding then names a root cause and the layer that fixes it, and goes where it is fixed: a change in the project, or a Loom issue when the orchestration itself failed the run. The report is written to .claude/retros/ as a Markdown file named <YYYY-MM-DD>-<slug>[-wave-<N>].md; while a TaskGraph is live, the direct-edit guard admits exactly that file. A retro never blocks: it improves the environment the next run works in. See [Retrospectives](operations.md#retrospectives) and [ADR-0083](adr/ADR-0083-a-run-records-its-friction-and-a-retro-reads-it-first.md).

## Standalone requirement workflows

- `/brainstorming` — collaborative idea exploration without starting full stateful orchestration.
- `/specify` — create or update a formal spec only.
- `/clarify [path]` — resolve clarification markers in a spec.
- `/spec-check` — read-only implementation/spec comparison with machine-readable finding counts.

When invoked inside `/loom`, their phase Agents and hooks update protected phase state. Invoked independently, they produce artifacts without creating a feature TaskGraph.

## Lint workflow

The immediate tier (regex rules plus immediate-tier programmatic rules) runs automatically after Edit/Write, followed by advisory type diagnostics for TypeScript sources ([operations](operations.md#advisory-type-diagnostics)). The full tier runs at every Task's stop and settlement ([ADR-0164](adr/ADR-0164-a-task-settles-only-when-its-changed-files-pass-lint.md)), in the Change Gate ([ADR-0162](adr/ADR-0162-the-change-gate-checks-any-diff-without-a-taskgraph.md)), and at the Wave Gate. For an explicit project scan:

```bash
bun scripts/lint-project.ts <path>
```

The `lint-project` Skill can create project rules/configuration and explain violations. See [Lint Rules](../lint-rules/README.md).
