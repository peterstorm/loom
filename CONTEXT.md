# Loom

An orchestration engine that decomposes complex features into phased, wave-based task graphs executed by specialized AI agents. Enforces ordering, quality gates, and traceability from specification through implementation.

This is the core vocabulary. Each area's own terms are in the context file [CONTEXT-MAP.md](CONTEXT-MAP.md) lists for it; load only the one you are working in.

## Language

### Orchestration

**Phase**:
A sequential stage in the orchestration lifecycle. Each phase produces an artifact consumed by the next.
_Avoid_: Step, stage

**Wave**:
A parallelism unit within the execute phase. Tasks in the same wave run concurrently; waves run sequentially.
_Avoid_: Batch, round, iteration

**Task**:
A discrete unit of implementation work assigned to one agent in one wave. Has a status lifecycle and produces file changes.
_Avoid_: Job, ticket, story

**Agent**:
A specialized AI subagent spawned to perform one phase or task. Defined by a markdown persona with preloaded skills.
_Avoid_: Worker, bot, assistant

**Skill**:
A reusable knowledge module loaded into an agent. Contains domain expertise, process instructions, and reference material.
_Avoid_: Plugin, module, prompt

**Hook**:
An event-driven handler the harness runs before or after a tool call, when an Agent starts or stops, and when a session starts. Enforces invariants, records evidence, and mutates state.
_Avoid_: Trigger, callback, listener

**Judged Path**:
A path whose behaviour a Task's tests decide but another Task writes: the subject of a budget, benchmark or acceptance judgement. Decompose declares them per Task (`judged_paths`); every Task writing one sits in the judge's Wave or a later one, so a failed judgement is fixed while the subject's Wave is open. When an undeclared judgement fails on sealed code, the fallback is adding a Task through an audited plan edit (`helper orchestration add-task`).
_Avoid_: Test target, covered file, dependency; Forward Fix (retired by ADR-0086 — it survives only as history in State Files written before it)

**Dispatch**:
Spawning the Agent for one Task or Phase from an engine-issued instruction. The handler that routes a stopped Agent to its settlement is the "stop dispatcher", never bare "dispatch".
_Avoid_: Router, multiplexer

**Brainstorm**:
Phase 0 output. Captures intent, selected approach, constraints, and scope boundaries. Feeds into the spec.
_Avoid_: Discovery, exploration, ideation

**Spec**:
The formal requirements document produced in Phase 1. Contains user scenarios (US), functional requirements (FR), success criteria (SC), and clarification markers.
_Avoid_: PRD, requirements doc, brief

**Clarification Marker**:
A `[NEEDS CLARIFICATION]` tag in the spec indicating unresolved ambiguity. More than 3 triggers mandatory clarify phase.
_Avoid_: TODO, question, placeholder

**Plan**:
The architecture document produced in Phase 3. Defines component design, file structure, and implementation phases that decompose parses into a task graph.
_Avoid_: Design doc, architecture doc, blueprint

### State and evidence

**TaskGraph**:
The orchestration aggregate: the current Phase, the Tasks and their Waves, each Wave's gate and review authority, and everything frozen at population.
_Avoid_: Task list, DAG (the authored dependency graph is only its input), state (bare)

**State File**:
The TaskGraph's single persisted form (`active_task_graph.json`), the source of truth for orchestration progress. Write-protected: only the engine's state manager writes it, reached from Hooks and from explicitly whitelisted CLI helpers.
_Avoid_: Config, manifest, plan file

**Phase Artifact**:
A document a phase agent wrote that the TaskGraph records by path (`spec_file`, `plan_file`, a `phase_artifacts` entry). Always project-relative and resolved against the TaskGraph Project Boundary, so a run never binds to one checkout's location (ADR-0107).
_Avoid_: Output file, plan path (bare), deliverable

**Orchestration Record**:
A document a Loom run writes into the project to steer and account for its own work: anything under the spec, plan or retro tree (`core/orchestration-records.ts`). It is project content, not engine evidence: Git tracks it, remediation stages it and the workspace digest hashes it. A review reads the code a run produced, not the run's own records, so a derived review scope leaves them out and only `--files` reviews one (ADR-0135). Nor is one ever a reference to a **Removal**: every plan of a deletion names the file it deletes (ADR-0143); the Removal read skips engine-owned paths for the same reason.
_Avoid_: Engine evidence (that is the run directories, harness state and Git metadata), review artifact, planning file

