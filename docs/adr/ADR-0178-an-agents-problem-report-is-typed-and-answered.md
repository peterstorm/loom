# ADR-0178: An agent's problem report is typed, and answered

## Status
Accepted (2026-12-24). Part of loom#331 (row C5). Amends three decisions:
- [ADR-0068](ADR-0068-the-distill-pass-is-an-engine-added-task-per-wave.md): "report it" in the distill pass now names a
  command;
- [ADR-0085](ADR-0085-an-attesting-attempt-cannot-write.md): an attesting attempt may run that command too;
- [ADR-0067](ADR-0067-security-ballots-are-bound-to-issued-verifier-spawns.md): the subagent guard admits it,
  and refuses every other form of it.

Amended (2026-12-29): a failing test the Task may not change is named, at the stop and at settlement. See the end.
Amended (2026-12-30): a receipt the recorder cannot read is told to the agent. See the end.

Amended by [ADR-0230](ADR-0230-a-typed-loom-command-starts-no-runtime-in-the-repository.md): the command begins with
`bun --cwd=/`; the form without it is still recorded.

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
  an engine test run has. The helper cannot see how it was called, so its output says that the report is recorded when
  the call is the whole Bash command, and claims no more.
- **The bare form.** One simple command, every character of which `isSoleReceiptInvocation` accounts for with a grammar
  of its own. A separator, a redirect, a group, a substitution, an unquoted newline before the end, a continued line (bash
  joins `$\⏎(` into a substitution), a comment, `$'…'`
  or `$"…"` outside single quotes, or an unclosed quote makes it another form. The shell lexer's cut is not asked first:
  a construct it does not know could hide a second command from it. The rule holds for `helper run-tests` too.
- **Who may run it.** Any subagent the authority pass judges; an implementation subagent whose attempt is not yet bound
  runs no command (ADR-0127). An attesting attempt may run it. The subagent guard reads the words of a command as paths,
  so a statement holding `a * b` looked like a write over protected files. `subagentAuthorityBlock` admits exactly the
  bare form of this engine's own CLI, whatever its statement says.
- **Any other form is refused before it runs.** `cd x && …`, `| cat`, `FOO=1 …`, a redirect or a backtick in a
  double-quoted statement would run, print a receipt and record nothing. The guard's walk over governed helpers finds the
  call also behind a wrapper, in a script and in interpreter code, and refuses it on both harnesses
  (`composed-problem-report`). The refusal says how to write it: alone, with the statement in single quotes. A command
  that only mentions the helper, such as an `echo` or a `grep`, still runs.
- **What the helper refuses**, saying what to fix: a Task with no live attempt, a `scope-need` for a file the Task
  already lists, a `contract-wrong` for a file no Acceptance Contract freezes as an acceptance test, and a flag that does
  not belong to the kind.
- **Binding.** The receipt names the Task and the attempt's authority digest, not a repository root and a manifest as an
  engine run's does. The digest identifies one attempt of one TaskGraph, which is narrower. A report is a statement and
  no claim about bytes, so a settlement whose code root cannot be resolved can still collect it.
- **Collection.** Every settlement that applies and has read the attempt's ledger appends the attempt's own reports to
  `problem_reports`, whatever the outcome: implemented, retry, escalation or infrastructure-blocked. A record holds the
  Task, its Wave, the attempt digest and the report. A fault has one settlement, `settleAttemptFault`, and it takes the
  ledger, so no harness can settle one without saying what became of its reports.
- **What reaches no record is said.** The settlement message says that the attempt's reports could not be read, and why,
  when its ledger could not: the stop names no agent, the read failed, or a Pi slot holds no write grant. It
  names a report bound to another Task or attempt (`misbound`), which is recorded nowhere. A Pi child refused before
  launch never ran, so it has no ledger by design and gets no such line.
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
- **Shown.** Status lists every open report with its answer command and the recovery its kind asks for. In the JSON,
  `answerCommand` is the `fixed` command and no other text. Both harnesses name the reports a settlement recorded beside
  the settlement.
- **Recovery.** It is a command that its operation admits now, read from the same rules (`pathAdmission`,
  `rescopableTask`). A `scope-need` for a file another Task of the Wave lists goes to that Task. A file only a later
  Wave's Task lists goes to an added Task, because that Task can be briefed only once its Wave is current.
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
- An attempt that ends with no settlement that read its ledger loses its reports. A ledger that could not be read is said
  in the settlement message. A reservation reclaimed after its session died has no message, so there it is silent.
- A command that names another Task's id is bound to that Task's attempt. The settlement of the attempt that ran it does
  not record it, and says so. The brief prints the command with the right id.
- The refusal of a composed report judges interpreter code by its text. Code that spells the CLI and
  `helper report-problem` in a string it never runs is refused too.
