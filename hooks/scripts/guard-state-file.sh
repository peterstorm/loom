#!/bin/bash
# Run when a TaskGraph may govern the session (session-graph.sh) OR any machine
# binding exists — the handler both guards state files and stamps the call-start time that the
# evidence recorder's report-freshness ordering check consumes. A gated
# session whose task graph was removed mid-run must keep stamping, or every
# disk-artifact report would be rejected (fail closed) for the rest of the
# run. Otherwise drain stdin to avoid a pipe hang and skip the bun spawn.
#
# Failure policy: when the guard SHOULD run (graph or binding exists), fail
# CLOSED (guard-verdict.sh).
# Keep SUBAGENT_DIR default in sync with config.ts.
. "${BASH_SOURCE[0]%/*}/guard-verdict.sh"
. "${BASH_SOURCE[0]%/*}/session-graph.sh"
SUBAGENT_DIR="${LOOM_SUBAGENT_DIR:-/tmp/claude-subagents}"
# Asked of the shell: a killed `ls` would read as "no binding".
bindings=("${SUBAGENT_DIR}"/*.machine)
if no_session_graph && [[ ! -e "${bindings[0]}" && ! -L "${bindings[0]}" ]]; then
  cat > /dev/null
  exit 0
fi

guard_verdict bun "${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts" pre-tool-use guard-state-file
exit 2
