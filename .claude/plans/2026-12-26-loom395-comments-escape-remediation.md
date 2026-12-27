# Remediation: the report a comments-only brief asks for is one the engine accepts (loom#395)

Source review: `rf-395b`. Surviving criticals: `code-reviewer-1` and `silent-failure-hunter-1`, the same defect, each upheld 3 of 3.

**Defect.** A comments-only attempt that changes nothing can settle `implemented`. Its brief asked for a `scope-need` Problem Report when a comment cannot close the Finding. `report-problem` refuses a `scope-need` for a file in the Task's own list, which is where that code is, so the Finding could read as fixed with nothing on record.

**Root cause.** The brief named a report kind in prose, and no test put that kind through the rule that admits reports.

**Repair.** The brief asks for a `bug` report naming the file whose code must change. That kind means behaviour the Task may not fix, and the attestation brief uses it the same way.

**Proof.** `project:comments-escape-repair`: "asks for a Problem Report the engine accepts for the scope's own file" reads the kind from the brief and reports it from a live attempt. It fails on the reviewed code.