- The state guard still refuses a statement that spells the path of a protected state file. The agent names the thing in
  other words.
- A State File written before this ADR loads as it is and holds no report.

## Amendment (2026-12-29): a failing test outside the file list is named
For loom#530. Some tests list what the code may contain: which module may import which, which files exist. A Task whose
change such a test must admit cannot repair it when the test file is not in its list. The agent saw a failing test like
any other, and the operator saw a failed attempt. Nothing said that a `scope-need` report or a re-scope was the way out.

- **One decision.** `outsideTests` (`core/outside-tests.ts`) names the failing test files outside the Task's file list,
  and for each the unfinished Tasks of the Wave that list it. The stop and the settlement both ask it, and both read
  ownership from `fileOwners`.
- **Decided on the repository path.** A report names a file from the directory its runner launched in, so one file has
  many names, some with a leading `../`. Each name is read from the repository root and from the runner's directory (at
  settlement, from the directory of every check and runner the manifest froze), then as the end of a path some Task
  lists. The one reading that is present is the file. A name with a reading that is on the Task's own list is left out,
  whatever is present.
- **At the stop** the affected check marks each such file, shows it by its repository path, and says what to do: fix the
  change when it is wrong, else send a `scope-need` report and stop. A file that an unfinished Task of the Wave lists is marked with that Task, because it
  may fail for that Task's work.
- **At settlement**, when the attempt failed for its regression tests, the message names the files and how each gets
  changed: through the Task of the Wave that lists it, by the command a Problem Report gets, else with the
  `rescope-task` command of [ADR-0193](ADR-0193-a-problem-report-is-handed-to-the-task-that-repairs-it.md). For more than
  ten files it offers no command: that many point at the change itself.
- **No verdict moves.** The failure counts as before. Whether the change or the test is wrong is judged by the reader,
  so the message always names both.
- **Silent rather than guessing.** Nothing is said for a Task without a file list, for a Distill Task, whose list the
  engine derives, for a run without per-file results, or for an absolute path outside the repository.
- **A name that could not be placed is said, never guessed.** A name that fits no present file, or more than one, has no
  path. The stop marks it so, with the unfinished Tasks it may belong to, and tells the agent to find the path before
  reporting it. The settlement counts and lists it and puts it in no command. A JVM report names classes, so its files
  are placed only when a Task lists the class's source file.

Why not refuse the plan instead: whether a change adds an import, and whether a test holds a list, is not known when the
plan is admitted. A check there would guess.

Limit: the affected run selects tests by what they import. A test that reads the source tree without importing the
changed file is not selected, so only the regression run finds it, and the settlement is the first to name it.

## Amendment (2026-12-30): a receipt the recorder cannot read is told to the agent

`helper report-problem` and `helper run-tests` print a receipt last, and the recorder makes a fact from it. When the
helper succeeded and its last line was no receipt the recorder could parse, the call recorded nothing and nobody was
told. The report never reached the operator, or the Task was refused later for a run it had made.

- **The recorder returns what it could not read** beside the facts it appended (`MintedEvidence`). An unread receipt
  is stored nowhere: it is a word to the agent, not evidence, so no State File or ledger gains a new shape.
- **Only a helper that did not fail can lose a receipt unseen.** One that refused, failed or was killed is seen to have
  done so. A command that is not the sole bare helper call mints nothing by design, and gets no notice, whatever it
  prints.
- **One text** (`unreadReceiptNotice`, `core/unread-receipt.ts`): which helper, why, what the missing fact means, and what
  to do. Each cause (`LostReceiptCause`) has advice that is true for it:
  - *The last line is no receipt,* or *the recorder failed to store the fact:* run the same command again. Loom admits
    it, and it is safe because a repeated report adds nothing. If it is lost again, the agent says so in its final
    message.
  - *Claude Code moved a long output to a file that could not be read back:* the same command would print as much again,
    so name fewer test files in each call.
  - *The call went to the background* (Claude Code's `run_in_background`, or a call it moved there): the recorder sees
    only the launch, so the agent is told then. It stops the command or lets it end, and runs it in the foreground.
- **Every route tells the agent, once the call is attributed to it.** A recorder that can attribute a call to no agent
  reads no receipt and tells none. Claude Code gives it as the call's `additionalContext`. Pi puts it in the tool result,
  and a `claude` or `agy` that runs in the place of a Pi child gets that result in its own form (ADR-0184, ADR-0186).
- **A `claude` child's receipt stays last.** Claude Code reports a command's output and its errors apart. They are now
  joined errors first, so what a helper wrote to stderr no longer follows the receipt and hides it.

Limit: a `claude` child's recorder is Pi's, which gets the text of a result and not why it is short. A long output that
could not be read back, and a call Claude Code moved to the background by itself, are not told apart there: the first
reads as a last line that is no receipt, the second as a killed command. Such a child may start none in the background.
