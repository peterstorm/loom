# ADR-0192: `agy` and `claude` run reviewers and Agents that run commands

## Status
Accepted (2026-12-26). Amends [ADR-0183](ADR-0183-agy-and-claude-run-read-only-subagents.md), which limits a CLI backend to
Agents with reading tools alone, and [ADR-0184](ADR-0184-claude-runs-implementers.md) and
[ADR-0186](ADR-0186-agy-runs-implementers.md), which judge the calls of implementers alone.
Amended by [ADR-0196](ADR-0196-agy-and-claude-write-the-documents-of-planning.md): Agents that write a planning document run there too.

## Context
A reviewer reads its frozen packet with a command, and Loom admits its result only when the printed pages show that it was
given every unit of the diff ([ADR-0022](ADR-0022-engine-observed-standalone-read-coverage.md)). A CLI backend returned an
answer and no such proof, so every full reviewer stayed on a Pi model. An operator who chose `claude` or `gemini` for
`review` with `/backends` got the next backend instead. `scout`, which looks around with commands, was passed over too.

ADR-0184 and ADR-0186 since gave Loom a judged run: its own extension judges each call, and the run hands back a
transcript that two witnesses agree on. That transcript holds what each command printed, which is the proof a review owes.

## Options Considered
1. **Reviewers use the judged run, without the tools that write (chosen).**
   - Pros: the same guards, transcript and capture as a Pi reviewer. Nothing in settlement knows of a new kind.
   - Cons: it needs `bun`, and a second process per reviewer.
2. **Give the read-only worker the packet as files, and take its reads of them as proof.**
   - Cons: a second way to prove the same obligation, and nothing for an Agent that needs commands for another reason.
3. **Admit such a review without the proof.**
   - Cons: a review nobody can show to have read the change counts like one that did.

## Decision
**An Agent whose tools are `read`, `grep`, `find`, `ls` and `bash` runs on a CLI backend with every call judged. So does an
issued request of a reviewer or of the spec check.**

- **It works where a Pi child would,** in the project itself or in a worktree, and not in a copy. As for a Pi reviewer,
  its commands are guarded there and not confined.
- **It gets no tool that writes,** and a call of one is refused also when a program makes it all the same.
- **What the model was not shown counts as not read.** Both programs shorten a long output. An implementer's proves what a
  test run printed, so Loom takes the hook's result and puts back what was cut. An Agent that reads proves what its model
  saw, so its result is the text the stream says the model got. The hook cannot tell that: for an output of 60,013
  characters `claude` 2.1.354 gave the hook 30,000 and the model a preview of 2,245, and with the limit of its
  environment raised the hook got all of it and the model still the preview. A page cut short earns no coverage, and the retry names it.
- **Each is asked for as much as it can show.** The setting `bashOutputMaxChars` lets `claude` show its model 128,000
  characters. `agy` 1.6.1 cuts above about 10 KB, which is less than one page of a packet, so it is told to ask for pages of
  4,096 units.
- **No command gets a terminal.** `agy` runs commands in one, where `git log` would wait for a key. ADR-0186 takes it away
  through the file that confines a worktree. Nothing is confined in the project, so there bash reads that script itself.
- **Another backend may follow until a command has run,** as for a Pi child, since a command may have changed something.
  After that the failure is returned, and what Loom issued it issues again. A run whose two witnesses disagree is the task's
  failure. A model the program does not know is not held against its other models; a program that cannot start is
  ([ADR-0211](ADR-0211-an-outage-may-be-of-one-model-and-the-launcher-keeps-them-all.md)).
- **It gets no command it was not given.** An issued reviewer whose Agent has no `bash` is refused: nothing would show what
  it read.
- **The answer is text.** A request rendered for a Pi model that answers through a tool is still refused here. Loom renders
  the request for the route it chose, so this happens only when the route changed in between.
- **Still on Pi models:** the hunters and the critic of a security audit when their request is issued, a phase that writes
  its document (until [ADR-0196](ADR-0196-agy-and-claude-write-the-documents-of-planning.md)), and any Agent outside Loom's implementers that has a tool to write with.

## Consequences
- `/backends review only claude` reviews on Claude, and a review by a second vendor's model is a row away.
- On `claude` 2.1.354 with Sonnet and on `agy` 1.6.1 with Gemini, one issued review each of a diff of 73,701 units was
  admitted with full coverage and found the one planted defect. `claude` took 29 and 39 seconds in two runs, `agy` 90 and 191.
- `agy` needs about twice as many calls for the same packet.
- `claude` opens only files of the project with its own tool. It prints the rule files of Loom with a command.
