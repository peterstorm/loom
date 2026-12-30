# shellcheck shell=bash
# Sourced by the PreToolUse scripts that may refuse a call, and by lint-file.sh
# (ADR-0226). Claude Code heeds exit 2 and lets the call through on every other
# failure, so a guard whose engine was killed, crashed or hung would let through
# what nobody judged.
#
# guard_verdict <engine command> runs that command on this script's stdin and ends
# the script: with the engine's own verdict when it reached one, and otherwise with
# a refusal that says so. Follow it with "exit 2": should this file not load, the
# command is not found, and the script still refuses. A script that uses it must not
# run under "set -e", which ends it with a status Claude Code lets through. It must
# not be the last part of a pipe either, where it would end only that part.

# Seconds the engine may take, and seconds it then has to end by itself. hooks.json
# gives each guard longer than both together, so the refusal below is what is seen.
LOOM_GUARD_LIMIT=300
LOOM_GUARD_GRACE=2
[[ "${LOOM_GUARD_LIMIT_SECONDS:-}" =~ ^[1-9][0-9]*$ ]] && LOOM_GUARD_LIMIT="$LOOM_GUARD_LIMIT_SECONDS"

# What the refusal says of the call. A script sets its own after sourcing this file
# when it runs once the tool is done.
LOOM_GUARD_OUTCOME="The call is refused because nothing judged it, not because anything is wrong with it.
Make the call again. If the guard dies again, make the call smaller, or wait until the machine has room."

# Runs a command on this shell's stdin until the limit. Its status is the command's,
# or 124 when the limit ended it. Call it in $(...): it turns job control on, which
# puts the command in a process group of its own, so that all of it can be ended.
loom_run_within_limit() {
  local engine watchdog status
  set -m
  "$@" <&0 &
  engine=$!
  (
    sleep "$LOOM_GUARD_LIMIT" || exit 1
    trap 'exit 0' TERM
    kill -TERM -- "-$engine"
    sleep "$LOOM_GUARD_GRACE"
    kill -KILL -- "-$engine"
  ) </dev/null &>/dev/null &
  watchdog=$!
  wait "$engine" 2>/dev/null
  status=$?
  kill -TERM -- "-$watchdog" 2>/dev/null
  # The watchdog succeeds only when the limit was reached.
  wait "$watchdog" 2>/dev/null && status=124
  # What a dead engine left running would hold this shell's output open.
  case "$status" in
    0 | 2) ;;
    *) kill -KILL -- "-$engine" 2>/dev/null ;;
  esac
  return "$status"
}

guard_verdict() {
  local guard="${!#}" missing="" answer status why
  if [ -z "${CLAUDE_PLUGIN_ROOT:-}" ]; then
    missing="CLAUDE_PLUGIN_ROOT unset"
  elif ! command -v bun &>/dev/null; then
    missing="bun not found"
  fi
  if [ -n "$missing" ]; then
    cat &>/dev/null
    echo "[loom] $guard cannot run ($missing) — nothing judged the call" >&2
    exit 2
  fi

  answer="$(loom_run_within_limit "$@")"
  status=$?
  case "$status" in
    2)
      [ -z "$answer" ] || printf '%s\n' "$answer"
      exit 2
      ;;
    0)
      # An engine that allows prints nothing or one JSON object. Whether that object
      # parses is Claude Code's to find: "onFailure" in hooks.json refuses if not.
      case "$answer" in
        "") exit 0 ;;
        "{"*"}") printf '%s\n' "$answer" && exit 0 ;;
      esac
      why="it printed something that is no answer"
      ;;
    124) why="it did not finish within $LOOM_GUARD_LIMIT seconds" ;;
    137) why="it was killed (signal 9), as the system does when memory runs out" ;;
    129 | 1[3-9]? | 2??) why="it was ended by signal $((status - 128))" ;;
    *) why="it ended with status $status" ;;
  esac
  # The shell's own echo: a machine without memory may not start another command.
  echo "[loom] $guard reached no verdict: $why. $LOOM_GUARD_OUTCOME
If it dies every time, Loom cannot run here. Do not look for a way around it: tell the user, who can repair it from a terminal of their own (docs/reference/recovery.md, \"A guard reaches no verdict\")." >&2
  exit 2
}
