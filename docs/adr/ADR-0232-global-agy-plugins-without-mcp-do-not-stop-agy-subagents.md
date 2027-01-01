# ADR-0232: Global `agy` plugins without MCP servers do not stop `agy` subagents

## Status
Accepted (2027-01-01). Amends [ADR-0183](ADR-0183-agy-and-claude-run-read-only-subagents.md) and [ADR-0186](ADR-0186-agy-runs-implementers.md).

## Context
[ADR-0183](ADR-0183-agy-and-claude-run-read-only-subagents.md) (and [ADR-0186](ADR-0186-agy-runs-implementers.md) for implementers) refused to launch `agy` as a Pi subagent backend whenever any global `agy` customization directory or file existed under `~/.gemini/` or `~/.agents/` (with `~/.gemini/GEMINI.md` later exempted after live measurement). That blanket refusal prevented installing Cortex or Loom itself as global `agy` plugins under `~/.gemini/config/plugins/`, forcing per-repository wrapper scripts to copy plugins into every workspace instead.

Every Loom `agy` worker — both the read-only worker ([agy-worker-boundary.ts](../../pi/agy-worker-boundary.ts)) and the judged child ([agy-child-program.ts](../../pi/agy-child-program.ts)) — runs with `inheritCustomizations: false` and `inheritMcp: false`. Live measurement on `agy` 1.6.1 in an isolated throwaway `HOME` (populating every global location and comparing a plain `agy -p` control against an isolated agent) showed a sharp split:

- **Isolated (0 hooks fired, 0 tokens reached the model):** `~/.gemini/config/plugins/*` (hooks, rules, skills, agents), `~/.gemini/config/plugins.json`, `~/.gemini/config/hooks.json`, `~/.gemini/config/{rules,skills,agents,workflows}`, `~/.gemini/config/skills.json`, `~/.gemini/{AGENTS.md,GEMINI.md}`, `~/.agents/skills`, `~/.gemini/skills`, and `~/.gemini/antigravity-cli/skills`.
- **Not isolated (OS process still spawned at language-server startup):** `~/.gemini/config/mcp_config.json` and any global plugin's `mcp_config.json` (directly under `~/.gemini/config/plugins/` or referenced through `~/.gemini/config/plugins.json`). Even though `inheritMcp: false` hides their tools from the model, the language server still launches those server commands.

## Options Considered

1. **Narrow global customization refusal to global MCP server configurations (chosen).**
   - Pros: Unlocks global Cortex and Loom plugins under `~/.gemini/config/plugins/` while keeping Pi's `agy` worker backend working and fail-closed against any global MCP process execution.
   - Cons: Relies on `agy`'s `inheritCustomizations: false` contract continuing to isolate non-MCP global customizations across future upgrades.
2. **Keep refusing all global plugins and require per-workspace plugin copies.**
   - Cons: Forces shell wrappers to mutate every git repository before `agy` starts, breaks non-shell / Antigravity App / IDE launches, and does not work outside git repositories.
3. **Allow global MCP configurations too because `inheritMcp: false` hides their tools.**
   - Cons: Still executes arbitrary user MCP server processes during headless worker runs, which Loom cannot vouch for.

## Decision
**`observeAgyCustomizations` (`engine/src/utils/cli-machine.ts`) refuses `agy` as a subagent backend only when a global MCP configuration exists or cannot be proved absent.**

- **What is checked:**
  1. `~/.gemini/config/mcp_config.json` — opened with `O_NOFOLLOW` and bounded streaming reads up to `MAX_AGY_CONFIG_BYTES` (1 MiB, defined in `engine/src/core/agy-global-mcp.ts`). Absent, empty, `{}` or `{"mcpServers":{}}` is clean; any declared server or non-regular file (including symlinks or directories) refuses `agy`; duplicate JSON keys (`assertUniqueJsonKeys`), unknown top-level keys, unreadable, oversize or malformed JSON fails the check (without echoing raw JSON text that could hold secrets).
  2. `~/.gemini/config/plugins/` — absent or empty is clean; a non-directory root (including symlinks) or any symlink entry directly inside it refuses `agy`; direct `mcp_config.json` and each plugin subdirectory's `mcp_config.json` are judged by rule 1. Plugins without `mcp_config.json` (or with an empty one) are admitted.
  3. `~/.gemini/config/plugins.json` — absent or empty is clean; a non-regular file (including symlinks) refuses `agy`; parsed strictly (`parseAgyPluginsManifest` in `engine/src/core/agy-global-mcp.ts`), requiring `~`, `~/...`, or absolute paths with no `..` segments or backslashes (relative paths in global `plugins.json` fail closed because `agy` can resolve them against a workspace root). Walks `inherits` (failing closed on missing inherited manifests, cycles via `realpathSync.native`, inheritance depth > 16, or total manifest fan-out > 64) and `entries` (direct `mcp_config.json`, one level deep, plus any nested relative subpaths in `entries[].include_only` with symlink checks along every segment). Top-level and per-entry `exclude` (and `inherits[].include_only`) are strictly validated as trimmed string arrays and ignored during inspection so exclusions never weaken fail-closed checks.
- **Pure/shell split:** `engine/src/core/agy-global-mcp.ts` owns pure parsing (`classifyAgyMcpConfig`, `parseGlobalManifestPath`, `parseAgyIncludeSubpath`, `parseAgyPluginsManifest`) and `MAX_AGY_CONFIG_BYTES`, reusing `assertUniqueJsonKeys` in `engine/src/core/jsonc-text.ts`; `engine/src/utils/cli-machine.ts` owns bounded `O_NOFOLLOW` filesystem inspection.
- **Repeatable verification:** `probes/antigravity-cli/global-customizations.ts` re-measures isolation on future `agy` versions using a throwaway `HOME` that copies only auth files.

## Consequences

**Positive:**
- Global MCP-free `agy` plugins (including Cortex and Loom) coexist cleanly with Loom's Pi-to-`agy` subagent backend.
- The check stays fail-closed on global MCP servers, symlinks, duplicate JSON keys, relative or traversal manifest paths, malformed JSON, manifest cycles, depth/fan-out limits, and unreadable directories.

**Negative:**
- If a future `agy` release breaks `inheritCustomizations: false` for global hooks or rules, non-MCP global customizations would reach Loom's workers until `probes/antigravity-cli/global-customizations.ts` catches the regression.
- A disabled global plugin in `config.json` that still ships a non-empty `mcp_config.json` continues to block `agy` workers (conservative fail-closed choice).
