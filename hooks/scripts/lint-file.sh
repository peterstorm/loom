#!/bin/bash
# PostToolUse lint hook — lint file after Edit/Write/MultiEdit.
#
# Failure policy: fail CLOSED (guard-verdict.sh). The edit is on disk by now, so
# exit 2 undoes nothing: it tells the model that nothing linted the edit.
. "${BASH_SOURCE[0]%/*}/guard-verdict.sh"

# The last resort when the regex engine hangs past the engine's own deadline.
LOOM_GUARD_LIMIT=5
LOOM_GUARD_OUTCOME="The edit is on disk, and no lint rule has judged it.
Every edit lints the whole file, so the next edit of this file makes up for it. Make one when the machine has room."

guard_verdict bun "${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts" post-tool-use lint-file
exit 2
