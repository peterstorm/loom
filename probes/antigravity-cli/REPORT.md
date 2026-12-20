# Antigravity CLI feasibility probe — verdict report

**Date:** 2026-12-18 · **Tool:** `agy` **1.5.32** (from the `llm-agents` flake
input) · **Account:** personal Google OAuth, free Antigravity Starter quota
(`Gemini 4 Hydrogen` low/medium/high/xhigh only; weekly limit 74% → 49%
remaining during the probe) · **Host:** NixOS Linux desktop (auto mode
available) · **Evidence:** 35 recordings under `recordings/`; index in
`recordings/manifest.json`; machine-readable verdicts in
`recordings/probe-report.json`.

## Verdict

**Feasible: go for a Loom Antigravity adapter.** Headless `agy -p` loads a
workspace plugin without installation and fires all six hook events; hook
decisions cover deny/overwrite/inject/continue; native subagents have full
hook lifecycles and identifiable lineage; plugin MCP servers work; and
`--json-schema` enforces structured output. It is not a drop-in copy of the
Pi/Claude adapters: **hook execution failures fail open**, **`allow` is not
permission approval**, **native subagents settle asynchronously via
`send_message`**, **resumed conversations fire no `SessionStart`**, and
**headless `ask_question` silently returns an empty answer**.

| # | Question group | Verdict | Strongest recordings |
| --- | --- | --- | --- |
| 1 | Plugin/discovery & hooks in `-p` | **Yes** (workspace auto-load; plugin validate passes) | 006, 026, 035 |
| 2 | Exact hook payloads (parent/child, TUI/headless) | **Yes, with lineage caveat** (no `isSubagent`; use `conversationId != rootConversationId`) | all `*/events.jsonl`; 027, 028 |
| 3 | Hook decisions & failure modes | **Conditional** (deny/overwrite/auto_approve work; allow≠approval; fail-open) | 007–022 |
| 4 | `SessionStart` / `Stop` semantics | **Yes, with gotchas** (no SessionStart on resume; Stop fires mid-run and per turn) | 022, 023, 024, 032–034 |
| 5 | Subagent lifecycle, tools, models | **Yes, async settlement caveat** (result is `send_message`, not final text) | 013, 027–029, 033 |
| 6 | `ask_question` | **Interactive only** (headless returns empty `A1:`) | 029, 030, 032, 033 |
| 7 | Headless formats, schema, model/effort | **Yes** | 023–025, 031 |
| 8 | Transcript schema & availability | **Usable, undocumented** (live at Stop; absent at child SessionStart) | `*/transcripts/` |
| 9 | Env/process/MCP/lifetime | **Yes, with cwd/PLUGIN_DATA gotchas** | 026, 027, 028, 035 |

---

## 1. Plugin discovery and hooks in headless `-p`

- Workspace `.agents/plugins/probe/` (with `plugin.json` schema v1) is
  auto-discovered in `agy -p` with **no installation**. `agy plugin list` still
  says "No plugins installed." — workspace discovery is separate from the
  installed registry.
- All six hook events fire in `-p`: `SessionStart`, `PreInvocation`,
  `PreToolUse`, `PostToolUse`, `PostInvocation`, `Stop`.
- Plugin MCP (`mcp_config.json`) loads in `-p`; server tool `probe_echo` is
  exposed to the model and called via `call_mcp_tool` (recording 026).
- A plugin skill is invocable as `/probe` (recording 006). In this run the
  model read `skills/probe/SKILL.md` through `read_file` and followed the user
  suffix rather than emitting the skill's exact canned token — plugin skills
  are discovered and referenced, not blindly template-expanded. (Plugin
  `commands/` were not probed; Loom's 10 commands would need a component
  mapping check.)
