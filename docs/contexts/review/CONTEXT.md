# Review

How Loom reviews code and plans. Core terms (Finding, Refutation Panel, Review Run, Review Packet, Wire Contract, Standalone Review Run, …) are in the root [CONTEXT.md](../../../CONTEXT.md).

## Language

### Reviewer protocol

**Issued Reviewer Protocol**:
The nominal authority joining independent registration, published request and Context Packet to reviewer admission. Current packets freeze exact reviewer schema and impact rubric bytes; genuine v1 issuance retains its original contract without inventing a retrospectively frozen rubric. The issued descriptor's version selects the decoder: v6 for a standalone review or a Wave Gate registered since ADR-0182, and for one registered before it the version it was registered under (v2 for a standalone review; v2, v4 or v5 for a Wave Gate). No Wave version since v4 carries a Review Packet ID or Review Generation, because the issued subject binds both; since v5 a Wave request's schema is built from its own prior Finding IDs. Output shape and caller version hints never select the decoder.
_Avoid_: Payload version authority, decoder fallback, current prompt

**Finding Basis**:
A reviewer's structured evidence or execution trace, violated contract, consequence and evidence limits, truth confidence, and severity rationale accompanying one claim. Required for a critical since protocol v2; optional but complete for an advisory, which requires a concise reason. Under v6 its evidence and contract references are **Citations**; under earlier versions they are free text. These six critical fields (claim plus five basis fields) are semantic assertions, not engine-proven truth, impact, reachability, execution, or test adequacy.
_Avoid_: Proof of defect, impact score, execution receipt

**Citation**:
A typed value in which a v6 reviewer names a place or a rule: a line, an absent file, removed code, a file outside the scope, a document's section, a specification ID, or an unanchored source. The engine checks it against what the request was issued, and one that does not hold refuses the whole payload (ADR-0182). For a file in the frozen scope, or an ID when the request was issued a list, an admitted one proves that the place or the ID exists (or that the file is absent, or that the quoted text is not in the file now, which does not show it was ever there), never that it shows what the reviewer says. A file or document outside the scope, an ID without an issued list and an unanchored source are checked by form only.
_Avoid_: Reference (the field that holds one), proof, weighted evidence

**Reviewer Protocol Failure**:
Unusable reviewer evidence under its Issued Reviewer Protocol, consuming only existing bounded evidence-retry authority and creating no v2 product Finding or Defect-Family repair obligation. Infrastructure observation failure instead remains unavailable at the same semantic attempt.
_Avoid_: Synthetic critical, advisory downgrade, clean review

**Documented Wire Example**:
A fenced example of an input Loom parses, shown in a prompt or operations doc under a marker line naming its shape, and run by the test suite through that shape's production parser. The stamped **Wire Contract** regions are generated, not Documented Wire Examples.
_Avoid_: Sample payload, snippet, schema example (a hint written as a literal value is a defect: a value the reader replaces is a `<…>` placeholder)

### Wave review

**Prior Assessment Ledger**:
One Wave reviewer's verdict on every prior Finding its Review Run issued it. The reviewer may answer the IDs in any order; the engine stores the ledger in issued order. It binds only the reviewer's own answers: an omitted, unissued or repeated ID refuses the payload on every attempt, and the engine never fills a gap (ADR-0128). Since v5 the obligation is in the wire shape: `prior_findings` is keyed by the issued IDs and the request's schema requires each one. Under v6 each verdict also carries the Citations it rests on. A `not_assessed` entry exists only in evidence an engine before ADR-0128 stored.
_Avoid_: Prior echo, completed ledger (nothing completes it now), default verdict

**Prior-Unassessed Slot**:
A Wave reviewer slot whose final attempt still left an issued prior Finding without a verdict (`prior-unassessed`). It fails through the ordinary failed-slot path, so the Wave Gate cannot pass. Its Task keeps the failure typed (slot, reviewer, omitted Findings), and the Gate, status and resume show it with the exact `orchestration restart` that re-issues it. It never becomes a recorded verdict.
_Avoid_: Not-assessed vote, admitted omission, soft failure

