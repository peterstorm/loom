# shellcheck shell=bash
# Read by the bash that starts a command of an agy whose calls Loom judges (LOOM_OUTER_BASH_ENV,
# ADR-0186, ADR-0192). agy runs commands in a terminal, where a test runner would wait for
# changes and a pager for a key. This runs the command again as Pi would: with
# nothing to read, with a pipe to write to, and in a session of its own, where no
# program can ask for a password at the terminal. Only the outermost shell does so;
# a terminal that the command makes for itself stays one.
if [ -z "${LOOM_PLAIN_SHELL:-}" ] && [ -t 1 ] && [ -n "${BASH_EXECUTION_STRING:-}" ]; then
  export LOOM_PLAIN_SHELL=1
  if command -v setsid > /dev/null; then
    # agy stops a command by ending what is in the terminal's session, which this one has left. So a
    # watcher ends it when this shell is gone without a word: then nobody holds its pipe open any more.
    # sh and not bash, which would read the user's file here too; "-s KILL", since dash takes "--" after "-KILL" for an id.
    exec 8> >(exec setsid sh -c 'read -r group && ! read -r over && kill -s KILL -- "-$group"' > /dev/null 2>&1)
    loom_own_session() { setsid sh -c 'echo "$$" >&8; exec "$0" -c "$1" 8>&-' "$@"; }
  else
    exec 8> /dev/null
    loom_own_session() { "$1" -c "$2" 8>&-; }
  fi
  exec 9> >(exec cat 8>&-)
  loom_copier=$!
  loom_own_session "$BASH" "$BASH_EXECUTION_STRING" < /dev/null >&9 2>&1 9>&-
  loom_status=$?
  # The command may have ended the watcher too, and its own exit still counts.
  trap '' PIPE
  echo over >&8 2> /dev/null
  exec 8>&- 9>&-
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