**TaskGraph Population**:
The transition that replaces a TaskGraph's Tasks with the roster decompose authored, freezing the **Verification Manifest** and adding each Wave's **Distill Task**. It installs only the **Decompose Capture**'s admitted reply.
_Avoid_: Populate hook policy, task merge, graph initializer

**Decompose Admission**:
The one judgement of a decompose agent's reply, run when the agent stops, again at **TaskGraph Population**, and read-only by `validate-task-graph --decompose-payload`: every field of every Task answered and no other, waivers agreeing with their paths' classes, the plan's bindings, every **Plan Obligation** answered, every **Late Contract** explained, every **Pinning Test** in scope, every file that references a **Removal** in scope. It judges the run's recorded plan, names every defect at once and never fills, strips or repairs. A recorded plan or a repository it cannot read makes it unavailable, the engine's failure rather than a defect (ADR-0129).
_Avoid_: Validation (bare), fix-up, normalization

**Decompose Capture**:
The TaskGraph's record of the decompose agent's last stop (`decompose_capture`): an admitted reply's digest, or a refused reply's defects with the digest of the plan they judged. Population installs only a payload whose digest is the admitted one; while it is refused and the run's plan is unchanged, a decompose-agent spawn must carry its retry block verbatim.
_Avoid_: Cached output, saved payload

