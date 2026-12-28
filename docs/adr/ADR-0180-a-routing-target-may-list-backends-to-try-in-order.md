# ADR-0180: A routing target may list backends to try in order

## Status
Accepted (2026-12-25). Amends [ADR-0023](ADR-0023-pi-runs-local-only-and-releases-per-route.md): decisions 3 and 6 said
there is no fallback route. There is still none that Loom picks by itself; the operator may now write one.
Amended by [ADR-0191](ADR-0191-the-operator-chooses-backends-by-kind-of-work.md): the session's choice is set by kind of work and
by Agent, may name a backend the list does not hold, and applies to every rule.
Amended by [ADR-0183](ADR-0183-agy-and-claude-run-read-only-subagents.md): `agy` and `claude` have a launcher. Amended by [ADR-0211](ADR-0211-an-outage-may-be-of-one-model-and-the-launcher-keeps-them-all.md): an outage may be of one model.

## Context
A Pi child launched on the one local server or not at all. When that server was down, every spawn was refused, also in a
session whose own model was a working subscription. The operator had to edit `model-routing.json` by hand to go on.

ADR-0023 refused a fallback for a good reason: a silent one hides which model did the work. It also kept children off
cloud routes. The operator now wants a run to go on whenever any of their backends can take it, and to see which one did.

Two programs decide a child's route. Loom decides it to admit the batch, and Pi's `subagent` launcher decides it to start
the child. They each have their own resolver, and they had already drifted apart once.

## Options Considered
1. **An ordered list in the routing config, decided from observed facts by both programs (chosen).**
   - Pros: the order is written down and reviewed. A config without a list still never falls back. Both programs read the
     same facts, and one set of cases is tested in both.
   - Cons: two observations a moment apart can differ.
2. **Loom decides and hands the route to the launcher.**
   - Cons: the launcher also starts Agents Loom does not own, in sessions without Loom, so it needs the decision anyway.
3. **Retry on another backend only after a child fails.**
   - Cons: a dead route costs one failed child per spawn, and an issued emission request is spent.

## Decision
**A `model-routing.json` target may be `{"firstAvailable": [...]}`. The first backend in the list that is available is the
launch route. When none is, the batch is refused and every backend's reason is named.**

- **Entries.** An entry is the name of an exact or a served target, or `parent`: the parent session's own model. A list
  cannot hold another list, an entry twice, or nothing. No target may be named `parent` beside a list.
- **Available** means, in this order: not switched off for the session; no recorded outage for its provider; and then one
  of two proofs. A provider that some target is `served` by must serve that very model now. Any other provider must have
  a login Pi saved, in `auth.json` or as a key in `models.json`. A key found only in the environment is not a saved login.
- **Outages** are recorded by the launcher in the file backend-outages.json, in the cache folder of the Pi agent directory, each with the
  time it ends, for every provider that failed, or for one model of it
  ([ADR-0211](ADR-0211-an-outage-may-be-of-one-model-and-the-launcher-keeps-them-all.md)). Loom only reads them. A file or an entry that does not parse is no outage, and neither is one that ends more than
  eight days from now: a wrong clock or unit must not take a backend away for years. The cost is one launch that fails.
- **The session's choice** is the launcher's `/backends` command, held in `PI_BACKENDS_SESSION`: the entry to try first,
  and the entries to leave out. It changes the order of a list and never adds to it.
- **The gate.** A provider with no `baseUrl` that Pi is signed in to has no listing to probe. Such a route is admitted and
  reported as unverified with cause `signed-in`, and `LOOM_ROUTE_GATE=strict` refuses it. With no login it stays
  `unconfigured` and is refused. This holds for every route, also one a plain `parent` or exact rule gives, which was
  refused before.
- **Generated Agent definitions.** A definition that a list routes holds the Agent's declared model, whichever backend is
  up: a route that changes by the minute cannot be compared byte for byte. The launcher passes the route itself.
- **One contract.** `engine/tests/fixtures/routing-contract.json` holds the decisions both programs must make. The
  launcher runs a copy.

## Consequences
- A child that leaves the qualified local route returns its payload as final-message JSON, as ADR-0023 already has it.
- Should the two observations differ, an emission request fails its launch, because the launcher's route is not the one
  Loom admitted. A failed backend is in the outage file by then, so the retry is routed to the next one by both programs.
- A server that lists its model but cannot run it costs one failed launch each time its outage, a minute, has ended. A request without an emission descriptor runs on the launcher's route.
- A child that fails on its backend after Loom admitted it is started again by the launcher, on the next entry, without
  asking Loom. `LOOM_ROUTE_GATE=strict` therefore binds the first launch only. A Task that carries a write grant is not
  started again, since its first child spent the grant: it fails, and Loom issues it anew.
- A backend that is up but answers badly is not passed over. That is the Task's failure, not the backend's.
- Until [ADR-0195](ADR-0195-a-run-records-which-model-answered.md) Loom did not record which backend answered in the review evidence. A Refutation Panel that falls back to the model
  that wrote the review is therefore visible in the spawn's display and result only.
- `agy` and `claude` may be written in a list, and are passed over where [ADR-0183](ADR-0183-agy-and-claude-run-read-only-subagents.md) and its successors do not
  send the work to them.
