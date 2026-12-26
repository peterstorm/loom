# ADR-0195: A run records which model answered each attempt

## Status
Accepted (2026-12-26). Follows [ADR-0191](ADR-0191-the-operator-chooses-backends-by-kind-of-work.md) and
[ADR-0192](ADR-0192-agy-and-claude-run-reviewers-and-agents-that-run-commands.md).

## Context
An operator can have reviews done by a Pi model, by Claude or by Gemini, and a list of backends goes to the next one when
the first is unavailable. The Run Directory kept the request, which names the model Loom asked for, and the answer. It did
not keep who gave the answer. So nobody could tell whose reviews hold up, which is the reason to choose between them.

The launcher knows. A Pi child's messages name their provider and model, the result of a CLI child names the route it was
launched on, and a Claude Code transcript names the model of each answer. Loom dropped all three.

## Options Considered
1. **A small record beside the evidence, one per child whose result was read (chosen).**
   - Pros: written where the result is matched to its request, so both harnesses share it, and a refused answer has one too.
   - Cons: one more file per attempt.
2. **A field on the Request Attempt Claim.**
   - Cons: the claim is written when the child is spawned, before a fallback is known. Changing it later would make a
     record that decides who may answer depend on one that decides nothing.
3. **Work it out later from the transcripts of the harness.**
   - Cons: those are outside the run and are cleaned up. A Run Directory should explain itself.

## Decision
**When a child's result is matched to its request, the run records the Attempt Backend: provider and model, or why they are
not known.** It is `artifacts/attempt-backends/<request id>/<digest of the child>.json`.

- **It belongs to the child, not to the attempt.** A child whose capture failed for a passing reason withdraws, and the next
  one may run on another backend. The record is read through the child the attempt names, so neither gets the other's work.
- **It is written once the result was read, and before anything is decided about it.** A model whose answers are refused must
  be seen to have given them. A result that could not be read is not recorded: its child may deliver it again, and only the
  first record of a child is kept.
- **It is a note, not evidence.** No gate, admission or retry reads it. When it cannot be written, that is said on stderr and
  the capture goes on, since a finished review is worth more than the name of its author.
- **What answered goes before what was asked for.** The last answer that names a model decides, and the launched route only
  where no answer names one. The transcript of a CLI program names none, so there it is the route as the operator chose it,
  also when that is an alias of the newest model of a family. It is also the route for a child that ended before it said anything;
  the rejection of its attempt says so. A name that does not hold a provider and a model is not recorded as one.
- **A run made before this says nothing,** and is shown as not recorded. It is not filled in from the request.

`helper orchestration inspect` shows the backend of each slot. `helper review-backends` compares the reviews of a repository
over the runs in all its worktrees: per model and role, how many answers were accepted and refused, how many children ended
without one, and how many of its criticals a Refutation Panel let stand.

- **What Loom decided about an answer is asked, never guessed from how it reads.** A standalone review's checkpoint names the
  requests it accepted and the one that ended it. A Wave Gate that is done accepted the last answer of every slot. An answer
  of a gate that is not done is put to its own admission again. An answer nobody decided about is not counted.
- **The panel's own rule counts the votes.** A panel counts only when each of its lenses gave a valid verdict.
- **A vote is credited to the answer that filed the critical, by claim and place.** That is an answer of the panel's own run
  or, where a restart or a succession carried the review in, of the nearest run it was carried from.
- **Where two accepted answers of one role filed the same critical, nobody is credited.** It is unverified, as is one no panel
  finished over. A guess would favour a model.

## Consequences
- `/backends review` can be chosen on what a model's reviews were worth here.
- The numbers compare models on different changes. They become telling with many reviews, not with a few.
- A run in a removed worktree is gone from the comparison. A copy of a run made elsewhere is counted and not read, since a
  Run Directory is only read where it was made.
- The hunters of a security audit get a record too, but the comparison covers reviewers alone.
