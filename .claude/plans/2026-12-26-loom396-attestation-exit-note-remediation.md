# Remediation: every exit from attestation is reported (loom#396)

Source review: `rf-396b`. Surviving critical: `silent-failure-hunter-1`, upheld 2 of 3, one uncertain.

**Defect.** The first repair made `add-task`, `add-dependency` and `remediate` say when a Task leaves attestation with its new tests still waived. `reopen-task`, a Contract Revision and `reopen-completed-wave` end the mode too, and said nothing.

**Root cause.** Each operation had to carry the exit's outcome from the core to its message. The three that end the mode through the shared revalidation dropped it there.

**Repair.** No operation carries it. `attestationExitNote` reads which Tasks left the mode from the Tasks before and after the operation, and all six operations print it.

**Proof.** `project:attestation-exit-repair`: the reopen-task, revise-contract and reopen-completed-wave tests named "says what … settled by attestation owes again" fail on the reviewed code.
