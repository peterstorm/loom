# shellcheck shell=bash
# Sourced by the hook scripts that start no engine while no TaskGraph governs
# the session. Which graph governs is the engine's decision (sessionTaskGraphPath,
# through locateStateFile in engine/src/core/state-file-location.ts). This only
# rules a graph out, from the directory the hook was started in, which is where
# the session works. CLAUDE_PROJECT_DIR is where it was launched, and names no graph.
#
# no_session_graph succeeds only when none of the places the engine looks in can
# hold a graph. It looks in more places than the engine, never in fewer: every
# directory from here to the root, for either harness's State File. What it cannot
# rule out goes to the engine. Use it as "if no_session_graph; then <skip>": should
# this file not load, the command is not found, and the engine runs. A script under
# "set -e" sources this with "|| true", or it would end there instead.

# Succeeds when nothing is at the absolute path $1. The nearest thing above it must
# be a directory that can be searched, or its absence shows nothing.
loom_is_absent() {
  local path="$1"
  if [ -e "$path" ] || [ -L "$path" ]; then return 1; fi
  while path="${path%/*}"; [ -n "$path" ]; do
    if [ -e "$path" ] || [ -L "$path" ]; then
      [ -d "$path" ] && [ -x "$path" ]
      return
    fi
  done
}

# Succeeds when no State File is under the directory $1 ("" for the root).
loom_holds_no_graph() {
  loom_is_absent "$1/${LOOM_STATE_PATH:-.claude/state/active_task_graph.json}" &&
    loom_is_absent "$1/.pi/state/active_task_graph.json"
}

# Succeeds when the configuration file $2 of the Git directory $1 names no tree
# elsewhere (core.worktree) that holds a graph.
loom_config_names_no_graph() {
  local line tree
  [ -e "$2" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      *[wW][oO][rR][kK][tT][rR][eE][eE]*=*) ;;
      *) continue ;;
    esac
    tree="${line#*=}"
    tree="${tree#"${tree%%[![:space:]]*}"}"
    tree="${tree%"${tree##*[![:space:]]}"}"
    case "$tree" in
      *[\"\\\#\;]*) return 1 ;; # quoted, escaped or commented: Git's to read
      /*) ;;
      *) tree="$1/$tree" ;;
    esac
    loom_holds_no_graph "$tree" || return 1
  done 2>/dev/null < "$2"
}

# Succeeds when the Git metadata at $1/.git, if any, leads to no graph outside $1:
# neither by the record of an attempt, whose graph is kept in another tree, nor by
# a tree configured elsewhere.
loom_git_names_no_graph() {
  local admin="$1/.git"
  if [ -f "$admin" ]; then
    { IFS= read -r admin || [ -n "$admin" ]; } 2>/dev/null < "$1/.git" || return 1
    admin="${admin#gitdir: }"
    case "$admin" in
      /*) ;;
      *) admin="$1/$admin" ;;
    esac
  fi
  loom_is_absent "$admin/loom-attempt" &&
    loom_config_names_no_graph "$admin" "$admin/config" &&
    loom_config_names_no_graph "$admin" "$admin/config.worktree"
}

no_session_graph() {
  local directory
  case "${LOOM_STATE_PATH:-}" in
    /*) loom_is_absent "$LOOM_STATE_PATH"; return ;;
  esac
  directory="$(pwd -P 2>/dev/null)" && [ -n "$directory" ] || return 1
  while :; do
    directory="${directory%/}"
    loom_holds_no_graph "$directory" && loom_git_names_no_graph "$directory" || return 1
    [ -n "$directory" ] || return 0
    directory="${directory%/*}"
  done
}
