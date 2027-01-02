#!/usr/bin/env bash
# Regenerate and install Loom's Antigravity CLI (`agy`) plugin (ADR-0233).
# Default target: `~/.gemini/config/plugins/loom` (`--global`).
# Pass `--workspace <dir>` to install into a single repository, or `--uninstall` to remove.
set -euo pipefail
LOOM_ROOT="$(cd -P "$(dirname "$0")/.." && pwd -P)"
exec env LOOM_SESSION_DIRECTORY="$(pwd -P)" bun --cwd=/ "$LOOM_ROOT/engine/src/cli.ts" helper agy-install "$@"
