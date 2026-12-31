# Loom hooks (Claude Code)

`hooks/hooks.json` binds Claude Code lifecycle events to the shell shims under `hooks/scripts/`. Every shim delegates each call to one engine handler — `bun --cwd=/ …/engine/src/cli.ts <hook-type> <handler>` — and carries no policy of its own beyond its skip rule and its failure posture. It starts bun in `/` and names the session's directory in `LOOM_SESSION_DIRECTORY`, because bun runs what a bunfig.toml in its directory preloads ([ADR-0229](../docs/adr/ADR-0229-a-hook-starts-no-runtime-in-the-repository.md)). `cli.ts` is a launcher: when the State File is pinned to an engine revision the Engine Store holds, it runs that materialized engine's routed CLI (`cli-main.ts`) instead of the checkout's ([ADR-0115](../docs/adr/ADR-0115-a-pinned-taskgraph-runs-its-materialized-engine.md)). The engine owns every decision; `engine/tests/machine/hooks-sync.test.ts` pins every route a shim invokes into the closed routing table (`KNOWN_HANDLERS` in `engine/src/handler-routes.ts`), so a shim that outlives its handler fails the suite. The Pi adapter binds the same events natively (`pi/extension.ts`); a parity test requires both harnesses to decide identically.

Hooks act only while a run is active: most shims drain stdin and start nothing when no TaskGraph can govern the session. Which one does is the engine's decision, made from the directory the session works in; `CLAUDE_PROJECT_DIR`, where the session was launched, is not asked. The shims share `scripts/session-graph.sh`, whose `no_session_graph` only rules a graph out: it looks in every place the engine would, and anything it cannot rule out starts the engine, which then blocks nothing if no graph governs ([ADR-0220](../docs/adr/ADR-0220-a-hook-script-only-rules-a-taskgraph-out.md)). A new shim that skips without a graph uses it as `if no_session_graph; then …`, and one under `set -e` sources it with `|| true`. A new place the engine looks in has to be added there too; `engine/tests/e2e/shim-session-graph.test.ts` fails until it is.

## PreToolUse

| Matcher | Script → handler | What it does | Crash |
|---|---|---|---|
| `Task\|Agent\|subagent` | `validate-phase-order.sh` → `pre-tool-use validate-phase-order` | A spawn must name the active phase's agent and meet the phase's artifact prerequisites | blocks |
| `Task\|Agent\|subagent` | `validate-task-execution.sh` → `pre-tool-use validate-task-execution` | Expands the implementation-brief marker into the rendered brief, states the answer format of a role whose prompt the parent wrote ([ADR-0214](../docs/adr/ADR-0214-a-request-states-the-format-of-the-answer-the-engine-parses.md)) and runs every spawn veto and the reservation. With no State File, a spawn of such a role goes to `pre-tool-use state-answer-format` instead, which adds the format and enforces nothing | blocks; `state-answer-format` non-blocking |
| `Task\|Agent\|subagent` | `validate-template-substitution.sh` → `pre-tool-use validate-template-substitution` | Enforces the template-substitution rules on the spawn's prompt | blocks |
| `Task\|Agent\|subagent` | `validate-agent-model.sh` → `pre-tool-use validate-agent-model` | The spawn's model must match the Task's declared model profile | blocks |
| `Task\|Agent\|subagent` | `validate-agent-skill.sh` → `pre-tool-use validate-agent-skill` | The spawn must carry its required Skill | blocks |
| `Edit`, `Write`, `MultiEdit` (one entry each) | `block-direct-edits.sh` → `pre-tool-use block-direct-edits` | The parent session cannot edit files while a run is active; changes go through attributed Agents | blocks |
| `Edit`, `Write`, `MultiEdit` (one entry each) | `enforce-phase-tools.sh` → `pre-tool-use enforce-phase-tools` | The Guarded Skill Machine's phase gate: an enforced tool outside its phase is denied, deny-by-default | blocks |
| `Bash` | `guard-state-file.sh` → `pre-tool-use guard-state-file` | The Bash guard over protected state: the State File, ledgers, bindings and run directories, judged through the shared shell grammar | blocks |
| `Bash` | `guard-subagent-authority.sh` → `pre-tool-use guard-subagent-authority` | A subagent may write only its audit and orchestration-authority surfaces | blocks |
| `Edit\|Write\|MultiEdit\|Bash` | `rules-gate.sh` → `pre-tool-use rules-gate` | Blocks code mutation until the Loom rules and Skills are in the caller's context and adherence is stated | blocks |
| `Edit\|Write\|MultiEdit\|Bash` | `guard-red-then-green.sh` → `pre-tool-use guard-red-then-green` | Refuses an implementation attempt's first write to a Task implementation file while its ledger epoch records no qualifying red run, naming the run to make (ADR-0124) | non-blocking (fails open: stop judges I6) |
| `Read\|Grep\|Glob\|LSP` | `ready-attempt-worktree.sh` → `pre-tool-use ready-attempt-worktree` | An implementation agent with a worktree of its own reads it only once Loom has copied the main tree's uncommitted work into it, which this does when no other hook has (ADR-0167). Starts no process for any other read | blocks |

## SubagentStart / SubagentStop

| Event | Matcher | Script → handler | What it does | Crash |
|---|---|---|---|---|
| SubagentStart | `*` | `mark-subagent-active.sh` → `subagent-start mark-subagent-active` | Binds the subagent: roster line, machine epoch, write grant on Pi | non-blocking: Claude Code starts the subagent whatever this hook answers, and shows its stderr to the user |
| SubagentStop | — | `dispatch.sh` → `subagent-stop dispatch` (timeout 300) | The stop dispatcher: routes the stopped agent to its settlement — phase advance, status, findings capture, unbind. Also runs with no graph where the session works, while a binding or a session's TaskGraph pointer is left | non-blocking |

