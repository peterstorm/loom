# Implementation proof

How a Task's implementation is attempted, observed, proved and settled. Core terms (Implementation Attempt, Settlement, Evidence Ledger, Epoch, Proof Obligation, Verification Manifest, Distill Task, …) are in the root [CONTEXT.md](../../../CONTEXT.md).

## Language

### Attempts and settlement

**Implementation Window**:
An execute Wave with no live Wave Gate: before its gate starts, or after an abandoned run that names no successor. Within it one classification decides which Tasks are active, reclaimable, escalated or dispatchable; a Task under a **Dispatch Hold** is not dispatchable yet.
_Avoid_: Unstarted Wave (alone), pre-gate state

**Dispatch Hold**:
Why an outstanding Task is owed no dispatch yet although its lineage could derive one: a **Distill Task** waits for every other Task of its Wave, and a Task waits for the Tasks of its own Wave it depends on until they settle (a legacy **Forward Fix** audit counts as such a dependency). One rule, asked by status, registration and the brief alike.
_Avoid_: Block (a Wave Gate's veto), dependency (an earlier-Wave edge), withheld dispatch (alone)

**Implementation Binding**:
On Claude Code, the exact link between one running implementation Agent and the Implementation Attempt its own trusted first prompt names: pending (its prompt is not yet readable), bound, or refused. Only bound admits writes, and it is never inferred from which reservations are pending. Pi binds at spawn through Write Grants and has none.
_Avoid_: Write grant (Pi's mechanism), reservation guess, roster role

**Agent Liveness**:
What the engine can prove of one agent, judged from its own harness's evidence: live (its host process runs, or its transcript is still being written), gone with its reason (never started, aborted, stopped, interrupted, host exited, silent), or unknown with what it lacks. An agent of no recognised harness is unknown until its whole session has been measured silent for an hour. A session heartbeat that cannot be read is never taken for silence, so such an agent stays unknown until the file is repaired (ADR-0123).
_Avoid_: Roster presence, active flag, Claude-id check

**Reservation Liveness**:
Whether the agent serving one held implementation reservation is live, gone or unknown. A claimed reservation (an **Implementation Binding** names its agent) is exactly as live as its claimant. An unclaimed one waits out its 10-minute start window, then is held while any implementer that may be serving it is not proven gone, or while a roster or sidecar of the graph cannot be judged (**Unjudgeable Evidence**). It is never reclaimed by age alone, and every judgment of one dispatch is made at the instant its observation was taken (ADR-0123).
_Avoid_: Reservation grace, TTL, stale reservation, lease expiry

**Unjudgeable Evidence**:
A roster or Implementation Binding sidecar of the graph that exists but cannot be judged: an unreadable roster, one named by no valid session, a sidecar whose file name keys no agent. It is carried as itself with its file and error, never as an agent, and holds every unclaimed reservation and the graph's quiescence until it is repaired or removed; no clock releases it (ADR-0123).
_Avoid_: Unjudgeable roster agent, sentinel entry

**Reclaim Reason**:
Why a reservation was released without its agent's settled SubagentStop: `unclaimed` or `agent-<reason>` for a claimant proven gone (for example agent-aborted or agent-host-exited), the only reasons Reservation Liveness can judge, or `spawn-withdrawn` for a spawn its own harness rolled back before launch, which no judgment produces. The infrastructure-blocked receipt records it as a failure kind, and `helper retro-facts` tallies it per Wave; a receipt from before ADR-0123 reads as `unrecorded`.
_Avoid_: Stale reason, reclaim cause (alone)

**Predecessor Output**:
What one completed direct dependency produced, as the dependent Task's brief shows it: its description, its Requirement Completion Claims, the files it changed and the declared files it left unchanged. Derived only from protected Task state, never from an Agent's summary.
_Avoid_: Task summary, handoff notes, dependency report

**Implementation Retry Context**:
The immutable prompt appendix derived from one first-attempt settlement that required a retry, binding the Task, the second attempt, the predecessor receipt and the failure kinds. An infrastructure failure mints none; a second semantic failure escalates instead.
_Avoid_: Failure reason, retry prompt, retry count, attempt token

**Implementation Completion Oracle**:
The pure aggregate command that combines attempt authority, the normalized observation, Proof Obligations, Verification Policy and the attempt's **Byte Scope Outcome** into exactly one transition: implemented, retry required, escalation required, infrastructure blocked, or ignored stale or duplicate evidence. Both harnesses adapt into it; neither is a separate completion authority.
_Avoid_: SubagentStop hook, Wave Gate check, test runner, completion service
_Mechanics_: One transition applier consumes its output, appends the settlement receipt, releases only matching authority, and invalidates review, spec-check and Wave state atomically.

**Implementation Settlement Receipt**:
The immutable, self-digested audit record of one Implementation Attempt's transition. Retry and escalation receipts consume the semantic attempt; implemented and infrastructure-blocked receipts do not.
_Avoid_: Rollback receipt, cleanup log, retry counter
_Mechanics_: Receipt identity makes duplicate delivery idempotent; matching the exact active authority and reservation digest stops a late result from releasing a newer reservation.

**Problem Report**:
What the Agent of a live **Implementation Attempt** states that its Task may not repair: a bug, a file outside its list that must change, or a frozen acceptance test that is wrong. It is the Agent's word, never evidence: no Proof and no outcome reads it. Settlement keeps it in the TaskGraph, and it holds its Wave's gate until the operator gives it one answer: fixed, dismissed or filed (ADR-0178).
_Avoid_: Finding (a review Agent's assertion), Task Report, issue, escalation
_Mechanics_: Its id is derived from the Task, the attempt and the content. A later attempt that says the same again makes no second report while the first is open, dismissed or filed. After `fixed` it makes a new, open one: the fix did not hold.

**Task-local Byte Scope**:
The exact path set an attempt is judged on: the Task's declared paths plus those previously attributed to it. Changes there are the Task's; changes to a same-Wave sibling's paths are inert; a change to any other path is out-of-scope evidence against the attempt, whether or not the transcript mentions it.
_Avoid_: Repository dirty set, transcript file list, Task test command
_Mechanics_: Every settlement retires the attempt's boundary, so repository movement between attempts is never attributed to the Task; only an attempt that ends without settlement leaves its boundary for the next registration.

**Byte Scope Outcome**:
What the engine observed of one attempt's bytes against its **Task-local Byte Scope**: accepted, out-of-scope writes naming every offending path, or observation unavailable with its reason. The shell mints it in process and the **Implementation Completion Oracle** settles it as given: out-of-scope writes are a semantic failure, an unavailable observation is an infrastructure failure. It is never persisted; only its failure kind reaches the settlement receipt.
_Avoid_: Task suite, Task Completion Suite, task-byte-scope check

**Proof Boundary Observation**:
The immutable record of whether TaskGraph Population captured every Task's declared-artifact proof boundary from Git at one revision, or why it could not. Explanatory provenance, not settlement authority.
_Avoid_: Boundary flag, capture status, Git health

### Verification

**Verification Policy**:
A Task's explicit, independently modeled requirements for regression execution and new-test creation, including typed waiver reasons.
_Avoid_: Test flag, new-tests flag, test exemption

**New-Test Observation**:
How settlement decides the `new-tests` **Proof Obligation**: from the run where a run can answer (every testcase a trusted run executed from a test file the Task created is new; a modified test file is decided by its **Testcase Comparison**), otherwise from the test declarations the diff adds, with the reason no run could answer. A file a run decided is judged by the run alone. Either way the diff must add an assertion.
_Avoid_: New-test detector, annotation check, test count (alone)

**Baseline Arm**:
The second run `helper run-tests` makes of a test file it just passed, when the one executing Task declaring that file owes new tests and changed it since its `start_sha`: the same frozen runner over that file at its `start_sha` bytes, in an isolated worktree that differs from the workspace in that file only. Its counterpart is the current arm, the run that passed the file.
_Avoid_: Baseline run (alone — a Wave's baseline is another thing), rerun, old run

**Testcase Comparison**:
One modified test file's two arms as an engine-run TestRun fact records them: the revision the **Baseline Arm** ran and, per arm, the testcase identities the runner reported for the file with their outcomes, or why the arm yielded none. Settlement credits the testcases the current arm ran beyond the baseline arm's, up to how many more ran now than at the baseline, less baseline testcases enabled since; a rename, a shifted parameter index, an enabled test or a skipped test credits nothing. A fact whose comparisons cannot be read records them as unreadable, never as none.
_Avoid_: Testcase diff, identity ledger, test inventory

**Run Scope**:
What one engine test run observed of the bytes every live **Implementation Attempt** is judged on: `helper run-tests` snapshots each live attempt's scope (its declared files, the files its earlier attempts modified and its attempt-baseline artifacts: the one attempt scope the attesting Bash guard holds too) just before the runner starts and just after it exits, and the receipt and the engine-run origin of the TestRun fact carry the result. It is steady (both snapshots agree, so these are the bytes the run ran over), moved (named artifacts changed during the run; every other one is held at its bytes) or unobserved, with why (a snapshot failed, or a receipt or ledger line from before ADR-0127). A run shows an artifact's bytes only when that artifact held still, so a sibling's write to its own file during the run voids nothing of another Task's; an unobserved scope shows nothing, and the helper says why at the run. An attesting attempt counts a run only when it shows the whole attempt baseline, and an I6 red counts only when it shows each implementation file before this attempt's implementation. A change made and undone while the runner runs is invisible to it.
_Avoid_: Run snapshot, workspace digest, run baseline (the **Baseline Arm** is another thing)

**Attestation**:
An Implementation Attempt armed by `helper orchestration attest` to verify an implementation already judged, and to change nothing. It owes no red and no `new_tests`, and none of an earlier attempt's failure kinds. Its Edit and Write calls are refused, and so is any Bash command that may write, move, delete or restore a file of its scope; the exceptions are the bare engine test run and the bare Problem Report command. An attempt whose scope holds no file runs no command but that one. It counts only runs whose **Run Scope** shows its whole attempt baseline, and drift is the backstop.
_Avoid_: Re-verification, dry attempt, read-only attempt (a reviewer is that)

**Completion Check Result**:
One engine-observed deterministic check outcome carrying independent exit-code, timeout, signal, and report-production facts under an exact check identity and Task-or-Wave scope. Spawn failure is a separate arm, never disguised as a failed test.
_Avoid_: Test evidence, command output, exit status

**Completion Suite Result**:
A non-empty exact set of Completion Check Results bound to one quiescent Wave workspace. Missing, surplus, duplicate, stale, or wrong-scope results cannot settle completion.
_Avoid_: Test run, CI result, lint result

**Time-Limit Raise**:
The operator's recorded decision that one Wave check of the frozen Verification Manifest may run longer for the rest of the run: the limit before, the limit after and why. The last raise of a check is its limit in force; without one it is the manifest's.
_Avoid_: Manifest edit, timeout override, extension

**Project Verification Coverage**:
A read-only statement of which project checks are configured, independent of whether any passed. A Wave with only reserved checks may advance, but cannot claim that project verification passed.
_Avoid_: Test coverage, project-check pass, verification waiver, persisted coverage flag

**Test Report Read**:
The one read of a structured test report's bytes (`readTestReport`), from which every reader projects what it needs: the TestRun summary a TestRun fact carries (the declared count, every declared testcase with skipped ones included and per-file results, held to the executed count wherever that rule reads the report, so it never proves a test ran that did not); the executed count (only testcases that ran) a Completion Check Result's counts carry; and a JUnit report's testcases. The two counting rules accept different reports, so neither is derived from the other.
_Avoid_: Legacy parser, strict parser, report summary (alone — that is the TestRun summary projection)

**Class-Level Error**:
A JUnit testcase entry with no name that reports a failure: Surefire's record of a test class that failed outside any one test (a container that did not start, a `@BeforeAll`, a Spring context that did not load). It is attributed to its class, counts as a collection error, and is named with its exception. At the Wave Gate it is infrastructure, never a verdict on the Wave, so the suite reruns at the same workspace.
_Avoid_: Unnamed testcase, malformed testcase, setup failure (alone)

**Zero-Test Entry**:
A JUnit testcase entry named after its own class that reports no failure: Surefire's record of a class it ran and found no test in. It is neither a test nor a collection error, and no reader counts it as one.
_Avoid_: Empty test, collection error (it is not one)

### Test-first proof

**Red-Then-Green Obligation**:
The **Proof Obligation** that a Task show test-first work within one attempt's ledger facts, in order: a failing testcase in one of its test files, then the first write to one of its implementation files, then a passing run covering every one of its test files. Owed by a Task that requires new tests and is neither a claimant nor a Contract Task. It covers logged facts only: a write that mints no ledger event is a hole it cannot see. Under engine runs, the red is bound to bytes: it counts only when its **Run Scope** shows each implementation file at the attempt baseline or at the Task's proof baseline. A red staged over changed implementation bytes before the first implementation write does not count. A red after that write is never the qualifying red, so it is not bound: it is read as the order fault it is (red after the first implementation write).
_Avoid_: TDD check, test-first gate, red/green (alone)

**Red-Then-Green Progress**:
Where one attempt's ledger facts stand on the **Red-Then-Green Obligation** at their latest fact: red owed, implementation open (a red and no implementation write yet), order broken (the first implementation write came before every red), green owed, or shown; or no test files. The stop verdict is read from it, and so is the in-flight feedback, so the two cannot disagree. An order once broken stays broken for the rest of the attempt.
_Avoid_: TDD state, I6 status (alone), red-green phase

**Red-First Guard**:
The refusal of the write that would move an attempt's **Red-Then-Green Progress** from red owed to order broken: the attempt's first write to one of its implementation files while no qualifying red is recorded. It refuses only a write after which no continuation of the attempt shows the obligation, names the trusted run its TaskGraph's test-evidence policy counts, and on any input it cannot read admits the write and says why: stop stays the judge.
_Avoid_: TDD gate, test-first block, red check

**Test-File Classification**:
The frozen split of paths into test files and implementation files, made by file-name suffix only. Every declared path that is not a test file is an implementation file, fixtures and helpers included. Its presence in a TaskGraph is what makes the Red-Then-Green Obligation owed.
_Avoid_: Test glob, test pattern (alone), spec file

**Test-File Task**:
A Task every declared file of which the **Test-File Classification** calls a test file, and which writes no Acceptance Contract. It owns no implementation file, so it never owes the **Red-Then-Green Obligation**. It owes the tests-only Proof that a tests-only reopening owes: a changed test file and passing tests. This holds however it joined the TaskGraph.
_Avoid_: Test-only Task (a tests-only reopening is a different thing), test Task, tests Task

**Test Support File**:
A changed Java file under a test source root (src/test/java) that the **Test-File Classification** does not call a test file: a fixture, a builder, a harness. Only a classification that can call a `.java` file a test names one. The **Affected-Test Stop Check** never runs it as a target; it runs the test files that reach it, by Java's reach rule and through other support files, and runs nothing for one no test reaches.
_Avoid_: Test helper, fixture (alone), non-test test file

**Evidence Minting Rule**:
The one rule that turns a tool call into Evidence Ledger facts on both harnesses: each harness reduces its event to one normalized tool call, and a single pure extraction mints the facts from it.
_Avoid_: Recorder (alone), evidence hook

**Changed Files**:
A Task attempt's files as of its stop: the paths its Epoch's ledger recorded as written, without repeats, inside the repository and still existing. Files written with no ledger event are not among them.
_Avoid_: Diff, modified files, touched files

### Stop checks

**Affected-Test Stop Check**:
At every implementation Agent's stop, the engine runs the manifest's affected runner over the attempt's **Changed Files**, each **Test Support File** among them replaced by the tests that reach it, and over the test files the Task declares; a failing test of that run blocks the stop, a bounded number of times, so the same Agent keeps working. It fails open on every fault, is report-only on Pi, and is never completion evidence.
_Avoid_: Affected gate, regression check, test cadence

**Task Mutation Check**:
The check an implementation Agent runs on its own Task before it stops: it mutates the lines the Task changed, runs the affected runner against each mutant, and names every mutant the tests did not kill. A run whose every mutant only broke collection, ran no test, or made the runner exit as failed with no test failing is inconclusive, never clean. A missing, stale or surviving result blocks the stop on Claude Code, a bounded number of times. It fails open and is never completion evidence.
_Avoid_: Mutation gate, mutation testing (alone — **Owner Verification** also mutates), Task-level Owner Verification (that is the Wave Gate's, over an Invariant's owner)

**Task Mutation Record**:
What one **Task Mutation Check** run leaves: its result (no mutants, clean, survivors, inconclusive or unavailable; clean always names a kill) with a digest of the bytes it judged, so a record of other bytes is stale. One runtime file per Task, never in the TaskGraph.
_Avoid_: Mutation receipt, mutation proof (it proves nothing to settlement), mutation evidence
_Mechanics_: Keyed by Task, not by Agent, because the check cannot learn which Agent ran it.

**Task Owner Check**:
The Wave Gate's **Owner Verification**, run by an implementation Agent over the owned invariants its Task writes, before it stops: sibling coverage over the paths settled at the stop, then the gate's own mutation plan over the owner. Only the matrix test answers its findings, so it holds the stop, a bounded number of times, only for a Task that lists the matrix test, or for a missing or stale result. It fails open, is report-only on Pi, and is never completion evidence; the gate's check stays the control.
_Avoid_: Task-level Owner Verification (the verdicts are the gate's; the scope and the deadline are the Task's), owner gate, early gate

**Task Owner Record**:
What one **Task Owner Check** run leaves: the gate's verdict per owed invariant, or why it could not run, with a digest of the Task's base, its owed obligations and every family input, so a record of other bytes is stale. One runtime file per Task, beside the **Task Mutation Record**, never in the TaskGraph.
_Avoid_: Owner receipt, owner proof

**Stop-Check Plan**:
The read-only view of what the acceptance and affected-test stop checks would do at one Task's stop: the same pure plan both live checks decide from. It runs nothing.
_Avoid_: Dry run, stop-check preview, acceptance dry run

### Distill and reopening

**Task Role**:
What a **Task** is in its TaskGraph: authored (the decompose roster wrote it) or distill (a **Distill Task**). Every rule that differs between the two is one field of the role's policy. Derived, never stored.
_Avoid_: Task kind, Task type (the Agent's kind is a different thing), distill flag

**Distill Scope**:
A **Distill Task**'s file list, and the only files the pass may edit: the implementation files its Wave's authored Tasks list, other than Contract Tasks' and ADR Tasks', minus every Acceptance Contract's frozen paths. It never holds a test file, so the pass cannot weaken the tests that judge it.
_Avoid_: Wave diff, distill file list (alone), **Changed Files** (those are one attempt's ledger writes)

**Task Reopening**:
The operator-only operation that returns an implemented Task of the active Wave to pending at a new Review Generation, so a Wave Gate Finding on it can be fixed. The Wave's settled **Distill Task** returns with it.
_Avoid_: Re-dispatch (alone), reset, force re-populate

**Added Task**:
A Task the operator appends to the active Wave after population (`add-task`), recorded as a `task-added` plan edit. Its order against the Wave's other Tasks is ordinary dependency data: the Tasks it waits for, and the pending Tasks that wait for it. A path a completed Wave sealed joins it only when named as sealed. The fallback for a judgement the decompose-time **Judged Path** rule did not see, and for any Task the plan missed. Completed Waves stay untouched.
_Avoid_: Forward Fix (the retired operation it replaced), remediation (that is escalation remediation or a review-and-fix run), reopening a completed Wave, hotfix

**Task Withdrawal**:
The operator-only operation that removes an **Added Task** that was never dispatched, with every dependency edge to it. The withdrawn Task id is never minted again.
_Avoid_: Deleting a Task, undo, retract

**Forward Fix** (retired):
The operation **Added Task** replaced (ADR-0086): it appended a fix Task only for a held Task whose attempt had failed, and held that Task by a rule of its own. A State File written before then still carries its audits, read as same-Wave dependencies.
_Avoid_: using it for new work

## Relationships

- An **Implementation Attempt** is settled only by the **Implementation Completion Oracle**, leaving exactly one **Implementation Settlement Receipt**
- An **Implementation Attempt** makes zero or more **Problem Reports**; each has at most one answer, and none changes its settlement
- A first-attempt semantic failure yields exactly one **Implementation Retry Context**
- An implementation Agent on Claude Code has at most one **Implementation Binding**
- A dependent Task's brief shows one **Predecessor Output** per direct dependency
- A Task has exactly one **Verification Policy** and exactly one **Task Role**
- A **Completion Suite Result** holds one or more **Completion Check Results**
- An **Implementation Attempt** is settled on exactly one **Byte Scope Outcome**; a Task has no completion suite
- A TaskGraph has at most one **Test-File Classification**
- The **Red-First Guard** and the stop verdict read one **Red-Then-Green Progress**; the guard refuses no write after which the obligation could still be shown
- A **Test Support File** is never a test file, and the **Affected-Test Stop Check** never hands one to the runner while its reach is resolved
- A **Class-Level Error** is always a collection error; a **Zero-Test Entry** never is
- A **Testcase Comparison** exists only on an engine-run TestRun, one per file whose **Baseline Arm** ran; settlement runs no test to make one
- A **Run Scope** exists only on an engine-run TestRun, which always carries one (unobserved when the run or its ledger line predates Run Scopes); an agent's own TestRun has none and shows no bytes, so it never satisfies an **Attestation** or an I6 red under engine runs
- The **Evidence Minting Rule** is the only source of Evidence Ledger facts on either harness
- **Changed Files** feed only the **Affected-Test Stop Check** and the **Stop-Check Plan**
- A Task has at most one **Task Mutation Record** and at most one **Task Owner Record**
- No stop check can satisfy or fail a Proof Obligation
- A **Distill Task** has exactly one **Distill Scope**
- An **Added Task** is one Task of the active Wave; each Task that waits for it is under a **Dispatch Hold** until it settles
