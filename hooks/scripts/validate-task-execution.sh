#!/bin/bash
# Skip if no active loom task graph — drain stdin to avoid pipe hang.
# A spawn marker is the one exception. An implementation brief marker cannot
# expand without a TaskGraph; a review request marker (loom#258) expands from
# its run, and a standalone review spawns it with no TaskGraph at all. Either
# way a spawn that went ahead unexpanded would hand the child the bare one-line
# marker instead of its text. This shim does not judge a marker: any payload
# that mentions one goes to the engine, whose marker parsers decide, expands
# it (rewriting the call) or blocks.
GRAPH="${CLAUDE_PROJECT_DIR:-.}/.claude/state/active_task_graph.json"
if [ ! -f "$GRAPH" ]; then
  input=$(cat)
  case "$input" in
    *LOOM_IMPLEMENTATION_BRIEF*|*LOOM_REVIEW_REQUEST*)
      exec bun ${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts pre-tool-use validate-task-execution <<<"$input"
      ;;
  esac
  exit 0
fi

exec bun ${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts pre-tool-use validate-task-execution
