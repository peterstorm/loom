# ADR-0213: The architecture panel's judges are an issued program

## Status
Accepted (2026-12-28). Amends
[ADR-0096](ADR-0096-each-panel-has-one-driver-and-the-manual-review-helpers-retire.md) (the architecture panel's one driver
hands its judging to a registered program) and completes
[ADR-0016](ADR-0016-all-three-producer-kinds-remain-in-scope.md) for the judge verdict. Follows
[ADR-0212](ADR-0212-refutation-verifiers-answer-through-the-emission-tool.md) and
[ADR-0067](ADR-0067-security-ballots-are-bound-to-issued-verifier-spawns.md).

## Context
The registry has held a tool for the judge verdict since ADR-0016, and no judge was ever given it. A tool may go only to
a request the engine issued (FR-001), and the engine issued no judge: `/loom --panel` told the parent to fill a prompt
template, spawn a judge with it, and pipe what the judge replied through `helper panel-contract verdict`.

That path had weaknesses of its own beside the missing tool:

- The parent carried the verdict by hand, through a shell variable. Nothing tied the bytes it piped to the judge that
  wrote them.
- A judge's retry was the parent's to compose. It was told nothing about the refusal unless the parent thought to say it.
- Nothing noticed a candidate that changed between two judges.

ADR-0096 rejected a registered driver for this panel because it would "reach behaviour it already has". These are
behaviours it did not have.

## Options Considered
1. **Register the judging alone as a program (chosen).**
   - Pros: the judges are issued, captured, retried and recorded as every reviewer is, and get the tool by the same rule;
     the interview, the designers and the finalizer, which gain nothing from it, stay as they are.
   - Cons: a panel run holds a second run inside it, and its parent makes two more calls.
2. **Register the whole panel.** Rejected: the interview and the finalizer talk to the user, and a designer delivers a
   file. None of them has a payload to capture. It would rewrite four stages to improve one.
3. **Let the parent spawn a judge with the tool and no issued request.** Rejected: that is what FR-001 forbids. The
   engine could not say which request a call answers.
4. **Leave the judges in text.** Rejected: the user asked for the judges to be connected as the verifiers are.

## Decision
- `helper orchestration start architecture-panel` issues one `arch-judge-agent` request for each derived criterion. Its input
  names the panel run's manifest and the number of designers. The run is a child of `judge-runs` inside the panel run
  it judges, and nowhere else; the runbook names it after the panel run. A panel run that already holds verdict files is
  refused before any judge is spawned.
- Each judge's packet holds a `panel-judge-brief` section (its criterion, the interview, the candidates' names) and every
  candidate's text as a section named as its file. A judge reads its packet and nothing else of the run.
- The registration records the digest of every file the judges are issued over. Each drive reads them again and stops,
  naming the file, when one differs. Put back as it was, the run goes on. A file changed on purpose is judged by a new run
  under another id.
- A verdict is admitted by the parser the runbook's helper used. A refused one is retried once, told why. A second refusal
  blocks the run.
- An answered run writes `verdicts/verdict-N.json` for `helper panel-contract aggregate`, which is unchanged, and the array
  of all verdicts as its `result.json`. A verdict file that already says something else is never overwritten.
- A judge owes `judge-verdict` v1, under the rules ADR-0212 set for a verifier: the tool on the qualified Pi route, its final
  message everywhere else, one selection at capture, one source record.
- In the Panel Program the judges are one engine operation, `architecture-judge`, and no longer a spawn batch, so
  exactly one program owns their retry.
- `security-verification` had the same shape: fixed slots, one child and one retry each, every decision taken from
  durable evidence. Both programs now run on one drive (`engine/src/core/two-attempt-slots.ts`, `engine/src/handlers/helpers/programs/two-attempt-program.ts`).
- A judge may be sent to a CLI backend like a verifier. The check that a worker can see the source its packet cites does not apply to one: a
  candidate names files that are yet to be written.
- `helper panel-contract verdict` and the judge's prompt template retire. The runbook was their only caller.
- `helper orchestration submit` takes a judge's answer as it takes a reviewer's, for a harness that cannot capture one.
  There the parent still carries the bytes, but it names the issued request they answer.

## Consequences

**Positive:**
- Every structured answer in Loom now reaches the engine by the same path, and all three tools of the registry are issued.
- A verdict names the request that gave it, and a panel cannot rank candidates its judges did not all see alike.

**Negative:**
- A panel stopped halfway through its judging by an older engine does not continue. Its journal holds judge outcomes the
  Panel Program no longer takes, and its run has no `judge-runs`. Start the panel again.
- A judge's packet repeats every candidate. A candidate too large for a packet section now stops the start, where a judge
  could read a file of any size before.
- On Pi, the check before a judge's retry is dispatched proves the engine's text around the one line that says why it was
  refused, not that line itself, as for a security verifier. The bytes it would be derived from are parsed against the
  panel run's files, which that check does not read.
- What ADR-0212 says of a failed or doubled tool call holds for a judge too.
