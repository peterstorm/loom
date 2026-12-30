# ADR-0226: A guard that reaches no verdict refuses the call

## Status
Accepted (2026-12-30). Extends [ADR-0003](ADR-0003-fail-closed-error-handling.md) to the process a guard runs in. Keeps the
exceptions of [ADR-0124](ADR-0124-the-red-then-green-order-is-held-at-the-write-that-would-break-it.md) and
[ADR-0214](ADR-0214-a-request-states-the-format-of-the-answer-the-engine-parses.md).

## Context
On Claude Code each of Loom's blocking guards is a shell script that starts the engine. Claude Code refuses a tool call
on exit 2, or on a JSON answer that denies it. Every other outcome lets the call through: another status, a signal, a
timeout (600 seconds by default), output it cannot parse.

The documentation said "crash ⇒ block" for all eleven. That held for one kind of crash, an exception the engine catches
itself (`FAIL_CLOSED_ROUTES`). Each script ended in `exec bun …`, so the engine's end was the script's. Run for real with
an engine that ends in each way:

| The engine | All eleven guards, before |
|---|---|
| allows, or refuses with exit 2 | as it says |
| throws where `cli-main.ts` catches it | refused |
| is killed, aborts, or cannot load its own modules | **let through** |
| exits 0 having printed something that is no answer | **let through** |
| hangs | **let through** after 600 seconds |

Without `bun` or `CLAUDE_PLUGIN_ROOT`, six refused and the five spawn gates let the spawn through. Five scripts also read
a killed `cat` or `ls` of their own as "nothing to guard".

On Pi the guards run in process. `pi/extension.ts` turns a throw into a refusal, Pi refuses on a throw by itself too, and
a killed process takes the session with it. Nothing changes there.

Claude Code 2.1.295 added `"onFailure": "block"` for a hook: a failure to start, a status other than 0 or 2, a timeout and
output that does not parse then refuse the call.

## Options Considered
1. **A shared shell helper, and `onFailure` as well (chosen).** Each covers what the other cannot:

   | | Helper | `onFailure` |
   |---|---|---|
   | Claude Code before 2.1.295 | yes | no |
   | says which guard died, why, and what to do | yes | no |
   | ends a hung engine | yes | yes, at the hook's timeout |
   | the script itself is killed, missing or cannot fork | no | yes |
   | an object that is not valid JSON inside its braces | no | yes |
2. **`onFailure` alone.** Rejected: older versions ignore it, and its message names neither the cause nor a way out.
3. **The helper alone.** Rejected: nothing in a script can answer for the script's own death.
4. **A second process that watches the engine and parses its answer.** Rejected: it can be killed as the engine can, and
   costs another process start on every call.

## Decision
- **`hooks/scripts/guard-verdict.sh` is the one way a guard starts its engine.** `guard_verdict <hook type> <route>`
  passes on exit 2, and exit 0 with nothing or one JSON object printed. Everything else becomes exit 2 with a message.
- **A script told to end tells its engine.** The engine runs in a process group of its own, so SIGHUP, SIGINT and SIGTERM
  are handed on. The engine ends what it runs (loom#544), and the script refuses.
- **Each guard ends in `exit 2` after that call**, so a helper that does not load refuses as well.
- **The engine has 300 seconds**, or `LOOM_GUARD_LIMIT_SECONDS` up to 320. A limit nothing can measure counts as reached. The longest wait a guard makes on purpose is 50 seconds
  (`PREPARATION_LOCK_WAIT`), and the rest is for copying a large tree. `hooks.json` gives each guard 330 seconds, so the
  guard's own message is what is seen. The limit needs no `timeout` command, which macOS lacks.
- **No runtime refuses, for all eleven.** Six had decided so. The spawn gates had decided nothing, and follow them.
- **`lint-file.sh` uses the helper too.** It runs after the edit and was meant to fail closed, but its 5-second limit ended
  it with a status Claude Code ignores. It keeps the limit, and now tells the model that the edit was not linted.
- **Two exceptions stay open.** `guard-red-then-green` has neither the helper nor `onFailure`: stop judges what it guards.
  `state-answer-format` refuses nothing, so `validate-task-execution.sh` ends with 0 when it fails (`answer_or_pass`), and a
  `systemMessage` names the cause.
- **The way out belongs to the user.** Guards bind only tool calls inside a session. The user repairs Loom from a terminal of
  their own, or starts one session with hooks off ([Recovery](../reference/recovery.md#a-guard-reaches-no-verdict)). The
  message sends the agent to the user. There is no new switch to turn a guard off, because an agent that is refused would
  look for it.

## Consequences
- A machine short of memory refuses calls, and says why, where it used to let them through unjudged.
- A broken engine refuses every call its guards cover until the user repairs it. That was already so for an exception the
  engine catches.
- With `onFailure`, a plugin directory that is gone refuses every edit, Bash command and file read of every session that
  loaded the plugin, with or without a TaskGraph. Restarting the session, or turning hooks off, ends it.
- Before 2.1.295 a script that is itself killed still lets the call through. An unknown field does not stop those versions
  from loading the hook: the schema in 2.1.232 drops it.
- Each guard that starts its engine costs 2 to 4 ms more, beside a real engine call of 175 ms. The scripts that ask for a machine
  binding no longer start `ls`, and are about 2 ms faster when there is nothing to guard.
- `mark-subagent-active` is no guard in this sense. Claude Code starts the subagent whatever a SubagentStart hook answers.
- `engine/tests/e2e/guard-without-verdict.test.ts` takes the guards from `hooks.json`, holds them to `FAIL_CLOSED_ROUTES`, and
  runs every script against an engine that ends in each of these ways.
