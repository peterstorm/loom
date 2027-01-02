#!/usr/bin/env bash
# Fail-closed shell wrapper for Loom's Antigravity CLI (`agy`) hooks (ADR-0233).
#
# `agy` treats non-zero exit codes, invalid JSON, or empty stdout from plugin
# hooks as fail-open. This shim therefore catches missing bun, crashes, invalid
# output, or timeouts and emits exit 0 + strict RFC 8259 protojson (`deny` on
# `pre-tool-use`, `terminate` on `pre-invocation`), appending diagnostics to
# `${XDG_STATE_HOME:-$HOME/.local/state}/loom/agy-hook.log`.
set -uo pipefail

EVENT="${1:-}"

# Fast-path skip during Cortex background extraction runs for non-gate events only.
if [[ "${CORTEX_EXTRACTING:-}" == "1" ]]; then
  case "$EVENT" in
    session-start|post-tool-use|stop)
      printf '{}\n'
      exit 0
      ;;
  esac
fi

LOOM_ROOT="$(cd -P "$(dirname "$0")/../.." && pwd -P)"
LOG_DIR=""
LOG_FILE=""
if [[ -n "${XDG_STATE_HOME:-}" ]]; then
  LOG_DIR="${XDG_STATE_HOME}/loom"
elif [[ -n "${HOME:-}" ]]; then
  LOG_DIR="${HOME}/.local/state/loom"
fi
if [[ -n "$LOG_DIR" ]]; then
  LOG_FILE="${LOG_DIR}/agy-hook.log"
fi

log_err() {
  [[ -n "$LOG_FILE" ]] || return 0
  mkdir -p -m 700 "$LOG_DIR" 2>/dev/null || return 0
  [[ ! -L "$LOG_DIR" && ! -L "$LOG_FILE" ]] || return 0
  printf '[%s] event=%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo now)" "$EVENT" "$1" >>"$LOG_FILE" 2>/dev/null || true
}

sanitize_json_text() {
  # Strip all control bytes (including \t, \r, \x1b ANSI escapes) and non-ASCII bytes
  # to guarantee valid RFC 8259 JSON regardless of Bun stderr or byte truncation.
  local cleaned
  cleaned="$(printf '%s' "$1" | LC_ALL=C tr '\n\r\t' '   ' | LC_ALL=C tr -cd '\040-\176' | head -c 240)"
  cleaned="${cleaned//\\/\\\\}"
  cleaned="${cleaned//\"/\\\"}"
  printf '%s' "$cleaned"
}

emit_fail() {
  local reason="$1"
  log_err "$reason"
  local escaped
  escaped="$(sanitize_json_text "$reason")"
  if [[ "$EVENT" == "pre-tool-use" ]]; then
    printf '{"decision":"deny","reason":"BLOCKED: Loom agy hook failed closed (%s)"}\n' "$escaped"
  elif [[ "$EVENT" == "pre-invocation" ]]; then
    printf '{"injectSteps":[{"errorMessage":{"userMessage":"BLOCKED: Loom agy PreInvocation hook failed closed (%s)"}}],"terminationBehavior":"terminate"}\n' "$escaped"
  else
    printf '{}\n'
  fi
  exit 0
}

if ! command -v bun >/dev/null 2>&1; then
  LOOM_WHY="bun is not in PATH"
  emit_fail "$LOOM_WHY"
fi

case "$EVENT" in
  session-start) TIMEOUT_SECS=55 ;;
  pre-invocation) TIMEOUT_SECS=25 ;;
  pre-tool-use) TIMEOUT_SECS=55 ;;
  post-tool-use) TIMEOUT_SECS=55 ;;
  stop) TIMEOUT_SECS=295 ;;
  *) TIMEOUT_SECS=55 ;;
esac

STDOUT_FILE=""
STDERR_FILE=""
cleanup() {
  rm -f "${STDOUT_FILE:-}" "${STDERR_FILE:-}"
}
trap cleanup EXIT INT TERM

STDOUT_FILE="$(mktemp "${TMPDIR:-/tmp}/loom-agy-hook.XXXXXX")" || emit_fail "mktemp stdout failed"
STDERR_FILE="$(mktemp "${TMPDIR:-/tmp}/loom-agy-hook-err.XXXXXX")" || emit_fail "mktemp stderr failed"

if command -v timeout >/dev/null 2>&1; then
  LOOM_SESSION_DIRECTORY="$(pwd -P)" timeout -k 1s "${TIMEOUT_SECS}s" bun --cwd=/ "$LOOM_ROOT/engine/src/agy-hook.ts" "$EVENT" >"$STDOUT_FILE" 2>"$STDERR_FILE"
  STATUS=$?
else
  # Portable POSIX process-group watchdog fallback (macOS without GNU timeout),
  # mirroring hooks/scripts/guard-verdict.sh so stdin reaches bun and no leaked
  # sleep process can keep stdout open past agy's hook timeout.
  set -m
  LOOM_SESSION_DIRECTORY="$(pwd -P)" bun --cwd=/ "$LOOM_ROOT/engine/src/agy-hook.ts" "$EVENT" <&0 >"$STDOUT_FILE" 2>"$STDERR_FILE" &
  CHILD_PID=$!
  (
    measured=0
    sleep "$TIMEOUT_SECS" || measured=1
    trap 'exit "$measured"' TERM
    kill -TERM -- "-$CHILD_PID" 2>/dev/null || true
    sleep 1
    kill -KILL -- "-$CHILD_PID" 2>/dev/null || true
    exit "$measured"
  ) </dev/null >/dev/null 2>&1 &
  WATCHER_PID=$!
  wait "$CHILD_PID" 2>/dev/null
  STATUS=$?
  kill -TERM -- "-$WATCHER_PID" 2>/dev/null || true
  WATCHER_RC=0
  wait "$WATCHER_PID" 2>/dev/null || WATCHER_RC=$?
  if [[ "$WATCHER_RC" -eq 0 ]]; then
    STATUS=124
  elif [[ "$WATCHER_RC" -eq 1 ]]; then
    STATUS=125
  fi
  if [[ "$STATUS" -ne 0 ]]; then
    kill -KILL -- "-$CHILD_PID" 2>/dev/null || true
  fi
  set +m
fi

if [[ -s "$STDERR_FILE" && -n "$LOG_FILE" ]]; then
  mkdir -p -m 700 "$LOG_DIR" 2>/dev/null || true
  if [[ ! -L "$LOG_DIR" && ! -L "$LOG_FILE" ]]; then
    cat "$STDERR_FILE" >>"$LOG_FILE" 2>/dev/null || true
  fi
fi

if [[ "$STATUS" -ne 0 ]] || [[ ! -s "$STDOUT_FILE" ]]; then
  ERR_SUMMARY="$(head -c 240 "$STDERR_FILE" 2>/dev/null || true)"
  emit_fail "exit=${STATUS} ${ERR_SUMMARY:-empty stdout}"
fi

# Lightweight outer-brace smoke check (engine/src/agy-hook.ts serializes valid single-object JSON) so non-JSON text cannot fail open.
TRIMMED_OUT="$(tr -d ' \t\r\n' <"$STDOUT_FILE" 2>/dev/null || true)"
if [[ "$TRIMMED_OUT" != \{*\} ]]; then
  emit_fail "non-JSON hook stdout"
fi

cat "$STDOUT_FILE"
exit 0
