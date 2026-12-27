# ADR-0190: A later Wave Gate round defers its advisories

## Status
Accepted (2026-12-26). First part of loom#256; the reuse of an unchanged completion suite is still open there. Gives
the Wave Gate the rule of [ADR-0157](ADR-0157-fix-rounds-stop-at-the-noise-floor.md) and
[ADR-0160](ADR-0160-the-disposition-records-its-fix-round.md). Amends
[ADR-0131](ADR-0131-advisory-and-spec-decisions-are-typed-records-that-close-only-on-what-they-name.md) (a `fixed`
record may quote the operator) and [ADR-0176](ADR-0176-a-reopening-names-its-findings-by-id.md) (a reopening for an
advisory may need a recorded decision first).

## Context
A Wave Gate pauses on every advisory. Fixing one means abandoning the run, reopening its Task, and starting a gate
that runs the completion suite and the reviewers again. The new round then finds remarks on the bytes the fix just
wrote. One Wave took 12 gate runs; five of them paused on 31 to 47 open advisories each, none critical, with 15 to 26
new ones per round. Each time the operator ended it by hand with the same rule: one last round, then defer the rest.

Standalone Fix Rounds had the same problem and have that rule in the engine: in a later round with no surviving
critical, an advisory defaults to `deferred`, and accepting one quotes the operator (ADR-0157, ADR-0160). The Wave
Gate had no such rule.

## Options Considered
1. **Read the round from the reopenings, default to `deferred` from the second one, let the operator's quoted word
   override per advisory (chosen).** Nothing new to configure or count: a reopening already names the run it retires and
   the Findings it is for.
2. **A configured number of fix rounds per Wave.** Rejected: a number set before the run knows nothing about the
   advisories it will cut off. A quoted word per advisory allows as many rounds as the operator wants, for the ones they
   want, and leaves a record of each.
3. **Count abandoned gate runs.** Rejected: a run abandoned because the suite failed never reached its reviews. The next
   gate would be the first to raise advisories, and would already defer them.
4. **Let approval pass over undecided advisories in a later round.** Rejected: an advisory would vanish without a record,
   and its Task's next reviewers would get it again. A deferral has a reason, a target and an anchor.

## Decision
- **The round** (`advisoryDefault`, `core/advisory-fix-round.ts`, pure). The Wave's reopenings are grouped by the gate
  run they acted on: the first of a group retires the run, the next ones of the same round find it retired. A group
  counts as a spent fix round when one of its reopenings named a Finding. While no gate is registered, the last group is
  still this round's own work, so a round's Tasks may be reopened one command at a time.
- **The default.** With at least one spent round and no critical open in the Wave (its Tasks' and its spec-check's),
  advisories default to `deferred`. With a critical open the Wave owes another round anyway, and advisories are decided
  freely. A round's first reopening clears the spec-check, so its audit records that the spec-check held a critical
  (`specCheckCritical`), and the rest of the round stays free.
- **A fix needs the operator's word.** Against that default, `helper orchestration disposition` refuses `fixed` without an
  `instruction`: the operator's explicit word, quoted, kept on the record. A `fixed` an earlier round acted on is spent, and one
  that quotes nobody does not stand (`fixStands`), so an advisory whose fix a reviewer did not accept needs the word
  again. The Task's brief asks only for the fixes that stand.
- **`reopen-task` holds the same line.** Naming an advisory with `--finding` is refused (`advisory-fix-unrecorded`)
  unless such a `fixed` stands. A critical, and a reopening for no Finding, are not asked.
- **The rest in one entry.** `"remaining":{"decision":"deferred","reason":"…"}` defers every advisory still open that the
  request does not name. A fix the operator ordered in this round is kept, though it stays open until a reviewer resolves
  it. The engine chooses each target: the first pending Task of a later Wave whose `file_list` holds
  the advisory's file, else `after-run`. It writes one ordinary record per advisory. In a round without the default it is
  refused (`no-default`): there each advisory is the operator's to decide.
- **Approval** still needs a closing decision on every advisory. In a later round its refusal adds what they default to
  and how to record it.

## Consequences
- By default a Wave reviews twice: once to find, once to check the fixes. Every further round is one that a critical or
  the operator's quoted word asked for.
- Deferred advisories are not lost. They reach the owning Task's brief and reviewers (ADR-0131), or the deferral export.
- The engine cannot see what the operator said. As in ADR-0160, the quote makes the claim checkable; it does not prove it.
- A round whose fix went only through an added repair Task, or whose run another operation retired before the first
  reopening, is not counted apart, so the operator may keep deciding freely for one round longer.
- A gate that stops before its reviews in a later round counts as a round when the reopening after it names a Finding.
  The default is the same; only a fix ordered before it needs the word again.
- The rule reads the TaskGraph only, so it is the same under Claude Code, Pi and agy.
- A State File with an `instruction` or a `specCheckCritical` is refused by an engine from before this decision. A TaskGraph runs on its pinned
  engine (ADR-0115), so this matters only when a run is moved to an older engine.