## SessionStart

| Matcher | Script → handler | What it does | Crash |
|---|---|---|---|
| — | `confine-bash-session.sh` → `session-start confine-bash` | Has every Bash command of the session read `confine-bash.sh` first, which confines the ones run in an attempt's worktree (ADR-0167). When it cannot, it says so as a `systemMessage` on stdout, because nobody reads the stderr of a hook that succeeded | non-blocking |
| — | `cleanup-stale-subagents.sh` → `session-start cleanup-stale-subagents` | Sweeps subagent state idle past the shared TTL; never deletes the starting session or one whose TaskGraph still exists, and keeps one whose run binding names an open run for up to seven days more | non-blocking |
| `clear` | `resume-after-clear.sh` → `session-start resume-after-clear` | Re-injects the active run's context after `/clear` | non-blocking |
| `startup\|clear` | `lint-coverage.sh` → `session-start lint-coverage` | Reports the project's lint coverage state at session start | non-blocking |

## PostToolUse / PostToolUseFailure

| Matcher | Script → handler | What it does | Crash |
|---|---|---|---|
| `Task\|Agent` | `record-orchestration-spawn.sh` → `post-tool-use record-orchestration-spawn` | Records the spawn in the run's orchestration record | non-blocking |
| `Task\|Agent` | `surface-stop-check-notes.sh` → `post-tool-use surface-stop-check-notes` | Surfaces the agent's stop-check notes to the parent session | non-blocking |
| `Edit`, `Write`, `MultiEdit` (one entry each) | `lint-file.sh` → `post-tool-use lint-file` | The immediate lint tier after every edit; a violation blocks (fail-closed) | blocks: the edit stands, and the model is told that it was not linted |
| `Edit\|Write\|MultiEdit` (timeout 45) | `type-diagnostics.sh` → `post-tool-use type-diagnostics` | Advisory compiler diagnostics for TypeScript sources | non-blocking |
| `Read\|Edit\|Write\|MultiEdit\|Bash` | `record-evidence.sh` → `post-tool-use record-evidence` | Mints evidence-ledger facts from the tool call (the evidence ledger's minting shell); after a recorded write or green run that puts an implementation attempt's red-then-green order at risk, tells the model at once as `additionalContext` (ADR-0124) | non-blocking |
| PostToolUseFailure `Bash` | `record-evidence.sh` → `post-tool-use record-evidence` | The same recorder for a failed Bash call, whose exit and stderr the success event never carries | non-blocking |

## Failure polarity, precisely

Claude Code refuses a call on exit 2 and lets it through on every other failure of a hook. Three layers decide what happens when something is broken:

- **A crash outside the handler** (dynamic-import failure, stdin error) exits **2 (blocking)** for the PreToolUse gate routes listed in `FAIL_CLOSED_ROUTES` (`engine/src/handler-routes.ts`) and **1 (non-blocking)** for everything else. Exit 1 is non-blocking for a PreToolUse hook, so a gate route must never fail with it: a guard that crashes open is no guard.
- **An engine that reaches no verdict** (killed, aborted, hung for 300 seconds, or printing something that is no answer) refuses the call too. Every script whose Crash column above says `blocks` under PreToolUse starts its engine through `guard_verdict` of `scripts/guard-verdict.sh`, which turns all of that into exit 2 and a message ([ADR-0226](../docs/adr/ADR-0226-a-guard-that-reaches-no-verdict-refuses-the-call.md)). `lint-file.sh` does the same with 5 seconds: the edit is on disk by then, so the model is told that nothing checked it. A route that refuses nothing goes through `answer_or_pass`, which lets the call go ahead and names the cause. A script told to end hands the signal to its engine first and then refuses. A new guard sources it, ends in `guard_verdict <hook type> <route>` and `exit 2`, does not run under `set -e`, and has `"timeout": 330` and `"onFailure": "block"` in `hooks.json`. The last has Claude Code 2.1.295 and later refuse when the script itself dies or is missing; older versions ignore it. `engine/tests/e2e/guard-without-verdict.test.ts` holds every guard to this.
- **The shim's own failure posture**: when the runtime itself is unavailable (`CLAUDE_PLUGIN_ROOT` unset, `bun` off PATH) the gates fail closed with a stderr line — a guard that silently disables itself on PATH drift is no guard — while the recorders, the dispatcher and the SessionStart scripts fail open loudly: SubagentStop and SessionStart must never brick a session, but a silent skip says so on stderr (`confine-bash-session.sh` as a `systemMessage`). `guard-red-then-green` is the one PreToolUse guard that fails open, in the shim and in the handler: it only moves the I6 verdict stop gives earlier, so a guard that blocked on its own fault would deadlock a path stop accepts. It still says why: the shim on stderr, the handler as a `systemMessage` (and on stderr) for every call it could not judge, an unattributable caller and an unparseable session id included.

## Where the depth lives

- The engine-side view of every handler, and what each guards: [Architecture](../docs/architecture.md), especially the system map and the Bash guard.
- The evidence ledger these hooks feed: [Guarded Skill Machines](../machines/README.md).
- Operating the gates (the rules gate, edit-time feedback, advisory diagnostics): [Operations](../docs/operations.md).
- The mechanism-level map of the hook families and their guarantees: [Feature & Guard Map](../docs/feature-guard-map.md).
