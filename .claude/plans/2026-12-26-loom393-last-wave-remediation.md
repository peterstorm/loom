# Remediation: a contract revised after the last Wave (loom#393, PR #523)

Source review: `rf-393d`, finding `code-reviewer-1`, upheld 3 to 0.

**Defect.** Removing the refusal for claimants in completed Waves also admitted a revision once every Wave had completed. No gate was left to judge the new bytes, and the printed `add-task` command was refused.

**Root cause.** The new design relies on an open Wave: its gate judges and its Tasks repair. Nothing checked that one was open.

**Repair.** `reviseAcceptanceContract` refuses with `no-open-wave` when the current Wave has completed. Only the last Wave stays current once completed. The handler asks this before it writes, so no skeleton is refreshed either.

**Siblings.** `add-task`, `reopen-task` and `rescope-reopening` already refuse a completed Wave. `start wave-gate` refuses to register one. `reopen-completed-wave` cannot reopen the last one.

**Proof.** `contract-revision.test.ts` for the refusal, and `settled-conformance.test.ts` for the handler: the State File and an untouched skeleton stay as they were. Both fail on the reviewed code.
