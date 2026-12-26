# shellcheck shell=bash
# Read by the bash that starts a command of an implementing agy (LOOM_OUTER_BASH_ENV,
# ADR-0185). agy runs commands in a terminal, where a test runner would wait for
# changes and a pager for a key. This runs the command again as Pi would: with
# nothing to read, and with a pipe to write to. Only the outermost shell does so;
# a terminal that the command makes for itself stays one.
if [ -z "${LOOM_PLAIN_SHELL:-}" ] && [ -t 1 ] && [ -n "${BASH_EXECUTION_STRING:-}" ]; then
  export LOOM_PLAIN_SHELL=1
  exec 9> >(exec cat)
  loom_copier=$!
  "$BASH" -c "$BASH_EXECUTION_STRING" < /dev/null >&9 2>&1 9>&-
  loom_status=$?
  exec 9>&-
  # What the command left running may hold the pipe open, so the wait for its last words has an end.
  loom_waits=20
  while kill -0 "$loom_copier" 2>/dev/null && [ "$loom_waits" -gt 0 ]; do
    sleep 0.05
    loom_waits=$((loom_waits - 1))
  done
  exit "$loom_status"
fi
# The user's own file, which this one took the place of. Bash expands its name first, as in "$HOME/env.sh".
if [ -n "${LOOM_PLAIN_OUTER_BASH_ENV:-}" ]; then
  eval "loom_plain_outer=\"${LOOM_PLAIN_OUTER_BASH_ENV//\"/\\\"}\""
  if [ -r "$loom_plain_outer" ]; then
    . "$loom_plain_outer"
  fi
  unset loom_plain_outer
fi
