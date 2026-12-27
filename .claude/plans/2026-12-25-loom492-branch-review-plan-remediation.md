# Remediation: a printed Fix Review can always start (loom#492)

Source review: `rf-492`. Surviving critical: `architecture-tech-lead-1`, upheld 3 of 3.

**Defect.** After one part of a split review, `branch-review` could print a Fix Review that `start` refuses, because files it would rest on had changed before the reviewed head and nobody had read them. Nothing is recorded by a refusal, so the same answer came again.

**Root cause.** The answer held its own copy of some of the start's rules and missed the one about unread foundations.

**Repair.** `branch-review` runs `prepareFixReviewStart`, the preflight `start` runs, and measures the scope that returns with the read obligation `start` uses (`standaloneReadCoverageStart`). A refusal, or a scope over the budget, gives the full review in its place, with the reason.

**Proof.** `project:branch-review-plan-repair`: the end-to-end test "asks for the full reviews in its place when nobody read what a Fix Review would rest on" follows the panel's scenario from a split to "reviewed" with only the printed inputs, and fails on the reviewed code.