**Plan Obligation**:
A Task the plan requires decompose to cut: one ADR Task per `AD-N` decision, the pipeline codegen Task, one Task per pipeline node. A Task answers it in `plan_obligations`; an obligation with no answer, or two, refuses admission.
_Avoid_: Plan requirement (a Requirement is the spec's), deliverable

**Pinning Test**:
A test file that holds a **File Reference** to a declared, existing non-test file, so a Task cannot change the file without the test noticing. One of a file's pinning tests is in its Task's `file_list` or an earlier Wave's, or the pair is waived in `pinning_waivers` with a reason (loom#300).
_Avoid_: Covering test, related test

**Removal**:
What a Task takes out of the repository, of three kinds: a **Symbol Removal**, a string literal (a `removed_symbols` entry `{literal, path, waivers}` for a member that is not an identifier, such as `"output-read"`, referenced where a file of its family quotes it), and a **Declared Deletion**. One rule judges all three: every other file that references the Removal is in the Task's `file_list`, in the `file_list` of a pending Task it depends on (directly or transitively, through Tasks that already ran), or declared deleted by a Task of the same Wave or an earlier one, since a file that leaves the repository by then cannot be left broken. A later Wave's deletion leaves the file broken through every Wave between, so it answers nothing. A symbol or literal may also waive a reference with a reason; a deleted file has no waiver, since its references are resolved, not spelled. A later or unrelated Task is never scope: its edit could land after the Task's own proof broke. Nor is a dependency that already ran (implemented, completed or failed): its files are final, so a removal declared after it ran cannot travel with them (loom#373, ADR-0145). The rule runs at **Decompose Admission**, where every Task is pending, and at every plan edit that can orphan a reference (`rescope-task`, `withdraw-task`), refusing only what the edit introduces, so no stored graph is refused retroactively (loom#365, ADR-0143).
_Avoid_: Breaking change, impact (bare)

**Symbol Removal**:
A symbol a Task deletes or renames, declared in its `removed_symbols` as `{symbol, path, waivers}`: the name callers spell (for a rename, the old name) and the declared file that defines it. A **Removal** whose references are the other files of the defining file's **Reference Family** that spell the name as a whole identifier (loom#346, ADR-0133).
_Avoid_: Breaking change, deleted API, rename (bare)

**Reshape**:
A change to something the repository already holds that keeps its name but breaks the files that depend on it, declared in a Task's `reshaped_types`, of two kinds. A **Type Reshape**, `{type, path, change, waivers}`, changes a type's shape: it gains a `case` (a sealed type, enum or union), a `construction` (a record component, constructor parameter or required field) or an `implementation` (a required member). A **Function Reshape**, `{function, path, waivers}`, changes how a function is called (a new required parameter, another order, return type or error mode): every file of the **Reference Family** that spells its name, and its owner when it has one, depends on it, and an owner no file spells is refused while others spell the bare name (loom#530). The files that depend on the change are in the Task's own `file_list`, declared deleted by a Task of its Wave or an earlier one, or waived with a reason. A Task it depends on answers nothing, unlike for a **Removal**: it cannot fit a shape or signature that does not exist yet. Decompose Admission judges it, and the start of the Task's first attempt judges it again over the files earlier Waves wrote (loom#375, ADR-0168).
_Avoid_: Breaking change, schema change, compile closure

**Declared Deletion**:
A file a Task removes from the repository, declared in its `deleted_files`: a path of its own `file_list`, recorded in `file_list` order. A deleted test file is no test file a run must pass. Where a run is judged (red-then-green settlement and its in-flight feedback) the declaration and the observation must agree: a deleted test file still on disk is a test file like any other, an undeclared absent test file still fails, and a deletion whose absence cannot be observed blocks on the environment. What only instructs or plans (the brief, its engine-run command, status, the mutation check) reads every declaration as gone. The two readings are distinct types, declared-as-gone and observed-absent, so a judged run is never handed a declaration nobody observed. A deleted implementation file stays an implementation file (loom#340, ADR-0134). A Declared Deletion is a **Removal**: every file holding a **File Reference** to it travels with it (ADR-0143).
_Avoid_: Removed file (a `--remove-file` takes a path off the list; it does not delete it), missing file

**May-Change File**:
A path of a Task's `file_list` that the Task may write but owes no change to, declared in its `may_change_files` in `file_list` order. Changed, it is judged like every declared file. Unchanged, it is no failure. Never a **Declared Deletion**, and never every file of the Task (loom#366, ADR-0174).
_Avoid_: Optional file, read-only file (the Task may write it)

**Toolchain**:
One directory of the repository with its own test-file suffixes and its own test runner, declared in the **Verification Manifest**. It owns every file beneath the directory, source included; the project's `affectedRunner` owns every other file, so each file has exactly one runner (loom#322, ADR-0207).
_Avoid_: Second runner, language, workspace, module

**Uncollected Test File**:
A test file a Task declares that the runner which owns it leaves out of its runs, by its own configuration: the project's `affectedRunner`, or its **Toolchain**'s. No engine run can show it red or green. It is fatal to a Task that must show each of its test files run, and a notice to any other. A file the runner's answer says nothing certain about is *undetermined*, never uncollected (loom#367, ADR-0175).
_Avoid_: Missing test, skipped test (a runner collects a skipped test), ignored test

**Reference Family**:
The files that can spell a symbol another file defines: TypeScript, JavaScript and their component files are one; Java, Kotlin, Scala and Groovy are one; any other file's family is its extension. A document is never in a source file's family, so a name it mentions is not a reference.
_Avoid_: Language (bare), file type

**File Reference**:
One repository file naming another, read from its text and the repository's file list without compiling: the target's repository path or relative path spelled as a whole path, in any text file; a TS/JS import specifier that resolves to it, and to no other file, as TypeScript resolves it (the path, then its extensions with a `.js` specifier naming the `.ts` source first, then its directory's `index`; a non-relative one through the nearest tsconfig or jsconfig `paths` and `baseUrl`, or else by a suffix only one directory resolves); a JVM class's fully qualified name, package import or same-package simple name; a Rust module path. A sibling quoting the target's basename is its one heuristic match. The one detector behind **Pinning Test** and a deleted file's **Removal** references. It never reads an engine-owned path or an **Orchestration Record** (ADR-0143, ADR-0135).
_Avoid_: Import (bare), dependency, usage

**Run Directory**:
The uniquely named directory holding one registered program run (a panel, a Standalone Review Run, a Wave Gate, a remediation, a security audit): its event journal, packets, transcripts and results. Never deleted; a run whose directory is missing is orphaned, not fresh.
_Avoid_: Workspace, scratch dir, output dir

**Implementation Attempt**:
One engine-reserved execution of one Task under one semantic attempt ordinal and one immutable byte baseline. Only engine-issued attempt authority can settle it. No Task id is ever inferred from concurrent execution state: every executing Task of a loadable State File holds its attempt (ADR-0098), and a result without that authority settles nothing.
_Avoid_: Agent run, retry (that is a transition between attempts), subagent result

**Attempt Code Root**:
The root of the tree one **Implementation Attempt** edits, builds and is judged on (ADR-0167). In a project that gives each attempt a Git worktree of its own (`attemptWorktrees`, off by default) it is that worktree, on Claude Code and on Pi, once Loom has made it ready; otherwise it is the main tree of the repository that holds the TaskGraph. It has a type of its own, so what judges an attempt cannot take the TaskGraph's root by mistake.
_Avoid_: Repository root (for an attempt's), project root, cwd

**Settlement**:
The engine's single decision on one piece of submitted work (an Implementation Attempt, a spec-check, a captured review), recording exactly one outcome in one atomic transition. Late or duplicate evidence settles nothing.
_Avoid_: Completion (alone), result handling, post-processing

**Attempt Fault**:
Why an **Implementation Attempt** could not be settled on observed evidence, typed by who caused it (ADR-0130). An agent fault (an unsafe write path, a malformed tool call) is the agent's own defect: it consumes the semantic attempt, and the retry names it. An environment fault (an unreadable transcript, a Git failure, a reclaimed reservation) settles `infrastructure-blocked` and counts toward the **Environment Block Cap**. One table classifies every kind; there is no default.
_Avoid_: Infrastructure failure (for an agent's own defect), error, unavailable reason

**Environment Block Cap**:
The number of consecutive environment-fault blocks one semantic attempt may take before its Task escalates: 3 (ADR-0130). The count is derived from the receipts, never stored; a success, a semantic failure or a remediation starts it again, and a block minted before ADR-0130 counts nothing. An environment entry this engine does not recognize still counts, since the engine that wrote it classified it as the environment's. The block that reaches the cap is the terminal escalation's receipt, retired only by `helper orchestration remediate`.
_Avoid_: Retry limit, infrastructure budget, block counter

**Evidence Ledger**:
A session's append-only record of facts the engine minted from observed tool calls: file writes, test runs with their parsed reports, sandbox runs, and the Problem Reports an Agent sent. An Agent's own account of what it did is never a ledger fact; a Problem Report is recorded as something said, and proves nothing.
_Avoid_: Log, transcript, audit trail

**Epoch**:
The attribution key of one Agent run, stamped on every **Evidence Ledger** record; a reader folds only its own. A Wave Gate run's frozen review authority is a different thing: always "Wave review epoch".
_Avoid_: Session, attempt (the engine's reservation, which an Agent run serves), generation

### Review

**Wave Gate**:
A quality checkpoint between waves. Requires test evidence, spec alignment, code review, and — whenever the wave holds critical **Findings** — the adjudication of a **Refutation Panel** before advancing.
_Avoid_: Gate, barrier, checkpoint (alone — always qualify as "wave gate")

**Finding**:
One assertion a review agent made about the code, carrying a severity (critical or advisory), an optional file/line, and a derived id. The unit a **Refutation Panel** votes on. Ids are derived from (agent, ordinal), never agent-chosen — an agent-chosen id collides across runs and reviewers, and a k-of-n vote needs an item two verifiers can agree they are discussing. A finding a reviewer merely emitted is a *draft finding*; it becomes a finding when attribution gives it identity.
_Avoid_: Issue, comment, violation, remark

**Refutation Panel**:
The wave gate's adjudication step. N verifiers, each committed to one **Lens**, each covering ALL of the wave's critical **Findings**, try to REFUTE them. A finding survives unless a strict majority refutes it — ties favour keeping it, because a false positive costs a cycle while a false negative ships a bug.
_Avoid_: Review panel (ambiguous with the reviewers themselves), jury, second opinion

**Refuted Finding**:
A finding a **Refutation Panel** killed, recorded with the lenses and reasoning that killed it. Moved out of the active set, never deleted — a wrong refutation is a shipped bug, and a silently dropped critical is indistinguishable from one that was never found.
_Avoid_: Dismissed finding, false positive, resolved

**Resolved Finding**:
A Finding that held before implementation changed and that every expected review Agent explicitly verified as fixed against one immutable Review Packet. Retained with Review Generation, packet/head identity, and all assessment reasons; never stored as a Refuted Finding.
_Avoid_: Refuted finding, dismissed finding, false positive

**Review Generation**:
A Task's monotonic implementation revision for review purposes. Any implementation byte change increments it and invalidates an in-progress Review Run, preventing late evidence for older bytes from mutating current review state.
_Avoid_: Review round, retry count, packet version

**Review Run**:
A packet-bound collection of evidence from the exact expected reviewer roster for one Task and Review Generation. It snapshots all active Finding IDs; every reviewer must assess each prior ID exactly once before atomic finalization can resolve old Findings or activate new ones.
_Avoid_: Review Generation, Refutation Panel, reviewer batch (without the binding)

**Subject Digest**:
The digest of everything a Task's Wave reviewer packets present except its Findings: protocol, roster, description, plan context, Requirement trace, files, Review Generation, proof, test result, owner map, contract surface and the reviewed bytes. A Review Run records it; its acceptance seals it with the Finding IDs it left, active and refuted. Of the plan document it covers the path; the plan's path and the digest of its bytes are sealed beside it. An accepted review carries into another run only while both are unchanged (ADR-0091).
_Avoid_: Packet digest (one request's context), workspace head (the bytes alone), authority digest (the whole Wave's snapshot)

**Successor Carry**:
A fresh Wave Gate start carrying, without reissuing, the whole-roster acceptance of each Task whose Subject Digest and plan are unchanged since the retired run it succeeds (abandoned, or completed and reopened) accepted it. It rests on a protected retired-run record; `--fresh-review` turns it off. A restart's carry of the same evidence is Carried Review Evidence (ADR-0089).
_Avoid_: Re-review skip, cached review, review reuse

**Review Basis**:
The accepted review a Task's re-review is judged against: its current-protocol acceptance, or, once a reopening cleared that, the copy the reopening kept (`review_basis`). The next Wave Gate compares the Task's current bytes and context with the basis run's frozen packet to choose its reviewers (ADR-0094). It narrows them only while the plan it was sealed to is the current plan, and a narrowing holds only for the files it was decided over. A legacy acceptance is no basis.
_Avoid_: Baseline (the implementation proof's pre-attempt bytes), previous review

**Change Class**:
What changed in a reviewed Task since its Review Basis: comment-only, doc-only, test-only or code, per file; or a scope or context change. It decides a re-review's roster: comment or doc gives `comment-analyzer`, test gives `code-reviewer` and `pr-test-analyzer`, anything else the full roster, and the owners of the issued prior Findings are always added. Anything the classifier cannot read with certainty is code (ADR-0094). A file's class is the one the Reviewed Scope Class reads (ADR-0114), so a first review and a re-review class the same file the same way.
_Avoid_: Diff type, change kind

**Review Packet**:
A canonical immutable snapshot binding one Task to its base and head revisions, exact path scope, diffs, postimages, plan context and Proof Obligations. The sole review scope; an empty scope fails rather than broadening to the Wave. Its hashes prove integrity; its registration in protected Task state at publication proves the engine issued it.
_Avoid_: File list, live diff, review context, fallback scope, self-authenticating recovery packet; for its registration: packet hash, packet signature, inferred provenance

**Context Packet**:
A content-addressed immutable collection of fixed and variable byte sections published before an Agent request. Children read it instead of relying on a parent model to reconstruct scope and protocol prose.
_Avoid_: Prompt blob, context string, temporary instructions

**Wire Contract**:
The exact machine-readable output a review Agent must emit, fixed by the protocol version its request was issued under. Generated and stamped into each reviewer's definition, never hand-edited.
_Avoid_: Output format, response template, Machine Summary (one section of the first protocol version, not the contract)

**Lens**:
A single committed perspective an agent argues from, assigned rather than chosen, so a panel's diversity is structural instead of hoped for. Deliberately two disjoint vocabularies — see Flagged Ambiguities.
_Avoid_: Angle, viewpoint, role, persona

**Standalone Review Run**:
An immutable review-and-adjudication record outside the wave lifecycle. It binds an exact file scope to the complete expected reviewer transcript set, identified Findings, optional Refutation Panel outcomes, and one finalized remediation input. It never reads or writes the State File.
_Avoid_: Synthetic Task, fake Wave, ad-hoc review output

**Plan Design Review**:
The review of a **Plan**'s design before Tasks are cut from it: a **Standalone Review Run** scoped to exactly the Plan. A gate on decompose, not a Phase: the decompose spawn asks it, and first TaskGraph population asks it again. Acceptance is bound to the reviewed bytes, so any later edit closes the gate until a fresh review is accepted.
_Avoid_: Plan review (plan alignment is also one), design phase, plan-design phase, architecture review (that is the `architecture` Standalone Review kind), plan approval

### Proof

**Proof Obligation**:
An engine-authored requirement a Task must discharge before its status can become implemented: completion, required regression tests, required new tests, test-first evidence where owed, and declared artifacts changed (a contract Task may instead hold a present frozen file of its contract unchanged, for the Acceptance Freeze to judge; a member of a coupled file set, a package manifest and the lockfiles beside it, may stay unchanged when another member of the same set the Task declares changed). A **Distill Task** owes completion and preserved behaviour instead.
_Avoid_: Checklist item, self-report, completion claim

**Verification Manifest**:
The operator-owned `.loom/verification-manifest.json`: the fixed Wave completion commands and optional settings (acceptance runner, affected runner, test-file suffixes, further **Toolchains**, test support roots, distill-pass and Task-mutation-check switches). Population freezes it, so no Agent can supply command authority; an absent file freezes the engine default of reserved checks only.
_Avoid_: Test script, model command, shell command, CI config; for its settings: related-tests command, affected script, distill flag, skip-distill, simplifier toggle, mutation flag, skip-mutation

**Test Support File**:
A file a **Task** declares that no frozen test-file suffix calls a test, under a frozen test support root: a Java file under src/test/java when a suffix ends in `.java`, or a file beneath a directory the operator declares in `testSupportRoots`. A fixture, builder, harness or test resource. It is neither a test file nor an implementation file: no run must execute it, a write to it is never an implementation write, it is never distilled, and a scoped reopening lists it in neither of its file lists (ADR-0111, ADR-0152).
_Avoid_: fixture file (alone — the class is decided by the frozen roots, not by a name), helper test, test helper implementation file

**First Implementation Write**:
The point in an attempt epoch where its implementation begins: the earlier of the first ledger FileWrite to one of the **Task**'s implementation files (a file-tool write, or a Bash redirect target) and the first admitted engine run whose Run Scope shows an implementation file at bytes that neither the attempt baseline nor the proof baseline holds. The engine run covers writes the ledger never saw, such as a script, `sed -i` or a formatter. A run at or after that point comes after the write. The red-then-green order and the **Green Baseline** are both judged against it (ADR-0154).
_Avoid_: first edit, first Edit call (a write is not only a tool call), implementation start

**Change Gate**:
The engine's implementation checks over any diff, with no **TaskGraph**: lint, typecheck, affected tests, mutation and, for a declared fix, proof that a changed test fails without it. Each step passed, failed, was not owed or was undecided, and undecided is never a pass. It leaves a receipt bound to the base and the exact bytes judged (ADR-0162). A remediation installs only bytes that have one (ADR-0163), and CI runs the gate on every pull request (ADR-0165).
_Avoid_: pre-commit check, PR gate, diff check, quality gate; it is not the **Wave Gate**, which completes a Wave

**Open Stop Checks**:
The stop checks an attempt's last stop let through without an answer: each one undecided, with its reason, or failed. Kept beside the attempt with the number of its held stops, not in the TaskGraph, and shown by status until they are answered or the **Wave Gate** completes the Task. They block nothing and are never completion evidence (ADR-0171).
_Avoid_: skipped checks, pending checks, failed-open list; not **Proof Obligations**, which settlement judges

**Distill Task**:
The one engine-added **Task** a **Wave** may carry: a fresh Agent applies the `distill` Skill to the files the Wave's other Tasks implemented, after they settle and before the **Wave Gate**. It has no Requirement trace, is exempt from Wave review, and may legitimately change nothing. It fails when its own runs show that the code it started from was red: that is the Wave's fault, so the Task whose code is wrong is reopened (ADR-0177).
_Avoid_: Distill phase, simplification Task, cleanup Task, refactor Task, distill step (it is a Task with its own attempt, not a step of another Task)

**Owner Verification**:
The Wave Gate check that an owned plan invariant has one implementation: its matrix test reaches the owner module and every sibling entry point, and every mutant of the owner's changed lines is killed.
_Avoid_: Mutation testing (alone — it is one half), owner check (informal)

**Green Baseline**:
What a refactor-scoped **Task** (`--needs refactor`) owes in place of the red-then-green order: a trusted run of its test files that exits 0, each file collected, running at least one testcase and failing none, over the implementation as it stood before the attempt changed it, recorded before the attempt's first write to an implementation file. A change that turns a red suite green changed behaviour, so it is no refactor.
_Avoid_: green-first, pre-green, baseline run (alone — the reopen baseline is the bytes a reopened Task's attempts are measured from, not a run)

**Reopen Scope**:
What a Task reopening says the **Finding** needs: a full re-implementation (the default), tests only (`reopen-task --needs tests`), comments only (`--needs comments`), or a refactor (`--needs refactor`). A tests-only **Task**'s **Proof Obligations** are a changed test file, no changed implementation file and passing tests; a comments-only **Task**'s are implementation changes that touch only comments since its **Review Basis** and passing tests; a refactor **Task**'s are a **Green Baseline**, a changed implementation file and passing tests. None owes a red-then-green order; the scope ends when its attempts settle `implemented` or escalate, and an escalation leaves a full re-implementation. A pending full reopening, or a scoped one whose scope ended by escalation, can be re-scoped to comments only or to a refactor (`rescope-reopening`), and a scope still in force can be widened to a full re-implementation (`rescope-reopening --needs implementation`), which ends it without spending an attempt.
_Avoid_: test-only mode, needs flag, light reopen

### Requirements and contracts

**Requirement**:
One identified **Spec** entry that work is traced to: a Functional Requirement (`FR-NNN`) or an Acceptance Scenario (`AS-NNN`). An Out-of-Scope entry (`OOS-NNN`) names what is excluded.
_Avoid_: Anchor (the stored field name), story, ticket

**Claimant**:
A Task that claims to complete a **Requirement**; where an **Acceptance Contract** covers it, the Task that must turn the frozen testcases green.
_Avoid_: Owner (that is the module holding an invariant), implementer, assignee

**Spec Index**:
A deterministic projection of one **Spec** into its Requirement, Out-of-Scope and glossary entries, each with a content hash. Derived input, never a second source of truth; population records which Spec bytes it observed as provenance only.
_Avoid_: TaskGraph, specification database, LLM requirement summary; for the recorded observation: cached Spec Index, current Spec verdict, settlement authority

**Acceptance Contract**:
A plan's `CT-N` declaration made executable: a declarations-only types file (or none, with a reason) and dedicated acceptance test files, written before any implementation and frozen once observed failing. Each testcase is named after the Requirement it decides; that name prefix is the only attribution.
_Avoid_: Contract (alone — collides with **Wire Contract** and the orchestration contract), spec test, golden test

**Late Contract**:
An **Acceptance Contract** that two or more **Waves** build toward before the first **Wave Gate** that can require one of its tests. A decomposition states a reason for each in `late_contracts`, and is refused without it (ADR-0227).
_Avoid_: Untested contract, unjudged contract

**Skeleton**:
An engine-written file at a not-yet-existing path a plan binds to an **Acceptance Contract**, declaring each bound export with its frozen type and a body that throws unimplemented. Completion refuses a bound export that is deleted, renamed, retyped or still unimplemented. A "contract stub" is the Skeleton written when the contract's own Task stops.
_Avoid_: Stub (alone), scaffold, template, hand-written stub

### Architecture

**Functional Core**:
Pure business logic with no I/O. Takes data in, returns data out. Unit testable without mocks.
_Avoid_: Domain layer (too vague), business logic layer

**Imperative Shell**:
Thin orchestration layer that handles I/O (DB, network, filesystem) and calls the **Functional Core**.
_Avoid_: Service layer, infrastructure layer, use case layer

**Shell Orchestrator**:
A function or class in the **Imperative Shell** that coordinates one operation: load via **Port** → call the pure core → persist via **Port**. Contains no business logic.
_Avoid_: Service, UseCase, Handler (for this concept), Manager

**Port**:
A narrow interface owned by the domain for one real I/O collaborator. Adapters implement it; tests substitute a fake.
_Avoid_: Interface (too generic), abstraction, wrapper

**Bounded Context**:
A DDD boundary enclosing one consistent domain model and its own **Ubiquitous Language**. In this repository each context's terms are in the file [CONTEXT-MAP.md](CONTEXT-MAP.md) lists for it.
_Avoid_: Module, service, package (unless referring to code packaging)

**Ubiquitous Language**:
The shared vocabulary of developers and domain experts within a **Bounded Context**, used in code, docs and conversation.
_Avoid_: Glossary (it is the living language of the system, not a list)

**Aggregate**:
An immutable data cluster (root entity plus value objects) treated as one consistency unit. Command functions in the **Functional Core** take an aggregate and return a new one plus **Domain Events**.
_Avoid_: Entity group, object graph, mutable domain object

**Value Object**:
An immutable domain concept defined entirely by its attributes, with no identity. Its invariants hold from construction.
_Avoid_: DTO (DTOs carry no invariants), data class (too implementation-specific)

**Either**:
A sum type of success (`Right`) or failure (`Left`), the **Functional Core**'s error channel: it returns failures, never throws them.
_Avoid_: Result (acceptable in Rust and TypeScript), Optional (different semantics)

**Domain Event**:
An immutable fact, named in the past tense, that a pure command function returns beside the new state. The **Imperative Shell** publishes it.
_Avoid_: Message, notification, callback

## Relationships

- A **Phase** produces one or more artifacts consumed by subsequent **Phases**
- A **Spec** contains **Requirements** and **Clarification Markers**
- A **Plan** is decomposed into **Tasks** grouped into **Waves**
- An **Agent** executes exactly one **Task** or one **Phase**; a **Skill** is loaded into an **Agent**
- A **TaskGraph** has exactly one **State File** and one frozen **Verification Manifest**
- A registered program run has exactly one **Run Directory**
- A **Wave** holds one or more authored **Tasks** and at most one **Distill Task**
- A **Wave Gate** validates all **Tasks** in a **Wave** before the next **Wave** begins
- A **Task** has one or more **Implementation Attempts**; each ends in exactly one **Settlement**
- An Agent run has one **Epoch**; its **Evidence Ledger** records belong to no other
- A **Task** becomes implemented only when all its **Proof Obligations** are discharged
- A **Review Run** binds one **Review Packet** to one **Review Generation** and the expected review Agents
- A review **Agent** emits zero or more **Findings** under one **Wire Contract**
- A **Refutation Panel** has N verifiers with one **Lens** each; each covers every critical **Finding**
- A **Finding** is active, a **Refuted Finding** or a **Resolved Finding**; it is never deleted
- A **Standalone Review Run** uses the same **Refutation Panel** without a **Task** or the **State File**
- A **Plan** has at most one accepted **Plan Design Review**
- A **Spec** projects to exactly one **Spec Index**
- A **Requirement** is completed in exactly one **Wave**; each **Task** claiming it is a **Claimant**
- An **Acceptance Contract** covers one or more **Requirements** and yields one **Skeleton** per bound file
- An **Aggregate** is immutable data; command functions in the **Functional Core** produce new instances and return **Domain Events**
- A **Shell Orchestrator** loads via a **Port**, calls the **Functional Core** and persists via a **Port**; the **Imperative Shell** publishes the **Domain Events**

## Example Dialogue

> **Dev:** "The Wave Gate is blocked on a critical **Finding**: the reviewer says my handler fails AS-004. I think the reviewer is wrong, so I'll dismiss it."
> **Domain expert:** "Nobody dismisses a **Finding**. The **Refutation Panel** tries to refute it. If a strict majority of its verifiers does, it becomes a **Refuted Finding** and stays on record. If it survives, you fix the code."

> **Dev:** "It survived. The quickest fix is to relax the AS-004 acceptance test."
> **Domain expert:** "That test belongs to the **Acceptance Contract** and is frozen; your **Task** may not write it. Fix the handler. That raises the Task's **Review Generation**, and the Finding becomes a **Resolved Finding** only when every reviewer in the new **Review Run** verifies the fix."

## Flagged Ambiguities

- "gate" was used alone to mean both the wave gate concept and the approach gate in the architecture interview — resolved: "wave gate" for quality checkpoints, "approach gate" for the architecture phase's option-selection step.
- "template" was used for both prompt templates (commands/templates/) and project scaffolding — resolved: always "prompt template" for the former; loom does not do project scaffolding.
- "plan" was used to mean both the architecture plan document and the overall orchestration plan — resolved: "plan" always means the Phase 3 architecture document; the overall orchestration is "the loom flow" or "orchestration."
- "lens" names two disjoint closed vocabularies with nothing in common but the idea of a committed single perspective: the five DESIGN lenses of `/loom --panel` (`simplicity-first`, `type-driven-fp`, `risk-security-first`, `performance-first`, `codebase-conventionist` — `PANEL_LENSES`, `references/panel-lenses.md`) and the five REFUTATION lenses of the wave gate's panel (`reproduction`, `intent`, `blast-radius`, `security`, `test-coverage` — `REVIEW_LENSES`, `references/review-lenses.md`). Resolved: say "design lens" or "refutation lens" wherever both panels are in scope; bare "lens" is fine inside one panel's own documentation, where only one vocabulary exists. They are deliberately NOT unified — a designer's lens shapes what it builds, a verifier's shapes what it tries to disprove.
- "panel" alone is ambiguous between the two — resolved: "architecture panel" (`/loom --panel`) and "refutation panel" (wave gate Step 3.5). The shared machinery they both instantiate is "the panel kernel."
- "machine" names two unrelated things: the **Lifecycle Machine** (a plan's `LC-N` domain lifecycle, in `engine/src/core/`) and the **Guarded Skill Machine** (a per-agent-type phase gate, defined in `machines/` and implemented in `engine/src/machine/`). The directory names are the trap — `core/*-machine.ts` is the first, `machine/` is the second. Resolved: always say "Lifecycle Machine" or "Guarded Skill Machine" when both could be meant; bare "machine" is fine inside one of the two subsystems' own documentation. They share no types and no code.
- "contract" names three things: the plan's **Acceptance Contract** (`CT-N`, `core/acceptance-contract/`), the **Wire Contract** a review Agent emits, and the orchestration shared kernel (`core/orchestration-contract/`). Resolved: say "Acceptance Contract" (or "plan contract") for `CT-N`; never bare "contract" where another could be meant.
