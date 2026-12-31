# shellcheck shell=bash
# Sourced by the PreToolUse scripts that may refuse a call, and by lint-file.sh
# (ADR-0226). Claude Code heeds exit 2 and lets the call through on every other
# failure, so a guard whose engine was killed, crashed or hung would let through
# what nobody judged. For the death of the script itself hooks.json sets
# "onFailure", which Claude Code knows from 2.1.295 on. guard-red-then-green.sh is
# left out on purpose: it fails open (ADR-0124).
#
# guard_verdict <hook type> <route> asks that route of the engine about the call on
# this script's stdin, and ends the script: with the engine's own verdict when it
# reached one, and otherwise with a refusal that says so. Follow it with "exit 2":
# should this file not load, the command is not found, and the script still refuses.
# A script that uses it must not run under "set -e", which ends it with a status
# Claude Code lets through. It must not be the last part of a pipe either, where it
# would end only that part.
#
# answer_or_pass <hook type> <route> <what the call goes without> is for a route that
# refuses nothing. It ends the script with 0 whatever happens, and names the cause.

# Seconds the engine may take, and seconds it then has to end by itself. The longest
# limit leaves room for both within the 330 seconds hooks.json gives a guard, so that
# the refusal below is what is seen.
LOOM_GUARD_LIMIT=300
LOOM_GUARD_LONGEST_LIMIT=320
LOOM_GUARD_GRACE=2
if [[ "${LOOM_GUARD_LIMIT_SECONDS:-}" =~ ^[1-9][0-9]*$ ]]; then
  LOOM_GUARD_LIMIT="$LOOM_GUARD_LIMIT_SECONDS"
  # More digits than the shell can count are too many as well.
  if [ "${#LOOM_GUARD_LIMIT}" -gt 3 ] || [ "$LOOM_GUARD_LIMIT" -gt "$LOOM_GUARD_LONGEST_LIMIT" ]; then
    LOOM_GUARD_LIMIT="$LOOM_GUARD_LONGEST_LIMIT"
  fi
fi

# What the refusal says of the call. A script sets its own after sourcing this file
# when it runs once the tool is done.
LOOM_GUARD_OUTCOME="The call is refused because nothing judged it, not because anything is wrong with it.
Make the call again. If the guard dies again, make the call smaller, or wait until the machine has room."

# Statuses of loom_run_within_limit that are not the command's own.
LOOM_LIMIT_REACHED=124
LOOM_LIMIT_UNMEASURED=125

# Runs a command on this shell's stdin until the limit. Its status is the command's,
# one of the two above, or 128 and the number of the signal that ended this shell's
# work. Call it in $(...): it turns job control on, which puts the command in a
# process group of its own, so that all of it can be ended. That group no longer
# hears a signal to this script's, so the signal is handed on (loom#544).
loom_run_within_limit() {
  local engine="" watchdog="" signal="" status
  trap 'signal=1; [ -z "$engine" ] || kill -1 -- "-$engine"' HUP
  trap 'signal=2; [ -z "$engine" ] || kill -2 -- "-$engine"' INT
  trap 'signal=15; [ -z "$engine" ] || kill -15 -- "-$engine"' TERM
  set -m
  "$@" <&0 &
  engine=$!
  [ -z "$signal" ] || kill "-$signal" -- "-$engine"
  (
    # A clock that cannot run is a limit reached, never no limit.
    measured=0
    sleep "$LOOM_GUARD_LIMIT" || measured=1
    trap 'exit "$measured"' TERM
    kill -TERM -- "-$engine"
    sleep "$LOOM_GUARD_GRACE"
    kill -KILL -- "-$engine"
    exit "$measured"
  ) </dev/null &>/dev/null &
  watchdog=$!
  wait "$engine" 2>/dev/null
  status=$?
  if [ -n "$signal" ]; then
    # The signal ended the wait, not yet the engine.
    ( sleep "$LOOM_GUARD_GRACE"; kill -KILL -- "-$engine" ) </dev/null &>/dev/null &
    local grace=$!
    wait "$engine" 2>/dev/null
    kill -KILL -- "-$grace" 2>/dev/null
    wait "$grace" 2>/dev/null
    status=$((128 + signal))
  fi
  kill -TERM -- "-$watchdog" 2>/dev/null
  wait "$watchdog" 2>/dev/null
  # The watchdog ends by itself only when it ended the engine.
  case "$?" in
    0) status="$LOOM_LIMIT_REACHED" ;;
    1) status="$LOOM_LIMIT_UNMEASURED" ;;
  esac
  # What a dead engine left running would hold this shell's output open.
  case "$status" in
    0 | 2) ;;
    *) kill -KILL -- "-$engine" 2>/dev/null ;;
  esac
  return "$status"
}

