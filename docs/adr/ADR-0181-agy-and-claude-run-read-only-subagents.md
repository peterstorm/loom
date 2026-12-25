# ADR-0181: `agy` and `claude` run read-only subagents

## Status
Accepted (2026-12-25). Amends [ADR-0180](ADR-0180-a-routing-target-may-list-backends-to-try-in-order.md): its last
consequence said that `agy` and `claude` are passed over until they get a launcher. This is that launcher.

## Context
The operator pays for subscriptions that Pi cannot use as a model provider: Google's terms allow the `agy` program to be
called and forbid its login in another program, and a Claude subscription is likewise used through the `claude` program.
Until now Loom had a separate tool for `agy`, `loom_agy_worker`, which a parent had to choose by name. It took no part in
routing or fallback, and its display was not that of a subagent.

Such a program returns an answer. It gives no Pi transcript, and it cannot call a Pi tool. Most of Loom settles a child by
one of the two.

## Options Considered
1. **Two backends of the normal `subagent` tool, reached through a port that Loom owns (chosen).**
   - Pros: rules, `firstAvailable` lists, `/backends` and the display work for them unchanged. One place knows how to run them.
   - Cons: without Loom in the session they cannot be used.
2. **Pi model providers for both.**
   - Cons: this is the use of the login that Google's terms forbid.
3. **Keep a tool of their own.**
   - Cons: every caller has to know which backend is up, so nothing falls back by itself.

## Decision
**A `model-routing.json` target whose provider is `agy` or `claude` runs the task on that program, signed in as the
operator. Only a task that needs nothing but reading and an answer goes there. `loom_agy_worker` is removed.**

- **Who may use them.** One pure rule decides (`core/cli-worker-request.ts`): every tool of the Agent must be `read`,
  `grep`, `find` or `ls`, and Loom must not settle it by files it wrote. An issued request is limited to
  `review-verifier-agent` and `security-verifier-agent`, whose answer is all there is to judge. They get their Context
  Packet as files, with the panel view where the task names one, and the program holds the answer to the role's schema.
  A security verifier goes there only when the worker's folder is the audited repository at the pinned commit. It could
  not read other source, and would call a real finding unproven.
- **When they may not.** A list passes them over and names the reason. A rule that names only one of them refuses the
  spawn (`backend-unfit`). The runner asks the same rule again. A generated Agent definition keeps its declared model under
  such a rule, since only the launch knows the task.
- **The port.** Loom answers the launcher on `loom:cli-worker:v1`: whether a program is signed in, why it cannot do a task,
  and a run. The launcher parses no output of either program.
- **Two facts about a failure.** A result says whether the backend should get more work (`outage`) and whether it was the
  backend that ended this run (`backendFailed`). Only the second moves the task to the next backend. A task that failed by
  itself after the week's share was used up has the first and not the second, and an aborted run never has the second.
- **Evidence.** A result carries `evidence: "agy-result"` or `"claude-result"`. Every step that needs a Pi transcript refuses it.
- **Read-only, for `claude`.** It runs in the real folder with three reading tools, confined to the repository, and loads
  no project or user setup. `ANTHROPIC_*` is removed from its environment, so it never bills a key in place of the plan. Google's key variables are removed
  for `agy` in the same way.
- **Read-only, for `agy`.** It has no such switch. It runs in a disposable worktree that carries the uncommitted changes and
  no customizations, with an agent, permission rules and a hook of ours. The hook's receipt must show that no other tool
  ran. A call the hook denied never ran, so it no longer discards the answer. Our own search server stands in for the
  search tools of `agy` 1.6.1, which do not work.
- **The operator keeps a share.** Once subagents find 80% of the week of the Claude plan used, `claude` counts as out until
  the week resets. `PI_CLAUDE_WEEKLY_SHARE` changes the percentage.
- **A program that hangs.** Both retry a full server without a word. A run that shows no answer in 3 minutes is stopped and
  recorded as an outage. Silence of 10 minutes, or an hour in all, stops it as the task's failure. A Pi that ends kills the
  workers it still has.

## Consequences
- With the local server and the parent's model down, a run's verifiers go on; its implementers and full reviewers still need
  a Pi model.
- A Refutation Panel on a second vendor's model is a routing rule away.
- `agy` needs a Git repository, and refuses to run beside global `agy` hooks or plugins of the operator's own. The task then
  goes to the next backend.
- A Pi that is killed outright (SIGKILL, power loss) can leave a worker running and `agy`'s disposable worktree behind.
- On macOS `agy` may keep its login in the keychain. Loom reads only the login file, so it then counts as not signed in.
- Both programs change without notice. The parsers read what `agy` 1.6.1 and `claude` 2.1.354 were seen to print; an unknown
  line is ignored, and a run without a result is a failure.
