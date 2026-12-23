# Sourced, never run, by every shell a harness starts for a Bash command: from
# the session's environment file in Claude Code (confine-bash-session.sh), as
# BASH_ENV in a Pi subagent. In an attempt's worktree the shell starts itself
# again inside the sandbox Loom prepared there (ADR-0167, "Containment"), before
# it reads one word of the command. The command itself is not rewritten: the
# user's permission rules, Loom's guards and the transcript all see it as it was
# written. Anywhere else this does nothing, and starts no process.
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
      fi
    fi
    loom_tree="${loom_tree%/*}"
  done
  unset loom_shell loom_command loom_tree loom_admin
fi
# The BASH_ENV this one took the place of.
if [ -n "${LOOM_OUTER_BASH_ENV:-}" ] && [ -r "$LOOM_OUTER_BASH_ENV" ]; then
  . "$LOOM_OUTER_BASH_ENV"
fi
