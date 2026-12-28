# Remediation: stating a format enforces nothing (loom#377)

Source review: `rf-377a`, one critical, upheld by two lenses, one undecided.

## Root cause

Adding the format was tied to the route that enforces the gates. The shim had one branch for "needs text" and "needs
judging", and took it on a mention anywhere in the payload. Without a TaskGraph that armed the model rule and the other
spawn checks for spawns that had no gate before.

## Invariant

Without a TaskGraph, a spawn whose payload mentions no marker has the outcome it had before. The one exception is a
call whose own `subagent_type` is a Loom role marked `spawned` in `ANSWER_FORMATS`: its format follows its prompt. That
route adds text and refuses nothing. A payload that mentions a marker keeps the whole gate.

## Siblings

- Pi admits every batch whatever its text says, and adds the format by the entry's agent. It has no such branch.
- The other shims that match on a payload decide again from a parsed field, or only advise.
- The other spawn-gate shims exit without a TaskGraph.

## Evidence

540 spawns without a TaskGraph went through main's shim and this one: 491 gave the same outcome, 47 differed only in
the added text, and 2 gave the same refusal with another file descriptor number in it.
