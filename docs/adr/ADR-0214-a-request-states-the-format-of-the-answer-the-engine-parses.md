# ADR-0214: A request states the format of the answer the engine parses

## Status
Accepted (2026-12-28). Closes loom#377. Leaves the decision of 2 December in
[ADR-0115](ADR-0115-a-pinned-taskgraph-runs-its-materialized-engine.md) as it is. Follows
[ADR-0212](ADR-0212-refutation-verifiers-answer-through-the-emission-tool.md) and
[ADR-0213](ADR-0213-the-architecture-panels-judges-are-an-issued-program.md), which let a verifier and a judge answer
through a tool.
Amended by [ADR-0220](ADR-0220-a-hook-script-only-rules-a-taskgraph-out.md): where the hook script cannot rule a
TaskGraph out, the engine chooses the gate.

## Context
A pinned run executes the engine of one revision. The definitions of its agents come from the installed plugin, which
follows the live checkout and may be older or newer. ADR-0115 accepted that mix because "it can only change the prose a
model reads". For some roles that was not true: the format of an answer the engine parses was stated only in the
agent's definition. When the parser and the definition came from different revisions, the agent followed its
instructions and the engine refused the answer. The attempt was spent, and the retry often met the same definition.

Reviewers do not have the problem. Their Context Packet carries the payload schema and the rubric. These roles did:

| Role | What the engine parses |
|---|---|
| spec-check | the footer; its format was stated only on the retry |
| Refutation Panel verifier, security verifier | a JSON verdict |
| architecture judge | a JSON verdict |
| architecture interviewer | the labelled lines of the digest |
| decompose | the Task graph JSON |
| security hunter, security critic | a JSON result |

Owner verification parses no agent's answer. A phase document is judged when its phase ends, and the refusal names what
is wrong ([ADR-0202](ADR-0202-a-phase-ends-only-when-the-later-phases-parser-accepts-its-artifact.md)).

## Options Considered
1. **State the format in the request, from the value the parser uses (chosen).**
   - Pros: the text and the parser come from one engine, so they cannot disagree. Nothing is refused.
   - Cons: some requests grow by a few lines.
2. **Resolve definitions from the pinned revision.** Rejected: Claude Code resolves `loom:<role>` from the installed
   plugin, and Loom cannot redirect it. Pointing the plugin at a revision is the user's install choice (ADR-0115).
3. **Refuse a spawn whose definition differs from the pin**, by revision or by content. Rejected: the checkout moves
   many times a day, so every running orchestration would stop at each update, mostly over prose that changes no
   answer. The operator would have to adopt the new engine each time.

## Decision
- `core/answer-formats.ts` holds `ANSWER_FORMATS`, a record over the Agent Catalog. Each role says where its format is
  stated: `issued`, `spawned`, `carried` (a packet or an implementation brief has it), `document`, or `unparsed`. A new
  role does not compile without an entry, and a test refuses a kind of role that is parsed and says nothing.
- **An `issued` format is part of the request's instruction**, on both attempts. The instruction reads it from the
  role's entry, so a role declared `issued` is always told.
- **A format never demands the final message where the request may name a tool.** A refutation verifier and an
  architecture judge are told what their "answer" is. The shape is the same on both routes, because the tool and the
  parser use one schema, and the request's last lines say whether to call the tool. So one text serves every route.
- **A `spawned` format is appended at the spawn boundary**, because the parent writes those prompts. Claude Code
  rewrites the call in `validate-task-execution`; Pi rewrites the task before its gates read it. A prompt that already
  has the format is left alone.
- **The text is built from what the parser runs.** `answerShape` writes a zod schema in a short notation, and a field it
  cannot describe is an error. The spec-check footer, the digest labels and the Task keys come from the constants their
  parsers read. Rules a type cannot say, such as "highest score first", or which lists each
  status of a hunter's unit needs, are a sentence or two beside the shape. A field that only a hand-written check reads
  has its form written beside that check, and tests hold the two together.
- **A reviewer's request does not change.** Its packet already states the format.
- **Without a TaskGraph, stating a format enforces nothing.** A security audit has no TaskGraph, so its hunters and
  critic would otherwise not be told. The hook script of `validate-task-execution` sends such a spawn to a route of its
  own, `state-answer-format`, which only adds text: no model, phase, template or duplicate check runs on a spawn that had
  none before. The route reads the spawned agent's name, so a prompt that mentions one of these roles is left alone, and
  so is another plugin's or project's agent of the same name. A payload that mentions a spawn marker still gets the
  whole gate. Where the script cannot rule a TaskGraph out, the engine makes the same choice (ADR-0220).
- **Decompose is told its key names, not its value forms.** Its parser reads each value by hand and runs no schema that
  a text could be built from; a second, written list of forms could drift from it. A refused decomposition names every
  wrong value, and the engine puts that list in the retry.

### Requests printed before the update
- **A marker** (`LOOM_REVIEW_REQUEST: <id>`) names the request, not its words. Both harnesses compose the text when the
  request is spawned, so it carries the format. The request id and the packet digest stay the same.
- **A full text** is printed where a marker is not allowed: the retry of a spec-check, a security verifier or an
  architecture judge.
  - Claude Code does not compare it. The agent runs with the text it was given, as before this change.
  - Pi compares it with a fresh render and refuses the spawn: `cannot dispatch issued request <id> (<role>, attempt 2):`,
    followed by the first line that differs, or by the retry frame it expected. This happens before anything is
    reserved, so no attempt is spent. `orchestration resume` for that run prints the request again, and that text is
    accepted. Accepting the earlier words too was rejected: the comparison is what proves that the engine wrote the
    prompt, and a list of old wordings would have to be kept for a case that ends with one command.

## Consequences

**Positive:**
- An older or newer agent definition can no longer leave an agent without the format the engine reads.
- Changing a schema changes what the agent is told, with no second text to edit.

**Negative:**
- The hunter's prompt grows most, because its result has three kinds of finding.
- A definition and a request can now state one format twice. When they differ, the request is right, and the definition
  misleads until the plugin and the engine agree again.
- What a definition says beyond the format, such as how to judge, still follows the installed plugin (ADR-0115).
- A decompose definition of another revision can still describe a value in a form this engine refuses. That costs a retry.
- A Pi run that has one of the three full-text retries open during the update needs one resume.
