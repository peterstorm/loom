# ADR-0191: The operator chooses backends by kind of work

## Status
Accepted (2026-12-26). Amends [ADR-0180](ADR-0180-a-routing-target-may-list-backends-to-try-in-order.md), whose session
choice was one entry to try first and the entries to leave out.

## Context
`model-routing.json` says which backends a child may launch on. It is a file, the same for every session. The operator
wants another mix per session, and often per kind of work: the main session on one subscription and every child on the
local model, or reviews on one model and implementers on another. ADR-0180 let them name one entry to try first, for all
children alike, and only where a rule used a list. An Agent whose rule keeps the parent's model could not be moved.

Both programs that decide a route must see the choice: the launcher starts the child, and Loom admits the batch.

## Options Considered
1. **Rows by kind of work and by Agent, layered on the config's list (chosen).**
   - Pros: one line says "reviews on this, everything else local". What is not said follows the config, fallback included.
   - Cons: two resolvers must layer the same way, so the contract both test grows.
2. **Rows for the Agents only.**
   - Cons: a review runs seven Agents. The operator would repeat one choice seven times and miss the eighth.
3. **A second routing config per session.**
   - Cons: a rule needs a parent class, a target and an id. It is a file to write, not a choice to make while working.

## Decision
**The operator sets backends for everything, for a kind of work, or for one Agent. A child's list is built from those rows,
the most specific first, on top of what the config gives it.**

- **Kinds of work** are `explore`, `plan`, `implement`, `review` and `verify`. Loom derives an Agent's kind from its catalog
  entry (`workKindOf`) and writes it in the generated Pi definition as `work`, where the launcher reads it.
- **A row** names backends in order. It puts them before the entries below it, or, when it is an *only*, in their place. An
  entry is tried once, where it comes first. So an *only* for everything with a row for reviews above it lets a review use
  that row's backends and the *only*'s, and nothing else.
- **A backend** is an entry by its name in the config, `parent`, or an exact model with its thinking level. A model needs no
  target in the config: it is available on the terms of ADR-0180, a saved login or a server that serves it now. A name the
  config has no backend for is refused by name, not skipped in silence.
- **Below the rows** is the rule's own route. A rule that names a list gives that list. A rule with one route gives that
  route and then what this parent's lists hold, so a choice has something to fall back to. A rule that keeps the declared
  model gives nothing.
- **Switching a backend off** takes it from every list, also where a row names it. Naming its model is no way around that:
  an entry is off when its own name is, when the exact model it launches is, or when it is a model the operator named and
  that belongs to a backend that is off, which for `claude`, `agy` and a served provider is every model of it. A rule with
  one route goes on to the lists when that very route is off. Any other switched-off backend changes nothing for it.
- **No choice, no change.** Without a row or a switched-off entry, a route is exactly what the config gives.
- **The carrier** is still `PI_BACKENDS_SESSION`: `{"off", "everything", "work", "agents"}`. Text of any other shape,
  the one of ADR-0180 included, is no choice.
- **A generated definition ignores the choice.** The file is every session's, and the launcher passes the route itself.
- **One contract.** `engine/tests/fixtures/routing-contract.json` holds the layering cases, and both programs run them.

The launcher alone lets one task name a backend, when the operator asks for it in words. That goes before the rows and never
past an *only*. It is refused for a task with an emission descriptor, whose route Loom has already admitted.

## Consequences
- Loom must be updated, and its Agents rendered again, before a launcher that writes the new shape: an older Loom reads it as
  no choice and admits another route than the launcher takes. A definition without `work` is refused as stale by this Loom,
  and an older launcher ignores the line.
- An *only* can leave an Agent without any backend, for instance the hunters of a security audit on `claude`. (Full reviewers
  were another until [ADR-0192](ADR-0192-agy-and-claude-run-reviewers-and-agents-that-run-commands.md), and planning until [ADR-0196](ADR-0196-agy-and-claude-write-the-documents-of-planning.md).) The batch is then refused with the reason. The launcher shows it before the operator chooses:
  `usualRefusal` of the CLI worker port tells why a backend can never do what an Agent is there for.
- `route-reachability.ts` gates the chosen route like any other.
