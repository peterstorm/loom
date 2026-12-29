#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LOOM_DIR="$(dirname "$SCRIPT_DIR")"
TMP="$(mktemp -d)"
# Canonicalize: on macOS mktemp -d sits behind the /var → /private/var symlink,
# and the CLI's anchored primitives resolve the base once while the process CWD
# is always canonical — so the fixture must be canonical too.
TMP="$(cd "$TMP" && pwd -P)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/subagents" "$TMP/agent"

# Pi warns on stderr when a session has no model, and the check at the end
# allows no such line. A machine without a login (CI) therefore needs a model of
# its own. Nothing here sends a prompt, so this one is never called; its address
# is a closed local port, so a call by mistake reaches no provider.
cat > "$TMP/agent/models.json" <<'JSON'
{
  "providers": {
    "loom-smoke": {
      "baseUrl": "http://127.0.0.1:9/v1",
      "api": "openai-completions",
      "apiKey": "never-sent",
      "models": [{ "id": "never-called" }]
    }
  }
}
JSON

command -v pi >/dev/null || { echo "FATAL: pi not found" >&2; exit 1; }

# Run "$@" with a wall-clock cap. GNU `timeout` is unavailable on macOS, so
# fall back to a perl alarm — the alarm survives exec, and the RPC exchanges
# below self-terminate on stdin EOF anyway; the cap only bounds a hang.
run_with_timeout() {
  local seconds="$1"
  shift
  if command -v timeout >/dev/null 2>&1; then
    timeout "$seconds" "$@"
  else
    perl -e 'alarm shift; exec @ARGV or die "exec failed\n"' "$seconds" "$@"
  fi
}

{ sleep 10; printf '%s\n' '{"type":"get_commands"}'; sleep 2; } \
  | PI_CODING_AGENT_DIR="$TMP/agent" LOOM_SUBAGENT_DIR="$TMP/subagents" PI_OFFLINE=1 run_with_timeout 30 \
      pi --approve --mode rpc --no-session --no-context-files -e "$LOOM_DIR/pi/extension.ts" \
      > "$TMP/commands.jsonl" 2> "$TMP/commands.stderr"

# Pi attaches its RPC stdin consumer after extension/resource initialization;
# delay the request so a cold cache cannot race and drop the first JSONL record.
{ sleep 10; printf '%s\n' '{"id":"root","type":"bash","command":"printf %s \"$LOOM_PLUGIN_ROOT\""}'; sleep 5; } \
  | PI_CODING_AGENT_DIR="$TMP/agent" LOOM_SUBAGENT_DIR="$TMP/subagents" PI_OFFLINE=1 run_with_timeout 30 \
      pi --approve --mode rpc --no-session --no-context-files -e "$LOOM_DIR/pi/extension.ts" \
      > "$TMP/root.jsonl" 2> "$TMP/root.stderr"

cat "$TMP/commands.jsonl" "$TMP/root.jsonl" > "$TMP/rpc.jsonl"

node - "$TMP/rpc.jsonl" "$LOOM_DIR" <<'NODE'
const fs = require("node:fs");
const [file, loomDir] = process.argv.slice(2);
const messages = fs.readFileSync(file, "utf-8").trim().split("\n").filter(Boolean).map(JSON.parse);
const commandResponse = messages.find((entry) => entry.type === "response" && entry.command === "get_commands");
if (!commandResponse?.success) throw new Error("get_commands response absent");
const commands = commandResponse.data.commands;
for (const name of ["loom", "review-and-fix", "wave-gate", "skill:code-implementer", "skill:review-and-fix"]) {
  const command = commands.find((entry) => entry.name === name);
  const path = command?.sourceInfo?.path;
  if (!path) throw new Error(`missing rendered command ${name}`);
  if (!path.includes("/cache/loom-resources/")) throw new Error(`${name} loaded outside rendered cache: ${path}`);
  const content = fs.readFileSync(path, "utf-8");
  if (/\$\{?CLAUDE_PLUGIN_ROOT\}?/.test(content)) throw new Error(`${name} retained CLAUDE_PLUGIN_ROOT`);
}
const rootResponse = messages.find((entry) => entry.type === "response" && entry.command === "bash" && entry.id === "root");
if (!rootResponse?.success) throw new Error("LOOM_PLUGIN_ROOT bash response absent");
if (rootResponse.data.output !== loomDir) {
  throw new Error(`LOOM_PLUGIN_ROOT mismatch: expected ${loomDir}, got ${JSON.stringify(rootResponse.data.output)}`);
}
NODE

# Both launches are unmarked headless PARENTS (`--mode rpc --no-session`, no
# LOOM_PI_* marker), so the extension's one-time unmarked-launch notice
# (ADR-0067 G, `unmarkedSubagentLaunchNotice`) is their expected stderr: it
# must appear exactly once, and nothing else may.
UNMARKED_NOTICE='^loom\(pi\): this process was launched like a headless subagent \(--mode rpc, --no-session\) but carries no LOOM_PI_SUBAGENT/LOOM_PI_PARENT_PID marker, so Loom treats it as a PARENT'
for stderr in "$TMP/commands.stderr" "$TMP/root.stderr"; do
  notices="$(grep -cE "$UNMARKED_NOTICE" "$stderr" || true)"
  [ "$notices" = "1" ] || { echo "FATAL: expected exactly one unmarked-launch notice in $(basename "$stderr"), found $notices" >&2; cat "$stderr" >&2; exit 1; }
  others="$(grep -vE "$UNMARKED_NOTICE" "$stderr" || true)"
  [ -z "$others" ] || { printf '%s\n' "$others" >&2; exit 1; }
done
printf 'Pi resource discovery smoke test passed.\n'
