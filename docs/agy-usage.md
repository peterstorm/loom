# Using Loom with Antigravity CLI (`agy`)

Loom ships a native Antigravity CLI (`agy`) plugin generator and fail-closed hook runtime over the same TypeScript orchestration engine used by Claude Code and Pi ([ADR-0233](adr/ADR-0233-antigravity-cli-is-a-native-loom-parent-harness.md)).

## What works on `agy`

Through the shared engine and `agy`'s native plugin hooks:

- all Loom slash commands and Skills rendered with expanded package paths (runbooks exceeding `agy`'s 24 KB inline body cap are split into `references/` under the skill directory);
- all 31 Loom subagents rendered for native `invoke_subagent` with explicit `Model` enforcement and SHA-256 integrity verification;
- parent rules gate (`core/rules-gate.ts`) with `CHECKPOINT` compaction slicing and exact `Showing lines A-B of N` line-span tracking;
- direct-edit blocks, protected state guards, phase order, template substitution, agent skill and TDD red-then-green guards;
- immediate lint and TypeScript diagnostics surfaced via `PostToolUse` `overwriteResult`;
- registered standalone review, Refutation Panel, Wave Gate, security audit and remediation programs with `LOOM_REVIEW_REQUEST` and `LOOM_IMPLEMENTATION_BRIEF` marker expansion, `Spawn Width` 8, and `harness: "agy"` request-bound capture;
- Child `Stop` checks holding implementation and phase subagents open via `{"decision": "continue"}`;
- native `ask_question` TUI bubbling for interactive phase agents (`specify-agent`, `clarify-agent`, `architecture-agent`, `arch-interviewer-agent`);
- zero MCP servers shipped in the plugin, preserving global isolation for Pi's `agy` worker backend ([ADR-0232](adr/ADR-0232-global-agy-plugins-without-mcp-do-not-stop-agy-subagents.md)).

## Installation

### Global plugin (recommended)

```bash
cd /absolute/path/to/loom
bash scripts/sync-agy-plugin.sh
```

This runs `bun --cwd=/ "$LOOM_ROOT/engine/src/cli.ts" helper agy-install "$@"` (defaulting to `--global`), which writes the generated plugin to `~/.gemini/config/plugins/loom/`. Re-run `scripts/sync-agy-plugin.sh` after pulling Loom updates.

### Workspace-scoped plugin

```bash
bun --cwd=/ /absolute/path/to/loom/engine/src/cli.ts helper agy-install --workspace /path/to/repo
```

This writes the generated plugin to `<repo>/.agents/plugins/loom/` with a `.gitignore` covering generated files.

### Uninstall

```bash
bun --cwd=/ /absolute/path/to/loom/engine/src/cli.ts helper agy-install --global --uninstall
```

`helper agy-install` refuses to overwrite or remove any directory that lacks a `.loom-generated` marker or is a symbolic link.

### Validate the installed plugin

```bash
agy plugin validate --strict ~/.gemini/config/plugins/loom
```

## Model policy and operator overrides

Every Loom semantic profile has an explicit `agy` model binding in `engine/src/core/model-profiles.ts`:

| Profile tier | Profiles | Default `agy` `Model` | Canonical `modelId` |
|---|---|---|---|
| `opus` tier | `implementation`, `architecture-finalize`, `panel-design`, `panel-judge`, `refutation` | `Gemini Neon (High)` | `gemini-4-neon-high` |
| `sonnet` tier | `general-review`, `focused-review`, `spec-check-review` | `Gemini Carbon (High)` | `gemini-4-carbon-high` |
| `haiku` tier | `mechanical` | `Gemini Hydrogen (Low)` | `gemini-4-hydrogen-low` |

Generated `agents/*.md` definitions omit frontmatter `model:` so `invoke_subagent`'s explicit `Model` argument pins both model and effort. Parent `PreToolUse` refuses missing or mismatched `Model` values (parent-model inheritance is forbidden).

To override defaults globally (`all`), by work kind (`work`), by profile (`profiles`), or by individual agent (`agents`) — precedence `agents > profiles > work > all > catalog default` — create `~/.gemini/config/loom-model-routing.json` (or point `LOOM_AGY_MODEL_ROUTING` to another path):

<!-- wire-example: none — operator model-routing override file for agy, parsed by engine/src/core/agy-model-routing.ts, not a Loom orchestration wire payload -->
```json
{
  "schemaVersion": 1,
  "all": "Gemini Carbon (High)",
  "work": {
    "review": "Gemini Carbon (High)"
  },
  "profiles": {
    "implementation": "Gemini Neon (XHigh)",
    "general-review": "Gemini Carbon (High)"
  },
  "agents": {
    "code-reviewer": "Gemini Neon (High)"
  }
}
```

Every override value must name a model in `AGY_MODEL_CATALOG` (`engine/src/core/model-profiles.ts`). A malformed, symlinked, oversize or unreadable routing file (or a missing file named explicitly via `LOOM_AGY_MODEL_ROUTING`) fails closed and blocks spawns until repaired.

## Spawning conventions

- **Bare agent names:** pass `TypeName: "<agent>"` (for example `code-reviewer`, never `loom:code-reviewer`).
- **Explicit `Model`:** pass the model returned by `spawn-batch` (`request.agy.Model`), `helper orchestration brief` (`agy.Model`), or `helper model-profiles agent --agent "<agent>"` (`agy.model`).
- **Markers:** pass printed `LOOM_REVIEW_REQUEST: <id>` and `LOOM_IMPLEMENTATION_BRIEF: <task>` markers unchanged in `Prompt`. Parent `PreToolUse` expands them via `overwrite` before the child starts.
- **Chunking:** engine-issued batches carry `spawnWidth: 8` and `spawnChunks` of at most 8 requests. Spawn one chunk at a time, wait for every child in the chunk to finish, then proceed to the next chunk or `resume`.
- **Interactive phases:** `specify-agent`, `clarify-agent`, `architecture-agent` and `arch-interviewer-agent` declare `ask_question` and ask the user directly in `agy`'s TUI.
- **Read-only agents:** Loom's 5 no-Bash agents (`arch-judge-agent`, `decompose-agent`, `plan-alignment-agent`, `review-verifier-agent`, `security-critic-agent`) have `run_command` strictly confined to read-only inspection commands by `agyReadOnlyCommandRefusal` in Child `PreToolUse`.
- **Attempt worktrees (`attemptWorktrees`):** Projects with `attemptWorktrees: true` in `.loom/verification-manifest.json` require per-attempt linked git worktree isolation with `hooks/scripts/confine-bash.sh` confinement (Claude Code or Pi). Under `agy`, spawning an implementation Task with `attemptWorktrees` enabled fails closed and rolls back the Task reservation; use Claude Code or Pi for worktree-isolated TaskGraphs, or run standalone reviews/main-tree orchestrations in `agy`.

## Troubleshooting

### Hook diagnostics

`hooks/scripts/agy-hook.sh` writes stderr diagnostics and crash details to `${XDG_STATE_HOME:-$HOME/.local/state}/loom/agy-hook.log`. Because `agy` treats non-zero exits from user/plugin hooks as fail-open, `agy-hook.sh` and `engine/src/agy-hook.ts` fail closed with exit 0 and `{"decision":"deny"}` on `pre-tool-use` or `{"terminationBehavior":"terminate"}` on `pre-invocation`.

### Stale or tampered agent definition

If a `PreToolUse` spawn fails with `does not match the active Loom package (stale or tampered); re-run helper agy-install`, regenerate the plugin with `bash scripts/sync-agy-plugin.sh`.
