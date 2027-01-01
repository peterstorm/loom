# Antigravity CLI (`agy`) feasibility probe

> **Follow-up direction (2026-12-18):** Loom steers from **Pi** and uses agy
> as a **headless worker backend** (`agy -p`), not as a harness parent. The
> probe below recorded the full agy harness contract; the active implementation
> spike lives in [`spike/SPIKE.md`](./spike/SPIKE.md) (resumable checkpoint log,
> wrapper + isolation helper + tests + first live evidence).

> Recorded 2026-12-18 against **agy 1.5.32** (from the `llm-agents` flake input),
> a personal Google account on the free **Antigravity Starter** quota
> (`Gemini 4 Hydrogen` models only), on a NixOS Linux desktop.
> Verdicts: [REPORT.md](./REPORT.md) · machine-readable:
> [recordings/probe-report.json](./recordings/probe-report.json) · recording
> index: [recordings/manifest.json](./recordings/manifest.json).

This probe establishes the harness contract Loom can rely on if Antigravity CLI
becomes a third harness adapter: plugin and hook discovery in headless `-p`,
the payload/decision contract for all six hook events, native subagent
lifecycle and lineage, `ask_question`, headless formats/flags, transcript
shape, and MCP/process environment.

## Layout

| Path | Role |
| --- | --- |
| `fixture/.agents/plugins/probe/` | Workspace plugin auto-discovered by `agy` without installation. Contains `plugin.json`, event hooks (`hooks.json`), an MCP server (`mcp_config.json`), two custom agents (`probe-agent`, `probe-asker`), and the `probe` skill. |
| `fixture/.../scripts/hook.mjs` | Probe hook for all six events. Logs every payload + process context to `$LOOM_PROBE_LOG_DIR/events.jsonl` (plus raw stdin to `raw.jsonl`) and returns decisions driven by `$LOOM_PROBE_LOG_DIR/control.json`. |
| `fixture/.../scripts/mcp-server.mjs` | Minimal stdio MCP server exposing `probe_echo`; logs its lifecycle and `tools/call` to `$LOOM_PROBE_LOG_DIR/mcp.jsonl`. |
| `probe.mjs` | Headless scenario driver (`001`–`031`). Copies the fixture into a throwaway workspace, writes per-scenario `control.json`, runs `agy`, and snapshots raw evidence into `recordings/<NNN>-<slug>/`. |
| `global-instructions.ts` | Asks whether Loom's agents are given `~/.gemini/GEMINI.md` (ADR-0183): `bun probes/antigravity-cli/global-instructions.ts <word that only that file has>`. Three live calls. |
| `global-customizations.ts` | Repeatable live isolation probe (ADR-0232): plants every non-MCP user-global customization surface (global plugin with hooks/rules/skills/agents, `plugins.json`, `hooks.json`, global rules/skills/agents/workflows, `skills.json`, `AGENTS.md`, `GEMINI.md`, `~/.agents/skills`, `~/.gemini/skills`, `~/.gemini/antigravity-cli/skills`) in a throwaway `HOME` and verifies that plain `agy -p` sees them and fires all 3 global hooks while Loom's isolated workers answer `NONE` with 0 global hooks fired. |
| `recordings/<NNN>-<slug>/` | Frozen raw evidence: `control.json`, `events.jsonl` (hook calls with payload + env/cwd/ppid + transcript metadata), `out.json` / `out.ndjson`, `err.txt`, `mcp.jsonl` when relevant, `transcripts/<conversationId>.jsonl`, TUI pane captures, and `metadata.json`. |
| `REPORT.md` | Verdicts for the nine probe question groups, Loom integration implications, risks, and what was not probed. |

`agy plugin validate fixture/.agents/plugins/probe` passes (with one advisory
that there is no logo). `agy plugin list` reports "No plugins installed." while
the workspace plugin is active — workspace auto-discovery is separate from the
installed-plugin registry.

## Hook controls (`control.json`)

`hook.mjs` reads `control.json` fresh on every invocation, so one fixture
exercises all decisions without reinstall:

| Key | Hook(s) | Output |
| --- | --- | --- |
| `deny: [{ tool, reason }]` | PreToolUse | `{"decision":"deny","reason":...}` (tool regex matched) |
| `overwrite: { tool, args }` | PreToolUse | `{"overwrite":...}` (shallow merge into tool args) |
| `autoApprove: true`, `autoApproveReason` | PreToolUse | `{"decision":"auto_approve","reason":...}` |
| `permissionOverrides: [resource,...]` | PreToolUse | `{"decision":"allow","permissionOverrides":[...]}` |
| `overwriteResult: "..."` | PostToolUse | `{"overwriteResult":...}` |
| `injectSessionStart`, `injectPreInvocation` | SessionStart / PreInvocation | `injectSteps: [{systemMessage:{systemMessage:...}}]` |
| `injectUserMessage` | PreInvocation | `injectSteps: [{userMessage:...}]` |
| `terminationBehavior` | PreInvocation | passed through |
| `injectPostInvocation`, `postInvocationTermination` | PostInvocation | `injectSteps` / `terminationBehavior` passed through |
| `stopContinue`, `stopContinueMax`, `stopContinueReason` | Stop | `{"decision":"continue","reason":...}` up to max |
| `crash: true` | any | exits 3 (proves fail-open) |
| `emptyStdout: true` | any | exits 0 without stdout (proves fail-open) |
| `sleepMs: N` | any | sleeps before responding (proves timeout fail-open) |