- **Workspace `.agents/hooks.json` also runs in headless `-p`** without a
  trust prompt (recording 035). Hook cwd is `<workspace>/.agents`, and
  `PLUGIN_ROOT` is unset. This is the upstream untrusted-repo hook exposure
  (#1400): Loom cannot assume `-p` ignores repo hooks.
- `agy plugin validate fixture/.agents/plugins/probe` passes (advisory: add a
  logo).

## 2. Hook payload contract

Common payload keys (camelCase), present on every event, parent and child:

`artifactDirectoryPath, conversationId, cwd, hookEventName, lastUserInput,
modelName, rootConversationId, transcriptPath, workspacePaths`.

Event-specific keys observed across all recordings:

| Event | Additional keys |
| --- | --- |
| `SessionStart` | none (common fields only; `lastUserInput` is the initial prompt on new conversations, `""` in child conversations) |
| `PreInvocation` | `invocationNum`, `initialNumSteps` |
| `PostInvocation` | `invocationNum`, `initialNumSteps` |
| `PreToolUse` | `toolCall { id, name, args }`, `stepIdx` |
| `PostToolUse` | `toolCall`, `stepIdx`, `result` (string), `error` (string, `""` on success) |
| `Stop` | `executionNum`, `terminationReason`, `error`, `fullyIdle`, `continuationActive` |

- **Subagent lineage:** there is no `isSubagent` field (upstream #922). A child
  conversation has its own `conversationId` and `rootConversationId` equal to
  the parent's conversation id; parent events have
  `conversationId == rootConversationId`. Tool-name and payload key sets are
  otherwise identical between parent and child (68 child events across 7
  child conversations in recordings).
- **No `hookEventName` discrepancy, no snake_case fallback needed on 1.5.32.**
- `lastUserInput` is populated on tool and lifecycle events; child
  `SessionStart` has `""`.
- Hook process context (every recorded event):
  - plugin hook cwd = **plugin root** (directory containing `hooks.json`), not
    `payload.cwd`; workspace hook cwd = `<workspace>/.agents`.
  - `payload.cwd` = workspace root; `payload.workspacePaths` = `[workspace]`.
  - env: `PLUGIN_ROOT` set (plugin only), `PLUGIN_DATA` = `null` for a
    workspace auto-loaded plugin, `ANTIGRAVITY_CONVERSATION_ID` equals the
    payload's `conversationId` (parent or child), `GEMINI_PROJECT_DIR` and
    `GEMINI_SESSION_ID` are unset, `argv` is empty.
  - hook `ppid` is the `agy` process; concurrent child hooks can interleave
    (recording 028).
- **Transcript availability differs by event and role** (from recording
  metadata):
  - parent `SessionStart`: transcript file exists with 1 record (user input).
  - child `SessionStart`: transcript file does **not** exist yet.
  - parent `PreInvocation`/`PostToolUse`/`Stop`: exists and grows.
  - child `PreInvocation`: may not exist on the first invocation; exists from
    later steps; child `Stop`: exists with complete child records (4–6 lines).
  - `transcriptPath` always points at `…/transcript_full.jsonl`.

## 3. Hook decisions, injection, and failure modes

- **Deny** (007–010): works for `write_file`, `run_command`, and — important
  for Loom gates — `invoke_subagent` and `define_subagent` (the #640 concern is
  fixed on 1.5.32). The model receives the tool result text `tool call denied
  by pre-tool hook: <reason>`; **no `PostToolUse` fires**; the run finishes
  `SUCCESS` exit 0.
- **Overwrite** (011–013): shallow-merges args before execution, works on
  `write_file`, `run_command` (`CommandLine`), and `invoke_subagent` (`Prompt`,
  so marker expansion into child prompts is viable). The child saw the
  overwritten prompt; the tool result/model see `A pre-tool hook changed the
  arguments of this tool call before it ran. Changed: <keys>.`
- **`overwriteResult`** (014): PostToolUse replaces what the model sees
  (`REDACTED_RESULT_42` instead of `SECRET_OUTPUT_99`).
- **Injection** (001–004): `SessionStart`, `PreInvocation` (`systemMessage` and
  `userMessage`), and `PostInvocation` `injectSteps` are all visible to the
  model. Injected steps stay in conversation history (docs) — dedupe required.
  `invocationNum` is not a stable once-per-session counter: it increments per
  planner step within a turn and resets on new user turns / subagent wake-ups;
  `initialNumSteps` grows across turns and is >0 on a resumed conversation.
- **Termination / continue** (005, 022): `PostInvocation`
  `terminationBehavior: "terminate"` ends the loop and the `Stop` payload has
  `terminationReason: "TERMINAL_CUSTOM_HOOK"`. `Stop` returning
  `{"decision":"continue","reason":...}` injects the reason and re-enters the
  loop; the second `Stop` has `executionNum: 1` and `continuationActive: true`
  (the #1923 field is populated on 1.5.32).
- **Failure modes are fail-open** (015–017):
  - hook crash (exit 3) and empty stdout: tool executes, `PostToolUse` fires,
    run is `SUCCESS` — **a crashing Loom gate blocks nothing**.
  - hook timeout (configured 15 s): `agy` proceeds after ~15 s per hook.
    Because every event slept, six timed-out hooks plus the model exceeded the
    2-minute print timeout: exit 3, `status: ERROR`,
    `finished_reason: "print_timeout"`, partial response, tool still executed.
  - Loom safety hooks must catch internal errors and exit 0 with
    `{"decision":"deny"}` (per docs; only org hooks are fail-closed).
- **`allow` is not approval** (018–020):
  - In `--mode accept-edits` without `--dangerously-skip-permissions`, a
    PreToolUse returning `{"decision":"allow"}` lets the command fall through
    to normal permission checks; headless cannot prompt, so the action is
    **soft-denied**. The run still exits **0** with empty `response` and
    `denied_actions: [{"action":"command","display_name":"Bash"}]` in
    `out.json`; stderr carries a soft-deny notice; hook events stop after
    `PreToolUse` (no `PostToolUse`/`Stop`).
  - Returning `{"decision":"auto_approve"}` in the same mode allows the
    command (019). Loom's PreToolUse must therefore return `auto_approve` for
    engine-authorized calls that would otherwise need approval (or configure
    allow rules / skip permissions deliberately), and `deny` otherwise.
  - `{"decision":"allow","permissionOverrides":["command(echo PROBE_OVERRIDE_OK)"]}`
    did **not** rescue the same headless command (020); not probed further.
  - Headless default is auto mode since 1.5.7, which auto-approves workspace
    edits and safe commands, so most workspace writes never hit the approval
    path. `--mode plan` is prompt-level, not an enforcement gate: an explicit
    `write_file` succeeded under `--mode plan --dangerously-skip-permissions`
    (021). Use hooks/engine authority for safety, never plan mode.
  - Soft-denials and print timeouts are machine-detectable in JSON result:
    `denied_actions`, `status`, `error`, `finished_reason`.

## 4. `SessionStart` and `Stop` semantics

- `SessionStart` fires once per new conversation, immediately before the first
  invocation, for:
  - headless `-p` (parent); child conversations get their own `SessionStart`
    with `rootConversationId` = parent;
  - stream-json multi-turn input: once for the process's conversation (023);
  - TUI: when the **first prompt is submitted**, not at process launch;
  - `/clear`: a new conversation and a fresh `SessionStart` (034).
- **Resuming with `--conversation` fires no `SessionStart`** (024; consistent
  with #809). `PreInvocation` still fires with `initialNumSteps > 0`.
  (`--continue` not separately probed; expect the same.)
- **`Stop` is per turn, not per process:** headless `-p` once; stream-json
  input once per user turn (023: = 2); TUI after each user turn (032/033).
- **Subagents make parent `Stop` non-terminal:** while a native child is
  running, the parent emits `Stop` with `fullyIdle: false` after its
  `invoke_subagent` turn; the child's `Stop` fires when the child finishes; the
  parent wakes on the child's `send_message`, runs more invocations, and emits
  a final `Stop` with `fullyIdle: true` (observed 7 `fullyIdle:false` stops
  across recordings). Do not treat parent `Stop` as session completion.
- `terminationReason` observed: `NO_TOOL_CALL` (49) and
  `TERMINAL_CUSTOM_HOOK` (1). `USER_CANCELED` / #1348 not probed.
- For headless `-p`, the process stays alive through child completion and the
  final JSON `response` includes the child's message (027, 028).

## 5. Native subagents

- `invoke_subagent` payload args in 1.5.32: `{ Prompt, Role, TypeName }` (a
  single spec per call; `Workspace` optional per docs). Parallelism is several
  `invoke_subagent` tool calls in one planner step (028: two calls, two child
  conversations running concurrently). `Subagents: [...]` array form from docs
  was not observed in tool args.
- Parent `PostToolUse` for `invoke_subagent` returns text containing a JSON
  object with `conversationId`, `logAbsoluteUri` (points at
  `transcript.jsonl`), and `workspaceUris` (028). Stream-json `step_update`
  `subagent` steps carry `subagent_info.subagents`: `type_name`, `role`,
  `initial_prompt` while active, then `conversation_id`, `log_uri`,
  `workspace_uris` when created (027). This gives Loom a spawn-time mapping
  parent toolCall → child conversation.
- Child hooks: full lifecycle (`SessionStart` … `Stop`) with
  `conversationId` = child and `rootConversationId` = parent (027, 028, 033).
- **Result delivery:** the child's final visible assistant content is *not*
  the result delivered to the parent. The child calls the auto-provisioned
  `send_message` tool with `{ Message, Recipient }`; `PostToolUse` result is
  `Message sent to "<parentId>".`; the parent receives a system-message wake-up
  and continues. In the parallel run, a probe-agent child's transcript final
  assistant text was `Sent "ALPHA" to parent …`, while the delivered result
  was the `send_message` argument `ALPHA`. Loom settlement must read the
  child's `send_message` call (hook `PostToolUse` args, or transcript
  `tool_calls`) and/or the parent wake-up payload — not just the last
  assistant message.
- **Tool allowlists are enforced** (033, 029): a custom agent whose `tools`
  omit `ask_question` gets "the ask_question tool is not available in this
  subagent's declared tools"; `send_message` is auto-provisioned for subagents
  even when not listed. Docs warn an unmapped/misspelled tool name may hang
  the child (#1473) — untested.
- `define_subagent` can be denied (010). `manage_subagents` / `schedule` /
  `manage_task` were not exercised.
- **Models:** custom agent `model: inherit` inherited `gemini-4-hydrogen-high`;
  child `modelName` in hooks is the same concrete id. Docs say custom agents
  accept only tiers (`inherit`/`flash_lite`/`flash`/`pro`), and exact subagent
  model pinning is an open upstream gap (#1237/#2454). Free tier only exposes
  Hydrogen models, so paid-tier agent model behavior was not probed.
- `invoke_subagent` can be denied and has its `Prompt` overwritten by hooks
  (009, 013) — Loom can gate and expand child prompts at PreToolUse.

## 6. `ask_question`

- Tool args: `{ questions: [{ question, options: string[], is_multi_select? }] }`
  (options are display strings; the model sometimes bundles a description as
  `"A - First option"`; `is_multi_select` was optional/absent in one child
  call).
- **Headless:** `ask_question` executes and returns `"A1: "` — no user, empty
  auto-answer, no `Duration` prefix. The model then reports "NONE"/empty answer
  (030); child subagents in headless get the same empty `A1: ` (029). Loom
  must forbid/deny `ask_question` in headless roles or intercept it, never rely
  on it.
- **Interactive TUI** (032): renders a question screen (`1. Alpha`, `2. Beta`,
  `3. Write-in...`; arrows + Enter); answering writes `PostToolUse` result
  `Duration: 11s\nA1: Beta` (`Duration` included).
- **Child question bubbling** (033): an allowed child's `ask_question` blocks
  the child (`Blocked · AskQuestion`) and shows `probe-asker has a question` in
  the parent TUI; `ctrl+k` opens the answer pane; selecting `Green` gives the
  child `PostToolUse` result `Duration: 20s\nA1: Green`; the child then
  `send_message`s `Green` and both `Stop` events complete. This matches the
  docs and gives Loom a real (if TUI-only) interactive question path.

## 7. Headless CLI

- `-p` (alias `--print`), `--output-format text|json|stream-json`,
  `--print-timeout` (default observed 2m; accepts `45s`, `1m`, `2m`).
- JSON result fields observed: `conversation_id`, `status` (`SUCCESS`/`ERROR`),
  `response`, `duration_seconds`, `num_turns`, `usage`; conditionally
  `denied_actions` (soft-denied), `error` + `finished_reason` (print timeout),
  `json_schema` + `structured_output` (schema run). Exit 0 on success and on
  soft-denials; exit 3 on print timeout (`ERROR`, partial response, stderr has
  `AGY_ERROR` JSON).
- `--json-schema '<schema>'` enforces structured output: 025 returned both
  string `response` and parsed `structured_output { verdict:"pass", findings:[] }`,
  echoing `json_schema`; schema violation behavior was not probed.
- `--model` and `--effort low` are reflected in `init.model`
  (`gemini-4-hydrogen-low`) and `PreInvocation`/`Stop` `modelName`; without
  `--model`, `init.model` is null while hook `modelName` carries the actual
  model (`gemini-4-hydrogen-high`). `init` payload keys: `cwd`, `model`,
  `permission_mode` (`request-review` default, `always-proceed` under
  `--dangerously-skip-permissions`), `tools` (60 names).
- **`init.tools` advertises legacy names** (`write_to_file`,
  `replace_file_content`, `multi_replace_file_content`, `read_resource`,
  `read_url_content`, `notebook_edit`, `browser_*`, `ask_question`, …) while
  hook payloads and transcripts use canonical active names (`write_file`,
  `edit_file`, `read_file`, `run_command`). Match/gate on hook tool names, not
  on `init.tools`.
- `--input-format stream-json` (`--output-format stream-json` required):
  NDJSON `{"event":"user","message":{"content":"..."}}`; one process, one
  `init`, one `SessionStart`, `result` per turn, `Stop`/Pre/PostInvocation per
  turn, same `conversation_id` (023). Stream-json event types observed: `init`,
  `step_update`, `result`; `step_update` has `step_type` values
  `user_input`/`agent_response`/`tool`/`subagent` and `state` `ACTIVE`/`DONE`.
- `--conversation <id>` resume returns the same `conversation_id` and agent
  output; no `SessionStart` (024).
- `--settings` accepts a JSON object inline or a file path; `--mode` accepts
  `accept-edits`, `auto`, `plan`. Inline `{"agentMode":""}` was accepted, but
  workspace writes still succeeded in headless (auto is headless default;
  behavior of forcing default mode was not conclusively isolated).
- Free tier: only `gemini-4-hydrogen-{low,medium,high,xhigh}` appear in
  `agy models`; usage command reports weekly quota (dropped 25% during the
  probe's interactive/headless runs). Loom-scale use needs Google AI Pro or
  `GEMINI_API_KEY`.

## 8. Transcript

- Hook `transcriptPath`: `~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl`.
  `invoke_subagent` result/log_uri and stream-json `subagent_info.log_uri`
  point at sibling `transcript.jsonl`. The two files held the same records
  semantically (identical after `jq -S` normalization; raw byte lengths differ
  slightly, likely key order/whitespace).
- Records are JSONL with fields: `step_index, source, type, status,
  created_at, content, tool_calls` plus optional usage/error fields seen in
  transcripts (`input_tokens`, `output_tokens`, `cache_read_tokens`, `thinking`,
  `model`, `error`, `exit_code`).
- Observed `source`: `USER_EXPLICIT`, `MODEL`, `SYSTEM`, `SYSTEM_SDK`;
  `type`: `USER_INPUT`, `PLANNER_RESPONSE`, `GENERIC`, `SYSTEM_MESSAGE`,
  `ERROR_MESSAGE`; `status`: `DONE`, `ERROR`, `CANCELED`.
- **`tool_calls` args are objects on 1.5.32** (upstream #2473 described
  JSON-encoded strings; parser must accept both defensively). `content` is a
  string or null; `PLANNER_RESPONSE` tool-call steps have `content: null` and
  `tool_calls: [{name,args}]`.
- Parent transcript includes step 0 `USER_INPUT`; child transcript includes a
  `SYSTEM_MESSAGE` step 0 and the child's tool calls/`send_message`. Parent
  transcript later contains a `SYSTEM_MESSAGE` step carrying the child's
  message (subagent wake-up).
- **At `Stop`, the transcript fully reflects that turn** (parent and child)
  and is the reliable settlement read point. Child `SessionStart` has no
  transcript file yet; child's final assistant content is not the delivered
  result (read `send_message`), and transcript schema is undocumented (#2473).

## 9. Environment, process, MCP, concurrency

- Plugin hook env/context: `PLUGIN_ROOT` = plugin dir; `PLUGIN_DATA` = null for
  workspace-loaded plugins; `ANTIGRAVITY_CONVERSATION_ID` = payload
  `conversationId`; `GEMINI_PROJECT_DIR`/`GEMINI_SESSION_ID` unset; hook cwd =
  plugin root; `payload.cwd` = workspace root. Hook processes are spawned per
  event (different pid/ppid; ppid is `agy`).
- MCP server (026): started per `agy` process with `PLUGIN_ROOT` set,
  `PLUGIN_DATA` null, cwd = plugin root, persistent pid until stdin closes.
  Lifecycle order: `server/discover` (id 1) → `initialize` → `notifications/initialized`
  → `tools/list` → `tools/call` → `stdin-closed`. Tool exposed as
  `probe_echo`; hook/`call_mcp_tool` args are
  `{ ServerName: "probe_probe", ToolName: "probe_echo", Arguments: {...} }`
  (server name prefixed with plugin name), result is the MCP text content
  string. PreToolUse/PostToolUse matchers see `call_mcp_tool` (and docs say
  eager MCP tools appear as `mcp_<server>_<tool>`; not probed).
- Concurrent child conversations ran simultaneously with interleaved hook
  events (028); top-level concurrent `agy` processes were not probed.

---

## What this means for Loom

1. **Gate design must account for fail-open hooks.** A Loom PreToolUse hook
   that crashes, times out, or emits malformed JSON blocks nothing. Wrap all
   logic so internal errors still exit 0 with `{"decision":"deny"}`; the same
   applies to Stop/PreInvocation gates where "continue"/inject failures are
   silently ignored.
2. **Use `auto_approve` for Loom-authorized actions; `allow` is not enough.**
   In modes where a tool would prompt, return `auto_approve` (honoring
   explicit deny rules) for engine-approved calls and `deny` otherwise.
   Treat headless `denied_actions` + empty `response` + exit 0 as a failed
   action, not success; handle `status:ERROR`/`print_timeout` exit 3 partially.
3. **Launch policy for children:** either run with explicit permission rules /
   `--dangerously-skip-permissions` (Loom authority enforced by hooks), or
   `auto_approve` allowed calls. Do not use `--mode plan` as a safety gate.
4. **Subagent settlement is event-driven, not final-text-driven.** Correlate
   parent `invoke_subagent` `PostToolUse` (conversationId) or child
   `SessionStart` (`rootConversationId`) to map child→spawn; settle on child
   `Stop` with `fullyIdle: true` and extract the delivered `send_message`
   `Message` from child hook events/transcript. Ignore parent `Stop` events
   with `fullyIdle:false` during waits; parent wake-ups are new invocations.
5. **Session startup/resume:** inject context once on `SessionStart` for new
   conversations; on resumed/continued conversations (no `SessionStart`) use
   the first `PreInvocation` and a Loom state marker keyed by conversation id
   (and process start). Dedupe injections: PreInvocation fires per planner
   step, injected steps persist, and `invocationNum` is not a stable guard.
6. **Capability mapping for Loom's four interactive roles:** headless
   `ask_question` is unusable (empty `A1:`); the only working interactive path
   probed is the TUI (`ctrl+k` bubbling), which is full-screen and tmux-driven.
   Loom should either deny `ask_question` in headless roles and carry
   clarification through engine-mediated prompts/artifacts, use TUI sessions
   for those four roles, or use ACP (not probed; used by existing Pi bridges).
7. **Workspace hooks auto-run in `-p` (untrusted repo exposure #1400).**
   Loom must decide whether to run in repositories whose `.agents/hooks.json`
   or `.agents/plugins` are untrusted; the CLI did not prompt for trust in
   headless mode. Plan for sandboxing/trusted-root checks or a clean working
   environment.
8. **Hook cwd is not payload.cwd.** Resolve project root from
   `payload.cwd`/`workspacePaths` (or Loom's env/state), not `process.cwd()`.
   `PLUGIN_DATA` is null for workspace plugins — pass Loom state paths via
   environment or derive from the hook's own location.
9. **Tool-name translation:** hooks/transcripts use canonical names
   (`write_file`, `edit_file`, `read_file`, `run_command`,
   `invoke_subagent`, `send_message`, `call_mcp_tool`, `ask_question`);
   `init.tools` advertises legacy aliases (`write_to_file`,
   `replace_file_content`, …). Do not drive permission/matcher config from
   `init.tools`.
10. **Transcript schema is live enough for settlement at `Stop`, but treat it
    as undocumented:** absent at child `SessionStart`, `args` objects on
    1.5.32 (be tolerant of JSON-string args per #2473), parent `Stop` may be
    mid-run, and child result is in `send_message`, not final assistant text.
11. **Structured emission:** `--json-schema` produced parsed
    `structured_output` and echoed schema in JSON result; good for explicit
    reviewer-shaped outputs, but schema-violation/retry behavior was not
    probed.
12. **Model/effort:** `--model` and `--effort` are reflected in
    `init.model`/`modelName` for top-level runs; native child agents only
    inherit/tier (no exact pinning documented; #1237/#2454). Budget for paid
    quota (Pro or API key) for any real Loom workload; free tier is
    Hydrogen-only and our probe consumed a quarter of the weekly limit.
13. **Prior art:** the Pi↔`agy` bridges listed in `README.md` solve the
    inverse direction (Pi parent → agy), mostly over ACP or `stream-json`.
    Their transports, streaming parsers and permission/approval handling are
    worth mining when building Loom's headless child launcher and TUI/ACP
    question channel.

## Not probed / follow-ups

- ACP (`agy acp`) transport and whether it exposes richer approval/question
  events than hooks; worth comparing against existing Pi bridges.
- Installed plugin (`agy plugin install`): `PLUGIN_DATA` lifetime, hydration via
  `/hooks`, global `~/.gemini/config/hooks.json`, plugin updates.
- Loom's 10 commands mapping (Antigravity skills vs plugin commands) and
  plugin `rules/AGENTS.md` always-on rules.
- `--continue` vs `--conversation`; interactive user cancellation and #1348;
  multi-turn TUI resume with hooks; top-level concurrent `agy` processes.
- `permissionOverrides` semantics beyond the one failing combination;
  explicit allow/ask/deny rules; forcing default mode via settings in headless.
- `ask_question` answer shape for multi-select / write-in; headless
  `ask_question` interception via PostToolUse `overwriteResult`/deny.
- Subagent model tiers on paid plans; `define_subagent` allowed behavior;
  `manage_subagents`, `schedule`, `manage_task`, browser tools, eager MCP
  `mcp_<server>_<tool>` matchers.
- JSON schema violation handling; `stream-json` `--json-schema` final-result
  constraints; timeouts/retries on model-unavailable (`attempt 2/9` observed
  once in TUI).
- Transcript format differences across agy versions and #2473 final schema.
