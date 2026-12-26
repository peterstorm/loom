# Remediation: an exit from attestation says when the replaced policy was lost (loom#396)

Source review: `rf-396`. Surviving critical: `silent-failure-hunter-1`, upheld 3 of 3.

**Defect.** A Task that an older engine armed holds no record of the policy `attest` replaced. When it left attestation mode its new tests stayed waived, but the operator was told that the replaced policy was back.

**Root cause.** Leaving the mode returned only the Task. The operations saw that it had left, not whether its policy came back, so the message assumed it had.

**Repair.** Leaving the mode returns what it did: the policy was restored, or it was never recorded. The message is rendered from that, one line per kind, and the second says that new tests stay waived and must be checked by hand.

**Proof.** `project:attestation-exit-repair`: "tells the operator that new tests stay waived when the engine that armed the Task recorded no policy" fails on the reviewed code.