## Running the driver

```bash
node probes/antigravity-cli/probe.mjs --list
node probes/antigravity-cli/probe.mjs --only mcp-echo
# If agy is not on PATH (e.g. a concurrent profile switch):
node probes/antigravity-cli/probe.mjs --agy /nix/store/.../bin/agy --only mcp-echo,model-effort
```

The driver **calls the live model** and overwrites the matching recording
directories; it consumes Antigravity quota. Default run selects headless
scenarios except the slow `017-fail-open-timeout` (use `--slow`); interactive
scenarios `032`–`035` are manual and never run by the driver. `--dry-run`
prints commands without calling `agy`. The driver exits non-zero if any run
exited non-zero (e.g. `017` exits 3 under print timeout). It requires an `agy`
version with `transcriptPath`/`rootConversationId`/Stop lineage (tested on
1.5.32; docs say CLI ≥ 1.5.22 for the `rootConversationId` field).

## Manual interactive scenarios (`032`–`035`)

Run in a throwaway git-less directory containing the fixture `.agents` tree,
with `LOOM_PROBE_LOG_DIR` set to a fresh directory and `tmux` driving the TUI
(`agy --dangerously-skip-permissions`, 160×50 pane). First-run onboarding
(color scheme, ToS telemetry checkbox, workspace trust) appears once and is
stored in `~/.gemini/antigravity-cli/settings.json`.

- `032-tui-ask-question`: prompt `Call the ask_question tool ...`; the TUI
  renders the question UI; arrows + Enter select; `PostToolUse` returns
  `Duration: 11s\nA1: Beta`.
- `033-tui-subagent-question`: spawn `probe-asker` (whose `tools` lists
  `ask_question`) asking a question. The child blocks and the parent TUI shows
  `probe-asker has a question`; `ctrl+k` opens the answer pane, arrows + Enter
  answer it, and the child `PostToolUse` returns `Duration: 20s\nA1: Green`.
  The earlier attempt with `probe-agent` (which omits `ask_question` from its
  tools) failed in-child: "the ask_question tool is not available in this
  subagent's declared tools."
- `034-tui-clear`: `/clear` then a prompt starts a new conversation and fires a
  fresh `SessionStart`.
- `035-workspace-hooks`: a standalone `.agents/hooks.json` in a workspace
  (same hook-set schema as plugin `hooks.json`) fires in headless `-p` even
  without a plugin; hook cwd is `<workspace>/.agents` and `PLUGIN_ROOT` is
  unset.

## Prior art: existing Pi ↔ `agy` bridges

A quick web search found several third-party packages that put Pi above
Antigravity (as a model provider or delegation tool), mostly over ACP or
`stream-json`:

- [`ackneal/pi-agy-bridge`](https://github.com/ackneal/pi-agy-bridge) — ACP
  driver with a `stream-json` fallback; Pi keeps the conversation/tools.
- [`EstebanForge/pi-extensions` / `pi-antigravity-bridge`](https://github.com/EstebanForge/pi-extensions/tree/main/packages/pi-antigravity-bridge)
  — Gemini model provider + `AskAntigravity` delegation; ACP default,
  `stream-json` fallback.
- [`pi-agy-provider`](https://pi.dev/packages/pi-agy-provider),
  [`pi-antigravity`](https://github.com/Rahularya01/pi-antigravity) (ACP-only),
  [`pi-gravity`](https://pi-in-go.dev/catalog/pi-gravity/),
  [`@timmyjl12/pi-agy-bridge`](https://termo.ai/packages/@timmyjl12/pi-agy-bridge)
- [`@dmpunk/pi-agy`](https://www.npmjs.com/package/@dmpunk/pi-agy)
  (`agy_fleet` fan-out) and
  [`AChiabodo/pi-agy-subagent`](https://github.com/AChiabodo/pi-agy-subagent)
  (headless delegation returning a structured result),
  [`pi-antigravity-acp-subagent`](https://npm.io/package/pi-antigravity-acp-subagent)

These are Pi→`agy` bridges; Loom's direction is `agy`→Loom orchestration via
plugin hooks/MCP. Their ACP/`stream-json` transports, streaming parsers and
permission/approval handling are useful prior art for Loom's headless child
launcher and interactive question channel. Inspect the source before building
those pieces; this probe did not audit them.
