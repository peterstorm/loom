# ADR-0183: `agy` and `claude` run read-only subagents

## Status
Accepted (2026-12-25). Amends [ADR-0180](ADR-0180-a-routing-target-may-list-backends-to-try-in-order.md): its last
consequence said that `agy` and `claude` are passed over until they get a launcher. This is that launcher. Amended by
[ADR-0192](ADR-0192-agy-and-claude-run-reviewers-and-agents-that-run-commands.md), which adds reviewers and Agents that run commands.
Amended by [ADR-0184](ADR-0184-claude-runs-implementers.md) and [ADR-0186](ADR-0186-agy-runs-implementers.md), which add implementers.
Amended (2026-12-29): Loom's own routing knows what this machine lacks, and a failure says whether another model of the program may do.
Amended by [ADR-0232](ADR-0232-global-agy-plugins-without-mcp-do-not-stop-agy-subagents.md): global `agy` customizations without MCP servers are isolated by `inheritCustomizations: false` and no longer stop `agy` subagents.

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
  A verifier that cannot read the source would call a real finding unproven, and that vote counts. So neither role goes there
  when a file its findings name is kept from the worker, or when none of them is in the repository. A security verifier
  needs the audited repository with no tracked file changed since the pinned commit, committed or not.
- **When they may not.** A list passes them over and names the reason. A rule that names only one of them refuses the
  spawn (`backend-unfit`). The runner asks the same rule again. What a program needs of the machine is such a reason too:
  `node` or `bun` on `PATH`, and for `agy` no global customizations of the operator's own. One pure rule judges it
  (`core/cli-machine.ts`) for the launcher's port and for the route that Loom admits. Before, Loom could send a verifier to
  an `agy` that could not run there. A generated Agent definition keeps its declared model under
  such a rule, since only the launch knows the task.
- **The port.** Loom answers the launcher on `loom:cli-worker:v1`: whether a program is signed in, why it cannot do a task,
  and a run. The launcher parses no output of either program.
- **Two facts about a failure.** A result says whether the backend should get more work (`outage`) and whether it was the
  backend that ended this run (`backendFailed`). Only the second moves the task to the next backend. A task that failed by
  itself after the week's share was used up has the first and not the second, and an aborted run never has the second.
  A program that ends before the model began, that lacks the model, or whose receipt does not hold has the second and not
  the first: it could not do this task, and may do others. The second also says whether the program's other models are worth a try
  ([ADR-0211](ADR-0211-an-outage-may-be-of-one-model-and-the-launcher-keeps-them-all.md)).
- **An answer that arrived counts.** A program that stays after its result is ended after 10 seconds, and one that then
  exits badly has still answered. For `agy` the receipt must hold all the same. A worktree that cannot be removed is
  reported with the answer, not in place of it.
- **Evidence.** A result carries `evidence: "agy-result"` or `"claude-result"`. Every step that needs a Pi transcript refuses it.
- **Read-only, for `claude`.** It runs in the real folder with three reading tools, confined to the repository, and loads
  no project or user setup. `ANTHROPIC_*` is removed from its environment, and for `agy` Google's key variables and those
  that name another gateway (`AGY_LLM_GATEWAY_*`), so that no key in the environment is billed in place of the plan. What the operator set up inside either program is theirs.
- **Read-only, for `agy`.** It has no such switch. It runs in a disposable worktree that carries the uncommitted changes and
  no customizations, with an agent, permission rules and a hook of ours. The hook's receipt must show that no other tool
  ran, and must hold every call `agy` itself reports: `agy` goes on without a hook that fails. A call the hook denied never
  ran, so it no longer discards the answer. Our own search server stands in for the search tools of `agy` 1.6.1, which do
  not work, and ends a search after 20 seconds. The hook and the server run on the absolute path of the operator's `node`.
- **The operator keeps a share.** Once subagents find 80% of the week of the Claude plan used, `claude` counts as out until
  the week resets. `PI_CLAUDE_WEEKLY_SHARE` changes the percentage.
- **A program that hangs.** Both retry a full server without a word. A run that shows no answer in 3 minutes is stopped and
  recorded as an outage. Silence of 10 minutes, or an hour in all, stops it as the task's failure,
  and so does more output than Pi can hold. A line that only says that the program tries again does not end the silence. A Pi that ends, also by
  Ctrl-C, kills the workers it still has.
- **An outage is dated by the program, within reason.** A reset more than 8 days ahead is not believed, as in ADR-0180. When
  no quota group names the model, `agy` counts as out only once every group is spent.

## Consequences
- With the local server and the parent's model down, a run's verifiers go on; its implementers and full reviewers still need
  a Pi model.
- A Refutation Panel on a second vendor's model is a routing rule away.
- `agy` needs a Git repository, and refuses to run beside global `agy` MCP server configurations (`~/.gemini/config/mcp_config.json` or a global plugin's `mcp_config.json`, [ADR-0232](ADR-0232-global-agy-plugins-without-mcp-do-not-stop-agy-subagents.md)). Non-MCP global customizations (including MCP-free plugins, hooks, rules, skills, agents, `AGENTS.md` and `GEMINI.md`) do not stop it because Loom's agents set `inheritCustomizations: false` and `inheritMcp: false`, measured on `agy` 1.6.1. `probes/antigravity-cli/global-customizations.ts` and `probes/antigravity-cli/global-instructions.ts` re-verify this on new `agy` versions. The task goes to the next backend when global MCP servers are present.
- `agy`'s worktree lacks ignored files, the files of submodules, and customizations such as `AGENTS.md` at the root and along
  the worker's folder. Its prompt says so. Customizations in other folders are still there as files, and `agy` does not load
  them. A repository nested in the folder and not tracked by it is copied whole, with the files that it ignores.
- Making that worktree holds up Pi while Git copies. Workers that start together make theirs one by one, with a turn for
  the display and for an abort in between; one copy of a large repository is still felt.
- A prompt is an argument of `agy`, which reads none from its input, so other users of the machine can see it in the process
  list. One over 100 kB is a file in the worktree instead. `claude` reads its prompt from its input.
- A Pi that ends while `agy` works leaves that worktree behind.
- A Pi that is killed outright (SIGKILL, power loss) can leave a worker running and `agy`'s disposable worktree behind.
- On macOS `agy` may keep its login in the keychain. Loom reads only the login file, so it then counts as not signed in.
- Both programs change without notice. The parsers read what `agy` 1.6.1 and `claude` 2.1.354 were seen to print; an unknown
  line is ignored, and a run without a result is a failure.
