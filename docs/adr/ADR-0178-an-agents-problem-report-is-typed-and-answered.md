# ADR-0178: An agent's problem report is typed, and answered

## Status
Accepted (2026-12-24). Part of loom#331 (row C5). Amends three decisions:
- [ADR-0068](ADR-0068-the-distill-pass-is-an-engine-added-task-per-wave.md): "report it" in the distill pass now names a
  command;
- [ADR-0085](ADR-0085-an-attesting-attempt-cannot-write.md): an attesting attempt may run that command too;
- [ADR-0067](ADR-0067-security-ballots-are-bound-to-issued-verifier-spawns.md): the subagent guard admits it.

## Context
Implementation agents are told to stop and report what they may not repair: a bug in code that is not theirs, a file
outside their list that must change, a frozen acceptance test that is wrong. The report was a sentence in their final
message. The engine never saw it. The attempt settled, the Wave went on to its gate, and the report was lost unless the
orchestrator happened to read it and act.

## Options Considered
1. **A helper prints a typed receipt, the recorder mints a ledger fact from it, and settlement copies it into the State
   File (chosen).**
   - Pros: the path `helper run-tests` already has, on both harnesses. The agent never writes protected state. A refused
     command says what to fix while the agent can still fix it.
   - Cons: an agent that reports only in prose is still not heard.
2. **Parse the agent's final message.**
   - Cons: prose is not typed. A missing or malformed block would have to fail the attempt or be ignored.
3. **Let the helper write the State File.**
   - Cons: a subagent would write protected state, which every other rule refuses.
4. **File each report as a Finding.**
   - Cons: a Finding belongs to a review generation and a reviewer resolves it. A report comes before any review, and
     the operator answers it.

## Decision
- **Term.** A **Problem Report** is a typed statement by the agent of a live implementation attempt. It is not a Finding
  and not evidence.
- **Content.** One of three kinds, parsed by `parseProblemReport` in `core/problem-report.ts`:
  - `bug`: a file, an optional line, and behaviour that looks wrong and that the Task may not fix;
  - `scope-need`: a file outside the Task's list, and the change it needs;
  - `contract-wrong`: a frozen acceptance test file, an optional testcase, and what is wrong with it.

  The file is a canonical repository-relative path. The statement is one line of at most 1000 characters.
- **Emission.** `helper report-problem` reads the State File, writes nothing, and prints one receipt as its last stdout
  line. The recorder mints a `ProblemReport` fact only from a sole bare invocation of the engine's own CLI, by the rule
  an engine test run has. A chained, piped or redirected command mints nothing. An attesting attempt may run it too.
- **Who may run it.** Any subagent. The subagent guard reads the words of a command as paths, so a statement holding
  `a * b` looked like a write over protected files. `subagentAuthorityBlock` now admits exactly the bare form the
  recorder counts, whatever its statement says. A redirect, a chain or a substitution is judged as before.
- **What the helper refuses**, saying what to fix: a Task with no live attempt, a `scope-need` for a file the Task
  already lists, a `contract-wrong` for a file no Acceptance Contract freezes as an acceptance test, and a flag that does
  not belong to the kind.
- **Binding.** The receipt names the Task and the attempt's authority digest, not a repository root and a manifest as an
  engine run's does. The digest identifies one attempt of one TaskGraph, which is narrower. A report is a statement and
  no claim about bytes, so a settlement whose code root cannot be resolved can still collect it.
- **Collection.** Every settlement that applies and has read the attempt's ledger appends the attempt's own reports to
  `problem_reports`, whatever the outcome: implemented, retry, escalation or infrastructure-blocked. A record holds the
  Task, its Wave, the attempt digest and the report.
- **Identity.** The id is derived from the Task, the attempt digest and the report's content. Two reports of one Task with
  equal content state the same problem (`problemKeyOf`), whichever attempts made them.
- **A repeat.** What a repeat adds depends on the records of its problem:
  - one is open, `dismissed` or `filed`: nothing. The problem already waits for the operator, or was decided;
  - all are answered `fixed` and another attempt repeats it: a new record, open, which holds the Wave again. The fix did
    not hold. Status, the gate and the settlement message add that it was answered fixed before, and with which reason;
  - the same attempt repeats it, or is settled again: nothing, also when its report was answered in between.
- **Where it lives.** Two append-only lists on the TaskGraph, `problem_reports` and `problem_report_answers`. A reset, a
  reopening or a withdrawal of the Task drops neither, and neither does re-population, so a record may name a Task the
  roster no longer holds. The State File parser re-derives each id and requires every answer to name a recorded report,
  once. It also refuses a record that repeats the problem of an earlier one not answered `fixed` (`unfixedRepeatError`).
  Both lists only grow and an answer never changes, so this holds of every State File a settlement wrote.
- **Never evidence.** Collection happens after the settlement is decided and touches only the two lists. The settlement
  with a report differs from the one without it in `problem_reports` alone.
- **Answer.** `helper orchestration answer-report` records `fixed`, `dismissed` or `filed` with a reason. It is the
  parent's alone. `filed` also needs `--reference`, an issue id or an https URL: a flag of its own can be checked, and a
  reason that should contain one cannot. The same answer again changes nothing. A different one is refused, naming the
  answer that stands.
- **Gate.** An open report holds its Wave: `openProblemReportsReason` is one of the start prerequisites that status, the
  start and the completion share. A Wave with no open report has the checks it had before.
- **Shown.** Status lists every open report with its answer command and the recovery its kind asks for. Both harnesses
  name the reports a settlement recorded beside the settlement.
- **Not a report**: an opportunity the agent skipped, a remark on style, a deepening it would like, and a red baseline of
  a distill pass, which already fails the pass (ADR-0177).

## Consequences
- The orchestrator must answer each report before the Wave Gate starts. Agents still say the same in their final
  message, so a reader of the transcript misses nothing.
- A report in a file another Task owns is collected without judging whether it is right. The operator judges it.
- `dismissed` and `filed` close a problem for good, in those words. `fixed` closes one record of it: a later attempt that
  still meets the problem opens it again without having to state it differently.
- The two lists hold no times. The parser proves that the earlier record of a repeated problem is answered `fixed`, not
  that the answer came before the repeat.
- An attempt that repeats an open report adds no record. When the operator then answers `fixed`, that repeat is closed
  with it, and only a later attempt opens the problem again.
- An attempt that ends with no settlement that read its ledger loses its reports: a reservation reclaimed after its
  session died, or a ledger that could not be read.
- A command that names another Task's id is bound to that Task's attempt, and the settlement of the attempt that ran it
  does not collect it. The brief prints the command with the right id.
- The state guard still refuses a statement that spells the path of a protected state file. The agent names the thing in
  other words.
- A State File written before this ADR loads as it is and holds no report.
