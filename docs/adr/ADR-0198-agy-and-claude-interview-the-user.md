# ADR-0198: `agy` and `claude` interview the user

## Status
Accepted (2026-12-26). Amends [ADR-0196](ADR-0196-agy-and-claude-write-the-documents-of-planning.md), which keeps an Agent
that asks the user questions on a Pi model.
Amended by [ADR-0211](ADR-0211-an-outage-may-be-of-one-model-and-the-launcher-keeps-them-all.md): the launcher records the outage an interview met.

## Context
Four planning Agents ask the user before they write: `specify-agent`, `clarify-agent`, `architecture-agent` and
`arch-interviewer-agent`. In Pi they run as a child that shows its questions in the parent's own dialogs, started with
`loom_interactive_subagent`. ADR-0196 left them there: `claude` and `agy` run without a terminal, so their own question tools
have nobody to ask. So `/backends only claude` still needed a Pi model for planning.

Both programs take tools from an MCP server that they start themselves, and both wait for a tool to answer.

## Options Considered
1. **A question tool of ours, whose calls open the parent's dialogs (chosen).**
   - Pros: one run from the first question to the document, and the same dialogs as for a Pi child. Each call is judged and
     recorded like any other.
   - Cons: a run now waits for a person, which its time limits must allow for.
2. **End the run with its questions, and start another with the answers.**
   - Cons: every round reads the codebase again, and the write grant is good for one run only.
3. **Keep these four on a Pi model.**
   - Cons: an operator with only a Claude or Gemini plan cannot plan with Loom in Pi.

## Decision
**An Agent that asks the user runs on a CLI backend when `loom_interactive_subagent` starts it, and asks through a tool that
Loom gives the program.** It is a judged run that writes its phase's document, as in ADR-0196, with one tool more.

- **The entry stays the same.** `loom_interactive_subagent` takes the route that is configured and starts a Pi child or a
  program. The plain `subagent` tool still refuses these Agents, since it cannot put a question to the user.
- **The program starts a small server with one tool, `ask_user`.** The server passes each call over a socket in the run's own
  folder to the session that started the run. That session checks the questions with the rules it has for a Pi child, opens
  its dialogs and sends the answers back. One call is asked at a time.
- **Loom's extension judges the call as `AskUserQuestion`.** It refuses it from every other judged Agent.
- **Time spent waiting for the user counts toward no limit of the run.** The program is told to wait a week, since each has a
  limit of its own that would drop the question.
- **A question closes with its asker.** When the call is cancelled, the program ends, the user aborts or the session shuts
  down, the dialog goes away. A dialog the user cancels is an answer, and the Agent is told so.
- **What is needed is known before the start.** The Agent holds a write grant, there is a user to ask, and its definition
  gives it commands. The grant is spent at the start, so a failed run goes to no other backend. An outage it met is recorded
  by the launcher ([ADR-0211](ADR-0211-an-outage-may-be-of-one-model-and-the-launcher-keeps-them-all.md)), and the Agent's next start then goes elsewhere.

## Consequences
- `/backends only claude` and `/backends only gemini` cover all of planning.
- `claude` 2.1.354 waits as long as `MCP_TOOL_TIMEOUT` says; it waited 40 minutes for an answer and used it. `agy` 1.6.1 gives up on a server's tool after 3 minutes, unless
  `timeoutSeconds` in the server's configuration says otherwise. With it `agy` waited 4 minutes for an answer and used it.
- `agy` finds the tool by itself, and does not start when an Agent's `tools:` names it. Its server is called `user`, so that
  the whole name stays within the 64 characters `agy` allows.
- After a call that is refused for its form, `agy` can take half a minute before it goes on.
- A program sees only the text of an answer. Dialogs that a Pi extension draws itself do not work here, as in a Pi child.
- A child that is stopped is now stopped in one way: by its abort. A Pi child that does not end is still killed after 5 seconds.
