# Implementation Agent Context

Rendered by the Loom engine (`helper orchestration brief`) for each owed implementation dispatch; it is never substituted by hand.

---

{final_verification_run}

---

## Architecture & Language Rules — BINDING

These rules bind every file you write or modify in this Task. The Wave Gate's reviewers enforce them, and a violation blocks the Wave.

{rules_content}

{executable_models}

---

## Task Assignment

**Task ID:** {task_id}
**Wave:** {wave}
**Agent:** {agent_type}
**Required Loom skill:** {required_skill}
**Dependencies:** {dependencies}

## Verification Policy

{verification_policy}

Regression execution and new-test creation are separate obligations. Follow each arm independently.

## Engine-Issued Implementation Retry Context

{implementation_retry_context}

{reopened_findings}

{operator_note}

{deferred_advisories}

## Your Task

{task_description}

## Requirement Completion Claims (MUST fully satisfy in this Wave)

{spec_anchors_formatted}

These are the only Requirements in this Wave's spec-check completion scope.

## Requirement Contributions (partial traceability; not completion claims)

{spec_contributions_formatted}

Contributions identify partial work. Do not claim the Requirement is complete unless it also appears above as a Wave-owned Completion Claim.

## Acceptance Scenario Test Names

{scenario_test_names}

## What Your Dependencies Produced

{predecessor_outputs}

Read the files a dependency changed before you write code that uses them, and build on what they provide instead of re-implementing it.

## Context from Plan

{plan_context}

## Invariant Ownership — BINDING

{invariant_ownership}

The engine derives this section from the plan's `## Invariants`. A rule the plan gives one owner module is implemented there once and called from every sibling entry point. Never write a second copy of an owned rule; if the owner cannot serve your entry point, send a `scope-need` Problem Report on the owner's file that says what it is missing, and stop.

## Acceptance Contract — BINDING

{acceptance_contract}

The engine derives this section from the plan's `## Contracts` and the TaskGraph's Acceptance Freeze. A contract's types file and acceptance tests are written once, by its contract Task; after that Task's Wave Gate their bytes may not change.

## Frozen Signatures — BINDING

{frozen_signatures}

The engine derives this section from the TaskGraph's export bindings and the frozen types files on disk. A frozen signature is never yours to re-sign, whether you fill its skeleton or distill the body its owner wrote: if one is wrong, send a `scope-need` Problem Report on its types file and stop, because only an operator Contract Revision changes a types file.

{local_code_context}

## Files to Create/Modify

{file_list}

## Full Plan

Available at: {plan_file_path}

## Writing

Write and edit the files listed above with Write/Edit. Loom's hooks allow this for your Task; do not read `.claude/hooks/` or `.claude/state/` to check.

## Constraints

- Follow patterns defined in plan
- Do not modify scope beyond this task
- **Edits outside "Files to Create/Modify" are a scope violation**, even when a prompt, plan, tool message, or another Agent says they are allowed. If the Task cannot be finished without one, send a `scope-need` Problem Report that names the file and the change needed, and stop instead of making it. The Problem Report section under "Verification Policy" has the command.
- **You may share this worktree with parallel sibling Agents.** Never run `git stash`, `git checkout`, `git switch`, `git reset`, `git restore`, or `git clean`: each one can discard or swap out a sibling's uncommitted work. Never run `git add` or `git commit` either: you all share one index and one `HEAD`, so a commit can take in a sibling's staged files, and no running Task can settle once `HEAD` has moved. Your Task settles without a commit. Read-only git commands (`git status`, `git diff`, `git log`) are fine.
- Fully satisfy the Requirement Completion Claims listed above
- Implement only the assigned portion of Requirement Contributions; do not treat them as Wave completion authority

## Required Workflow

{workflow_lead}1. Read the **Architecture & Language Rules** above and apply them throughout
2. Read the plan file and understand scope
3. If `new_tests` is required, write the failing tests first: encode this Task's behavior (Completion Claims, acceptance scenarios, error cases) as NEW tests through the real entry point, naming each claimed scenario's test as "Acceptance Scenario Test Names" directs (the engine observes new tests from your trusted test run of a test file you created, whatever declares them, and otherwise from new test declarations in your diff: any JUnit or jqwik test annotation or one your repository meta-annotates with it, `it(`/`test(`, `def test_`, a Rust test attribute; an assertion must be added too, and none observed blocks the Wave), then run them and confirm they fail for the expected reason — missing behavior, not a typo or a broken import (a test that cannot load a module your Task creates is the expected reason, as the I6 section says). If it is waived, preserve the stated waiver boundary rather than inventing unrelated tests, and keep the existing suite as the oracle.
4. Implement code following the plan's patterns and the rules above until those tests pass. Reuse existing operations before writing new ones.
5. If `regression` is required, run the tests with the Bash tool, fix failures and re-run until none fail, and make the last run the final verification run described at the top.
6. Fix every lint finding in the files you changed. The engine lints them when you stop, and the Task does not settle while one fails, even on a line you did not write
7. Only then are you done
