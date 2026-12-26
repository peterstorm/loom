# ADR-0193: A problem report is handed to the task that repairs it

## Status
Accepted (2026-12-26). Closes loom#398. Amends:
- [ADR-0178](ADR-0178-an-agents-problem-report-is-typed-and-answered.md): an open report may hold another Wave than the
  one it was made in;
- [ADR-0131](ADR-0131-advisory-and-spec-decisions-are-typed-records-that-close-only-on-what-they-name.md): status names
  the files a deferral did not bring.

## Context
An implementation agent reports a problem in a file a Task of a later Wave owns. ADR-0178 made the operator answer it
before the current Wave's gate starts. There were three answers, and none fitted: `fixed` is not true yet, `dismissed` is
wrong, and `filed` sends it out of the run. The way left was to add a Task now, or to answer `filed` and remember to put a
note in the later Task's brief. In the run that led to loom#398 such a note was lost, and the defect survived ten Waves.

A deferred advisory already has a route to a later Task. It lacked one thing: it names the Task and does not bring the
file. In another run 35 of 39 plan edits were re-scopes that added those files by hand, one at a time.

## Options Considered
1. **A handover, recorded beside the answer (chosen).** The report stays open and holds the gate of the Task it is handed
   to.
   - Pros: an answer stays final and still means that the problem is settled. The report cannot be lost: some gate always
     waits for it.
   - Cons: a third append-only list.
2. **A fourth answer, `routed`.**
   - Cons: an answer is final, so nothing would hold the later gate, or an answer would need a second answer.
3. **Turn the report into a deferred advisory.**
   - Cons: an advisory belongs to a review generation and needs a Finding, a source Task under review and an anchor. A
     report has none of these.

## Decision
- **Handover.** `helper orchestration hand-report --report <id> --task <id> --reason <text>` appends
  `{reportId, taskId, reason}` to `problem_report_handovers`. The latest handover of a report stands. The same one again
  changes nothing. It is the parent's alone.
- **Hold.** An open report holds the gate of exactly one Wave: that of the Task it is handed to, else the one it was made
  in (`reportsHolding`). It is answered with `answer-report`, as before.
- **Who may be handed one.** A pending Task with no live attempt, because only its brief can still carry the report. It
  must list the file the report names. A refusal for the file prints the `rescope-task` command that gives it to the
  Task, or says why the Task cannot take it. A Task under a scoped reopening (ADR-0093, ADR-0149, ADR-0151) may not make
  a repair the scope forbids. It is refused with the `rescope-reopening --needs implementation` command that widens it.
  One case is admitted: a tests-only scope, for a report on one of its own test files. A Distill Task repairs nothing and
  is refused.
- **Brief.** The Task's brief lists every open report handed to it, beside its deferred advisories.
- **Reviewers.** The packets of the Task's reviewers list the reports whose standing handover names it, open or answered
  `fixed`. One handed on to another Task, or answered `dismissed` or `filed`, is no longer its to repair and is left out.
  A packet of a review in flight reads the same each time: the gate starts only once every report that holds the Wave is
  answered or handed on, an answer is final, and a Task under review is not pending, so none is handed to it.
- **Withdrawal.** `withdraw-task` refuses a Task an open report is handed to.
- **State File.** The parser refuses a standing handover of an open report to a Task that is not on the roster: that
  report would hold no gate. Re-population drops the handovers with the Tasks they named, and keeps the reports.
- **Recovery.** For a file only a later Wave's Task lists, status offers both: hand the report to that Task, or add a
  Task that changes the file now. For a report handed to a pending Task that has since lost the file or come under a
  scope, status prints the command that lets the Task repair it, as the refusal above does.
- **The files of deferred advisories.** Status shows `deferralScope`: each pending Task of the current Wave that was
  deferred an advisory on a file it does not list. It gives one `rescope-task` command for the files that can be added,
  and the reason for each file that cannot. While the Wave admits no re-scope, because a gate or another Task runs, the
  command is marked "refused for now" with what it waits for. It is not printed when the deferral is recorded: the file
  is not sealed yet, so the command would name it with the wrong flag.

## Consequences
- The operator still decides where a problem goes. The engine does not guess an owner.
- A report handed far ahead is out of sight of the gates between. Status lists it in every Wave.
- The engine does not check that the Task repaired the problem. Its reviewers are asked to, and the operator answers.
- A Task can lose the file again through a later re-scope. The report still holds its gate, and status names the command
  that gives the file back.
- `deferralScope` advises and holds nothing: an advisory can be fixed in another file than the one it names.
- A State File without handovers loads and behaves as before.
