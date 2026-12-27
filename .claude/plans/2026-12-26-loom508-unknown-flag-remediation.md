# Remediation: a misspelled appended flag is not a badly copied command (loom#508)

Source review: `rf-508b`. Surviving critical: `code-reviewer-1`, upheld 3 of 3.

**Defect.** A misspelled flag appended right after the issued command was refused as a fault of the copied command. The agent was told to copy the command again, and nothing told it to correct its own flag.

**Root cause.** The reader took the fault of an unknown flag from the last argument it had read. After the short command that is always `--packet`, so the first appended flag was counted as part of the copied command.

**Repair.** The issued command is whole once it has named its packet. An unknown flag before that is the command's fault; one after it is the selection's. A stray word still shares the fault of the argument it was split off.

**Proof.** `project:packet-reader-repair`: "a misspelled flag appended right after the issued command" fails on the reviewed code.