# Asks a route of the engine, and says in LOOM_OUTCOME what came of it:
#   silent    it allows, and has nothing to say
#   answered  it allows, with the JSON object in LOOM_ANSWER
#   refused   it refuses; LOOM_ANSWER is what it printed besides
#   unasked   there is no engine to ask, for the reason in LOOM_WHY
#   none      it reached no verdict, for the reason in LOOM_WHY
loom_ask_engine() {
  local status
  LOOM_OUTCOME="none" LOOM_ANSWER="" LOOM_WHY=""
  if [ -z "${CLAUDE_PLUGIN_ROOT:-}" ]; then
    LOOM_WHY="CLAUDE_PLUGIN_ROOT unset"
  elif ! command -v bun &>/dev/null; then
    LOOM_WHY="bun not found"
  fi
  if [ -n "$LOOM_WHY" ]; then
    cat &>/dev/null
    LOOM_OUTCOME="unasked"
    return
  fi

  # The shell below hands a signal on. This one only has to live to say what happened.
  trap : HUP INT TERM
  LOOM_ANSWER="$(LOOM_SESSION_DIRECTORY="$(pwd -P)" loom_run_within_limit bun --cwd=/ "${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts" "$1" "$2")"
  status=$?
  if [ "$status" -eq 0 ]; then
    # Whether the object parses is Claude Code's to find: "onFailure" refuses if not.
    case "$LOOM_ANSWER" in
      "") LOOM_OUTCOME="silent" ;;
      "{"*"}") LOOM_OUTCOME="answered" ;;
      *) LOOM_WHY="it printed something that is no answer" ;;
    esac
  elif [ "$status" -eq "$LOOM_LIMIT_REACHED" ]; then
    LOOM_WHY="it did not finish within $LOOM_GUARD_LIMIT seconds"
  elif [ "$status" -eq "$LOOM_LIMIT_UNMEASURED" ]; then
    LOOM_WHY="nothing could measure its time limit, so it was ended"
  elif [ "$status" -eq 137 ]; then
    LOOM_WHY="it was killed (signal 9), as the system does when memory runs out"
  elif [ "$status" -gt 128 ]; then
    LOOM_WHY="it was ended by signal $((status - 128))"
  else
    LOOM_WHY="it ended with status $status"
    [ "$status" -ne 2 ] || LOOM_OUTCOME="refused"
  fi
}

guard_verdict() {
  loom_ask_engine "$1" "$2"
  case "$LOOM_OUTCOME" in
    silent) exit 0 ;;
    answered)
      printf '%s\n' "$LOOM_ANSWER" && exit 0
      LOOM_WHY="its answer could not be passed on"
      ;;
    refused)
      [ -z "$LOOM_ANSWER" ] || printf '%s\n' "$LOOM_ANSWER"
      exit 2
      ;;
    unasked)
      echo "[loom] $2 cannot run ($LOOM_WHY) — nothing judged the call" >&2
      exit 2
      ;;
  esac
  # The shell's own echo: a machine without memory may not start another command.
  echo "[loom] $2 reached no verdict: $LOOM_WHY. $LOOM_GUARD_OUTCOME
If it dies every time, Loom cannot run here. Do not look for a way around it: tell the user, who can repair it from a terminal of their own (docs/reference/recovery.md, \"A guard reaches no verdict\")." >&2
  exit 2
}

answer_or_pass() {
  loom_ask_engine "$1" "$2"
  case "$LOOM_OUTCOME" in
    silent) ;;
    answered) printf '%s\n' "$LOOM_ANSWER" ;;
    *) printf '{"systemMessage":"Loom: %s gave no answer: %s. %s"}\n' "$2" "$LOOM_WHY" "$3" ;;
  esac
  exit 0
}
