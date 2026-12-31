#!/bin/bash
# PostToolUse lint hook — lint file after Edit/Write/MultiEdit.
#
# Failure policy: fail CLOSED (guard-verdict.sh). The edit is on disk by now, so
# exit 2 undoes nothing: it tells the model that nothing linted the edit.
. "${BASH_SOURCE[0]%/*}/guard-verdict.sh"

# The last resort when the regex engine hangs past the deadline Loom gives it.
LOOM_GUARD_LIMIT=5
LOOM_GUARD_OUTCOME="The edit is on disk, and no lint rule has judged it.
Every edit lints the whole file, so the next edit of this file makes up for it. Make one when the machine has room.
If the lint runs out of time on this file again, a lint rule or the file is the cause and not the machine: tell the user which file it is."

guard_verdict post-tool-use lint-file
exit 2