**Wave Review Roster**:
The ordered reviewers one Wave **Task** is issued, derived per Task from protected state: the base five (code-reviewer, silent-failure-hunter, pr-test-analyzer, type-design-analyzer, comment-analyzer), less pr-test-analyzer when the Task's review scope holds only documents (its **Reviewed Scope Class**), plus architecture-tech-lead appended last when the Task's packets carry the Owner Map or the Task writes a Contract Surface. Order is slot authority. A **Distill Task** has no roster: it is explicitly exempt, never given an empty one.
_Avoid_: Reviewer list, "the five reviewers" (a Task under the architecture lens is issued architecture-tech-lead in addition to its roster: six, or five when its files are all documents; a documents Task without the lens has four), owner-mapped roster (the owner map is one of three reasons), empty roster (for the Distill Task's exemption)

**Reviewed Scope Class**:
What a Task's whole review scope (declared and modified files) holds: documents only, or behaviour, meaning some source or test file. One file classifier decides it: a test file by the frozen Test-File Classification, then a documentation file by suffix; anything else, config included, is source. The **Change Class** asks the same classifier. An empty scope holds behaviour. A documents Task's roster has no pr-test-analyzer, from its first review on (ADR-0114).
_Avoid_: Doc-only Task (a Task is documents-only by its files, never by its Agent), change kind (that is the **Change Class**)

**Git-Visible Leaf**:
A file or symlink Git can see at or below a repository path: a tracked entry (even one deleted from the worktree) or an untracked file the repository's own ignore rules do not ignore. Every engine observer of repository content enumerates leaves the same way, ignoring the operator's ambient and global Git configuration.
_Avoid_: Directory listing, file walk, pathspec match

**Reviewed Workspace Observation**:
The exact bytes one Task's review scope held when a Wave review was prepared, with their content digest. Only the reviewed-workspace core mints one; a value rebuilt around its constructor is refused rather than re-hashed.
_Avoid_: Workspace snapshot (alias), file dump, worktree state

**Carried Review Evidence**:
An accepted Wave reviewer slot that a restart carries into its replacement Wave Gate run by reference instead of reissuing it (ADR-0089). The slot keeps the slot, request and context identity of the run that issued it, and names that run, its authority digest and its Review Packet as its origin. A Task whose whole roster was accepted is not reissued at all, and its acceptance stays the one its own run recorded. Evidence carries only along the recorded restart lineage (the unbroken chain of carrying restarts that led to the run, oldest first), only under the same reviewer protocol, and only while the Review Generation, reviewed workspace, prior Findings and roster are unchanged. Spec-check is never carried.
_Avoid_: Inherited origin (a standalone successor's Finding lineage, which a later review assesses again), reused review, copied transcript, re-minted slot

**Slot Restart**:
A fresh slot an operator gives an exhausted reviewer or verifier of a standalone review, in the same run (ADR-0204). It asks the same work on the same bytes, has its own two attempts, and takes the exhausted slot's place in the roster. The run records each one, and its result names the slot and how often it was restarted.
_Avoid_: Third attempt (attempt 2 stays final in every slot), carried evidence (a Wave Gate restart, into another run), re-run

### Panels and programs

**Candidate**:
One architectural design produced by one designer through one **Lens** during `/loom --panel`. Judges rank Candidates against derived criteria; the user selects a Candidate as the base for the **Plan**, and may reject the ranking recommendation.
_Avoid_: Option, proposal, variant

**Verdict**:
One agent's complete judgment on one criterion or lens, covering every item exactly once. The unit both panels validate at the boundary; a verdict that skips or invents an item is rejected outright rather than counted as a weaker vote.
_Avoid_: Score, vote (alone), opinion

**Panel Program**:
The executable event-sourced dispatch policy for an architecture panel or Refutation Panel. Emits exact spawn batches, LLM Profiles, retry actions, engine operations, and terminal outcomes; Markdown explains execution but does not own ordering.
_Avoid_: Runbook sequence, workflow DSL, panel prompt

**Orchestration Façade**:
The single parent-facing engine interface for status and for every registered program (Standalone Review Run, standalone disposition, Wave Gate, remediation, security verification); the Refutation Panel runs inside the first and the third. The architecture panel is not a registered program: its parent replays the Panel Program through `helper panel-program architecture`. At its boundary it returns only a spawn batch, await-user, blocked or done.
_Avoid_: Helper collection, workflow script, shell runbook

**Effect Receipt**:
A typed durable record that an authorized orchestration side effect completed. Resume reconciles a matching receipt instead of executing the effect again.
_Avoid_: Log line, success flag, checkpoint

### Standalone lineage

**Finding Origin**:
The immutable identity of one originally attributed Finding: its originating Standalone Review Run, issued request, accepted transcript and original result publication. A bare Finding id is only local identity; a successor review preserves the original assertion, severity, location and evidence rather than reminting it.
_Avoid_: Similar claim, deduplicated Finding, global ordinal

**Advisory Disposition**:
The operator's typed decision on one advisory a Wave Gate issues (a Task's advisory Finding, a deferral routed to the Wave, or a HIGH line of its spec-check), recorded on the TaskGraph: `fixed`, `deferred` to a pending Task of a later Wave or `after-run`, or `dismissed`, each with a reason. Only `deferred` and `dismissed` close an advisory for approval; `fixed` is intent, and the advisory stays open until a reviewer resolves it. The latest record per advisory stands (ADR-0090, ADR-0131), until a reopening for that advisory ends its deferral or dismissal (ADR-0176).
_Avoid_: Triage note, resolved advisory, free-text target

**Inbound Deferral**:
An advisory an earlier Wave deferred to a Task of this Wave. It reaches the target Task's brief and reviewers, and the target Wave's gate issues it again: it closes only on a decision recorded in that Wave, never on `fixed`, because its source Task is never reviewed again.
_Avoid_: Carried advisory, operator note, `--note` ledger

**Decided Advisory**:
An advisory of a Task with a standing `deferred` or `dismissed` Advisory Disposition whose anchor (the Finding's lines, else its file, else the Task's reviewed set) still holds. It is not reissued to reviewers; every reviewer of the Task reads it, with its reason, in the packet's decided-advisories section, and a new Finding of the same Task, file and claim takes its decision.
_Avoid_: Suppressed finding, ignored advisory

**Standalone Disposition Record**:
An immutable, independently published record of the parent's policy decisions (accepted, deferred or dismissed, each with a reason) on every advisory of one completed Standalone Review result. The decisions are declared, not proven; a correction names the earlier revision instead of editing it. It is neither Refutation Panel authority nor repair evidence.
_Avoid_: Resolved Finding, policy proof, mutable triage ledger

**Standalone Successor Binding**:
What makes one Standalone Review Run the explicit successor of another: the authenticated predecessor result, its published disposition revision (or its honest historical absence), the conserved inventory of Finding Origins, and the successor's own frozen source and reviewer roster. Every current reviewer assesses every inherited origin once. An independent review or a same-Run recovery is not a successor.
_Avoid_: Latest review, same-name Run, review reuse, recoverable predecessor state

**Standalone Resolution Assessment**:
A source-bound semantic assessment resolving one prior Finding only when every current expected review Agent explicitly verifies its repair and identifies a relevant implementation change. Any disagreement, not-assessable or absent assessment prevents resolution. It is reviewer judgment, never engine proof, a Task Review Generation, or an automatic consequence of Repair-Checked.
_Avoid_: Refutation, declared repair, passing-check proof

**Standalone Assessment Roster**:
The engine's projection, issued to every successor reviewer, of what it may say about each inherited Finding Origin: in issued order, the origin reference, the original Finding, its standing (active or retired), every decision it may cite by exact reference and the verdicts admission accepts, plus the scoped paths a repair may name. Admission judges every Standalone Resolution Assessment against the same rows, so what a reviewer is told and what the engine accepts are one rule. It is reviewer guidance and an admission rule, never a decision about the Finding.
_Avoid_: Verdict hints, computed digests, reviewer-derived references

**Standalone Reopening Proposal**:
A successor reviewer's explicit challenge to one prior disposition, refutation or resolution, naming its Finding Origin and the changed conditions or new evidence. A critical proposal goes to a fresh Refutation Panel. It never rewrites the origin, promotes an advisory's severity or erases historical votes.
_Avoid_: Parent override, duplicate Finding, severity promotion

**Current Critical Coverage**:
A successor's engine-derived statement of whether every inherited critical origin, refuted and resolved history included, was assessed: complete or limited. Limited coverage refuses remediation even when no critical is currently active.
_Avoid_: Zero-critical pass, new-finding count, test coverage

**Attempt-One Admission**:
The pure decision that classifies every expected first-attempt slot of a resumed standalone review as captured, to be reissued, or tombstoned. A tombstoned slot (its transcript was refused, or its capture terminally rejected) is advanced to its second attempt instead of deadlocking the roster.
_Avoid_: Admission sweep, Phase A (a reviewer's phase label, not the decision), retry decision

### Remediation

**Defect-Family Accounting**:
Exact accounting of one Standalone Review Run's surviving critical Finding IDs into Declared Repair Groups or explicit blocking dispositions. Grouping, root cause, invariant, sibling-path completeness, and Historical RED remain semantic declarations; accounting never changes the source Findings or creates a Resolved Finding.
_Avoid_: Proven closure, automatic root-cause discovery, cross-run finding lineage

**Declared Repair Group**:
A separately identified grouping that retains every original Finding ID and declares one root cause, invariant, sibling-path accounting, and selected operator-owned regression checks. Grouping is declared, not confirmed by a digest or inferred from similar text.
_Avoid_: Merged Finding, confirmed defect, replacement Finding ID

**Historical RED Declaration**:
An explicitly `DECLARED` statement about a regression against vulnerable behavior. It may cite historical evidence, but is never represented as engine-observed execution of the vulnerable snapshot.
_Avoid_: Observed counterfactual, verified historical failure, execution receipt

**Repair-Checked**:
The bounded remediation outcome: every surviving critical and declared sibling is accounted for without blocking dispositions, and the selected operator-owned checks produced fresh passing structured test reports under engine observation on unchanged candidate bytes. It proves neither the declared root cause nor historical RED. A run with no surviving critical needs no remediation at all.
_Avoid_: Proven closed, Resolved Finding, semantic proof

### Fix Rounds

**Fix Round**:
One `/review-and-fix` pass on a branch: a completed Standalone Review Run, then the fixes that follow it. The operator names a branch's rounds oldest first; the engine does not sort them, it checks that each round's reviewed head descends from the one before (ADR-0157).
_Avoid_: Review round, Review Generation (a Wave Task's revision), Wave, iteration

**Fix Review**:
A Standalone Review Run of kind `fix`: two reviewers read only what changed since the reviews it names, for criticals the fixes left or introduced. It answers those reviews' criticals (ADR-0166).
_Avoid_: Successor review (a full roster that assesses each earlier Finding), re-review, second round

**Branch Review**:
The engine's answer to whether a branch, as it stands, has been reviewed: some completed review read each changed file's present bytes, and no surviving critical is unanswered. Computed from records each review leaves outside the worktree, never declared.
_Avoid_: Approved, review status, clean review

**Review Part**:
The files one full review reads of a change too large for a single review. The Branch Review cuts the parts, each within the read-coverage budget, and moves files between them while that brings more files together with those they import (ADR-0217). Each part is its own Standalone Review Run, whose reviewers are shown the imports that leave it (ADR-0219).
_Avoid_: Partition, chunk, batch

**Self-Inflicted Advisory**:
An advisory of a later Fix Round whose line, at that round's reviewed head, was last written by a first-parent commit after the previous round's reviewed head: the previous round's own fixes. Traced by blaming the line, never inferred from the claim.
_Avoid_: Regression, repeat Finding, churn

**Noise Floor**:
The point where another Fix Round stops paying: the latest round has no surviving critical, and its advisories did not fall or more than half of its traceable advisories are Self-Inflicted. The engine recommends stopping there. In a later round with no surviving critical, an advisory defaults to `deferred` unless the operator accepts it; in a first round, or while a critical survives, advisories are triaged on their merit.
_Avoid_: Done, converged, clean review

**Operator Instruction**:
The operator's explicit word that an advisory decision carries out, quoted in that disposition entry's `instruction`. A v2 standalone disposition refuses an accepted advisory without one when its convergence report defers advisories by default (ADR-0160). Declared, never observed: the engine cannot see the conversation.
_Avoid_: Approval, override, consent

## Relationships

- An **Issued Reviewer Protocol** binds one parser and rubric from capture through publication
- A **Finding** has at most one **Finding Basis**; a critical always has one
- A **Reviewer Protocol Failure** never creates a **Finding**
- A Wave **Task** has exactly one **Wave Review Roster** or is exempt; a **Review Run** keeps the roster it was installed with
- A **Review Run** slot is issued by its own Wave Gate run or is **Carried Review Evidence** from exactly one earlier run along its unbroken chain of carrying restarts, never both
- A **Review Packet** reviews the **Git-Visible Leaves** of its scope and has one **Reviewed Workspace Observation**
- A panel has exactly one **Panel Program** and one driver; the **Orchestration Façade** issues each Refutation Panel request with one Context Packet
- An **Effect Receipt** belongs to exactly one authorized side effect
- A **Finding** has exactly one **Finding Origin** across every successor review
- A successor Standalone Review Run has exactly one **Standalone Successor Binding**
- A **Standalone Resolution Assessment** needs the full current roster; **Repair-Checked** alone creates none
- A critical **Standalone Reopening Proposal** gets one fresh Refutation Panel; unchanged upheld criticals get none
- **Defect-Family Accounting** places every surviving critical in exactly one **Declared Repair Group** or blocking disposition
- An advisory has at most one standing **Advisory Disposition**; an **Inbound Deferral** has one target Task
- A **Fix Round** has exactly one Standalone Review Run; a later round's advisories are each **Self-Inflicted**, earlier or untraceable
- A **Fix Review** answers one or more completed reviews of one head; a critical it finds opens the next **Fix Round**
- A v2 standalone disposition closes exactly one **Fix Round** and names the previous round's disposition when it is not the first; it records every round's review source and the convergence report over them
