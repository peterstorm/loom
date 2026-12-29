# ADR-0211: An outage may be of one model, and the launcher keeps them all

## Status
Accepted (2026-12-28). Amends [ADR-0180](ADR-0180-a-routing-target-may-list-backends-to-try-in-order.md), which records an outage for a
provider only, [ADR-0184](ADR-0184-claude-runs-implementers.md), which counts a `claude` that never got to work as out with every model,
and [ADR-0198](ADR-0198-agy-and-claude-interview-the-user.md), by which Loom wrote the outage of an interview into the launcher's file.
Amended (2026-12-29): a program that broke before it said a word is out with every model, a failure without an outage names its scope too,
and both programs look for `model-routing.json` in the same places.

## Context
A review of the whole routing found three gaps in what the two programs know of an outage.

- `agy` has a quota for each group of models. When one group was used up, its other models were passed over too, for up to a week.
- A model name that a program does not know took the program's other models with it for five minutes.
- An interview on a Pi model that met an outage told nobody. Loom started it itself and has no rule that reads a provider's error, so the
  Agent's next start met the same outage. An interview on a CLI backend wrote the launcher's file, so two programs kept one file.

The review also found that the two parsers of `model-routing.json` took different files, and that Loom refused a model id with a `/` in it,
as OpenRouter has them. A choice of such a model would have been dropped by Loom without a word, so the launcher refused it.

## Options Considered
1. **An outage names its scope, and the launcher records every one (chosen).**
   - Pros: the rule that reads an error exists once, in the launcher, where Pi's own error helpers are. One program writes the file.
   - Cons: in a session without the launcher an interview's outage is not recorded, and the next interview meets it again. Loom's other
     children need the launcher anyway.
2. **Loom gets a copy of the rule that reads errors.** Two copies that drift, as the two parsers did.
3. **Loom learns `agy`'s quota groups and records one outage per group.** The groups are `agy`'s and change without notice. A model of
   a spent group now costs one failed start, which ends in its own outage.

## Decision
**An outage is a backend's or one model's. The launcher keeps both, also for a child that Loom started itself.**

- **The key says which.** `backend-outages.json` holds an outage under the provider's name, or under the
  model's full name. A model is passed over for either.
- **A CLI backend says the scope itself.** A spent quota of `agy`, and a program that lacks the model or ended before that model began, are the model's.
  A program that could not start or ended without a word of its own, a refused login, a rate limit, a server that does not answer and the plan
  of `claude` are the backend's.
- **So does a failure that is no outage** (`backendFailed`, [ADR-0183](ADR-0183-agy-and-claude-run-read-only-subagents.md)). A program that could not start, that ended
  without a word of its own, that lacks something on this machine, or whose receipt does not hold, could do the task with none of its models:
  the task goes past them all. One that ended before its model began, or that lacks the model, may do it with another, which is tried next.
  Before, each further model of such a program cost the task one failed start.
- **Loom reports how its own child ended** on the event `subagent:child-ended:v1`: the provider, the model, the exit code, stderr and the messages,
  and for a CLI backend the outage it named. It leaves out its own words for the failure, which are no provider's error, and
  a Pi child that it ended itself, which may have said an error last that Pi was about to retry. The launcher reads
  the outage as in its own children, and records it.
- **A model name is cut at its first `/`.** The rest is the id, whatever it holds.
- **Both parsers take the same files,** and the shared contract holds examples of both kinds. A rule names the class of its parent. An exact
  model names its thinking level. In a pattern a `*` stands for a whole provider or a whole model and never for a part. `targets` may be left out.
- **Both look for the file in the same places:** the agent folder that Pi uses, then `~/.pi/agent`. Where neither has one, there are no rules: an
  Agent runs on its declared model, unless the operator chose another with `/backends`. A file that is there and cannot be used is an error, and
  no reason to look further. So is a link to a file that is gone: somebody moved it. Before, the launcher read only the first place and refused every
  subagent without a file there, and Loom ignored `/backends` where there was none.

## Consequences
- An older Loom says only that the backend failed. The launcher then tries its other models, as before. An older launcher reads a named scope as that same yes.
- Update Loom and the launcher together. An older launcher writes the scope of a CLI backend's outage into the file, where neither
  program then takes the entry for an outage, and it does not hear of an interview's. An older Loom knows no outage of one model, and
  reads a session's choice that names a model with a `/` in its id as no choice.
