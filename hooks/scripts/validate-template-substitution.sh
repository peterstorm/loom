#!/bin/bash
# Skip if no TaskGraph can govern the session (session-graph.sh) — drain stdin to avoid pipe hang.
# Failure policy: fail CLOSED (guard-verdict.sh).
. "${BASH_SOURCE[0]%/*}/guard-verdict.sh"
. "${BASH_SOURCE[0]%/*}/session-graph.sh"
if no_session_graph; then
  cat > /dev/null
  exit 0
fi

guard_verdict bun "${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts" pre-tool-use validate-template-substitution
exit 2
