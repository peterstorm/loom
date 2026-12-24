# Sourced, never run, by every shell a harness starts for a Bash command: from
# the session's environment file in Claude Code (confine-bash-session.sh), as
# BASH_ENV in a Pi subagent. In an attempt's worktree the shell starts itself
# again inside the sandbox Loom prepared there (ADR-0167, "Containment"), before
# it reads one word of the command. The command itself is not rewritten: the
# user's permission rules, Loom's guards and the transcript all see it as it was
# written. Anywhere else this confines nothing and starts no process; it only
# reads the BASH_ENV it replaced, if any (last block). A shell that was given no
# command, as one that runs a script file, is left alone wherever it is: bash
# reads BASH_ENV for those too, and a tool's wrapper script that the harness
# starts itself is not the agent's command.
if [ -z "${LOOM_CONFINED:-}" ]; then
  if [ -n "${ZSH_VERSION:-}" ]; then
    loom_shell=zsh
    loom_command="${ZSH_EXECUTION_STRING:-}"
  else
    loom_shell="${BASH:-}"
    loom_command="${BASH_EXECUTION_STRING:-}"
  fi
  loom_tree="$PWD"
  while [ -n "$loom_command" ] && [ -n "$loom_tree" ]; do
    if [ -f "$loom_tree/.git" ] && IFS= read -r loom_admin < "$loom_tree/.git"; then
      loom_admin="${loom_admin#gitdir: }"
      case "$loom_admin" in
        /*) ;;
        *) loom_admin="$loom_tree/$loom_admin" ;;
      esac
      if [ -f "$loom_admin/loom-confinement" ]; then
        . "$loom_admin/loom-confinement"
        # Read to its end, that file has replaced this shell.
        echo "loom: $loom_admin/loom-confinement does not confine this shell, so the command was not run" >&2
        exit 126
      fi
    fi
    loom_tree="${loom_tree%/*}"
  done
  unset loom_shell loom_command loom_tree loom_admin
fi
# The BASH_ENV this one took the place of. Bash expands its value first, as in "$HOME/env.sh".
if [ -n "${LOOM_OUTER_BASH_ENV:-}" ]; then
  eval "loom_outer=\"${LOOM_OUTER_BASH_ENV//\"/\\\"}\""
  if [ -r "$loom_outer" ]; then
    . "$loom_outer"
  fi
  unset loom_outer
fi
