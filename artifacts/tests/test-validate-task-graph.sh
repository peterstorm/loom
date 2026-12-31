#!/bin/bash
# Tests for validate-task-graph + populate-task-graph (TS CLI)
# Run: bash artifacts/tests/test-validate-task-graph.sh

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Use the repository engine entrypoint so each assertion reaches TaskGraph
# validation instead of failing at command discovery.
CLI="$SCRIPT_DIR/../../engine/src/cli.ts"

RED='\033[0;31m'
GREEN='\033[0;32m'
NC='\033[0m'

TESTS_RUN=0
TESTS_PASSED=0

pass() { TESTS_RUN=$((TESTS_RUN + 1)); TESTS_PASSED=$((TESTS_PASSED + 1)); echo -e "${GREEN}✓${NC} $1"; }
fail() { TESTS_RUN=$((TESTS_RUN + 1)); echo -e "${RED}✗${NC} $1 (expected '$2', got '$3')"; }

# ===== MINIMAL MODE =====

echo "Testing validate-task-graph (TS CLI)"
echo "========================================="
echo ""
echo "--- Minimal mode ---"

# Valid minimal graph
VALID_MINIMAL='{
  "current_phase": "init",
  "phase_artifacts": {},
  "skipped_phases": [],
  "spec_file": null,
  "plan_file": null
}'

if echo "$VALID_MINIMAL" | bun "$CLI" helper validate-task-graph --minimal >/dev/null 2>&1; then
  pass "valid minimal graph passes"
else
  fail "valid minimal graph passes" "exit 0" "exit 1"
fi

# Missing current_phase
BAD_NO_PHASE='{
  "phase_artifacts": {},
  "skipped_phases": [],
  "spec_file": null,
  "plan_file": null
}'
if echo "$BAD_NO_PHASE" | bun "$CLI" helper validate-task-graph --minimal >/dev/null 2>&1; then
  fail "rejects missing current_phase" "exit 1" "exit 0"
else
  pass "rejects missing current_phase"
fi

# Invalid current_phase value
BAD_PHASE='{
  "current_phase": "bogus",
  "phase_artifacts": {},
  "skipped_phases": [],
  "spec_file": null,
  "plan_file": null
}'
if echo "$BAD_PHASE" | bun "$CLI" helper validate-task-graph --minimal >/dev/null 2>&1; then
  fail "rejects invalid phase name" "exit 1" "exit 0"
else
  pass "rejects invalid phase name"
fi

# Missing spec_file key
BAD_NO_SPEC='{
  "current_phase": "init",
  "phase_artifacts": {},
  "skipped_phases": []
}'
if echo "$BAD_NO_SPEC" | bun "$CLI" helper validate-task-graph --minimal >/dev/null 2>&1; then
  fail "rejects missing spec_file key" "exit 1" "exit 0"
else
  pass "rejects missing spec_file key"
fi

# phase_artifacts wrong type
BAD_PA='{
  "current_phase": "init",
  "phase_artifacts": "wrong",
  "skipped_phases": [],
  "spec_file": null,
  "plan_file": null
}'
if echo "$BAD_PA" | bun "$CLI" helper validate-task-graph --minimal >/dev/null 2>&1; then
  fail "rejects non-object phase_artifacts" "exit 1" "exit 0"
else
  pass "rejects non-object phase_artifacts"
fi

# All valid phase names accepted
for phase in init brainstorm specify clarify architecture plan-alignment decompose execute; do
  JSON=$(echo "$VALID_MINIMAL" | jq --arg p "$phase" '.current_phase = $p')
  if echo "$JSON" | bun "$CLI" helper validate-task-graph --minimal >/dev/null 2>&1; then
    pass "accepts phase: $phase"
  else
    fail "accepts phase: $phase" "exit 0" "exit 1"
  fi
done

# ===== --FIX MINIMAL =====

echo ""
echo "--- Minimal --fix mode ---"

# Fix missing fields
PARTIAL='{"current_phase": "specify"}'
FIXED=$(echo "$PARTIAL" | bun "$CLI" helper validate-task-graph --minimal --fix 2>/dev/null)
if echo "$FIXED" | jq -e '.phase_artifacts == {} and .skipped_phases == [] and .spec_file == null and .plan_file == null' >/dev/null 2>&1; then
  pass "fix adds missing minimal fields"
else
  fail "fix adds missing minimal fields" "all defaults" "$(echo "$FIXED" | jq -c '.')"
fi

# Fix resets invalid current_phase to "init"
BOGUS_PHASE='{"current_phase": "bogus", "phase_artifacts": {}, "skipped_phases": [], "spec_file": null, "plan_file": null}'
FIXED_BOGUS=$(echo "$BOGUS_PHASE" | bun "$CLI" helper validate-task-graph --minimal --fix 2>/dev/null)
FIXED_CP=$(echo "$FIXED_BOGUS" | jq -r '.current_phase')
[[ "$FIXED_CP" == "init" ]] && pass "fix resets invalid current_phase to init" || fail "fix resets invalid phase" "init" "$FIXED_CP"

# Fix preserves valid fields
PARTIAL_WITH_DATA='{"current_phase": "architecture", "phase_artifacts": {"brainstorm": "/path"}, "skipped_phases": ["clarify"]}'
FIXED2=$(echo "$PARTIAL_WITH_DATA" | bun "$CLI" helper validate-task-graph --minimal --fix 2>/dev/null)
CP=$(echo "$FIXED2" | jq -r '.current_phase')
PA=$(echo "$FIXED2" | jq -r '.phase_artifacts.brainstorm')
SP=$(echo "$FIXED2" | jq -r '.skipped_phases[0]')
if [[ "$CP" == "architecture" && "$PA" == "/path" && "$SP" == "clarify" ]]; then
  pass "fix preserves existing valid fields"
else
  fail "fix preserves existing valid fields" "architecture,/path,clarify" "$CP,$PA,$SP"
fi

# Garbage JSON is REFUSED, not repaired into a fabricated default graph:
# a corrupt input that exits 0 with a plausible-looking graph is the silent
# failure this branch used to have.
# `set -e` is active, so the expected nonzero exit is captured rather than fatal.
FIXED3_EXIT=0
FIXED3=$(echo "not json at all" | bun "$CLI" helper validate-task-graph --minimal --fix 2>/dev/null) || FIXED3_EXIT=$?
if [[ $FIXED3_EXIT -ne 0 ]] && [[ -z "$FIXED3" ]]; then
  pass "fix refuses invalid JSON instead of fabricating a graph"
else
  fail "fix refuses invalid JSON" "nonzero exit, no stdout" "exit $FIXED3_EXIT, stdout: $FIXED3"
fi

# The canonical template is still reachable from valid-but-empty JSON.
TEMPLATE=$(echo '{}' | bun "$CLI" helper validate-task-graph --minimal --fix 2>/dev/null)
if echo "$TEMPLATE" | jq -e '.current_phase == "init"' >/dev/null 2>&1; then
  pass "fix emits the canonical template for an empty object"
else
  fail "fix emits the canonical template for an empty object" "canonical template" "$TEMPLATE"
fi

# ===== --FIX FULL =====

echo ""
echo "--- Full --fix mode ---"

FIXABLE='{
  "plan_title": "Test",
  "plan_file": "/p",
  "spec_file": "/s",
  "tasks": [
    {"id": "T1", "description": "Do thing", "agent": "code-implementer-agent", "wave": 1}
  ]
}'
FIXED4=$(echo "$FIXABLE" | bun "$CLI" helper validate-task-graph --fix 2>/dev/null)
HAS_DEFAULTS=$(echo "$FIXED4" | jq '.tasks[0] | has("depends_on") and has("status") and has("review_status") and has("critical_findings") and has("advisory_findings")')
if [[ "$HAS_DEFAULTS" == "true" ]]; then
  pass "fix adds per-task defaults (status, review_status, depends_on, findings)"
else
  fail "fix adds per-task defaults" "true" "$HAS_DEFAULTS"
fi

STATUS=$(echo "$FIXED4" | jq -r '.tasks[0].status')
[[ "$STATUS" == "pending" ]] && pass "fix sets status=pending" || fail "fix sets status" "pending" "$STATUS"

# ===== POPULATE VALIDATION =====

echo ""
echo "--- populate-task-graph validates decompose input ---"

# Canonicalize: on macOS mktemp -d sits behind the /var → /private/var symlink,
# and the CLI's anchored primitives resolve the base once while the process CWD
# is always canonical — so the fixtures must be canonical too.
PTEST_DIR="$(cd "$(mktemp -d)" && pwd -P)"
PPI_DIR="$(cd "$(mktemp -d)" && pwd -P)"
CLEANUP_DIRS="$PTEST_DIR $PPI_DIR"
trap "rm -rf $CLEANUP_DIRS" EXIT

# Setup minimal state
mkdir -p "$PTEST_DIR/.claude/state"
cat > "$PTEST_DIR/.claude/state/active_task_graph.json" << 'EOF'
{
  "current_phase": "decompose",
  "phase_artifacts": {},
  "skipped_phases": [],
  "spec_file": null,
  "plan_file": null
}
EOF
chmod 644 "$PTEST_DIR/.claude/state/active_task_graph.json"

# Bad decompose JSON (missing required fields)
BAD_DECOMPOSE='{"tasks": []}'
if (cd "$PTEST_DIR" && echo "$BAD_DECOMPOSE" | bun "$CLI" helper populate-task-graph 2>/dev/null); then
  fail "populate rejects invalid decompose JSON" "exit 1" "exit 0"
else
  pass "populate rejects invalid decompose JSON"
fi

# Valid decompose JSON passes
GOOD_DECOMPOSE='{
  "spec_trace_version": 2,
  "plan_title": "Test Plan",
  "plan_file": ".claude/plans/test.md",
  "spec_file": ".claude/specs/test/spec.md",
  "late_contracts": [],
  "tasks": [
    {"id": "T1", "description": "Impl", "agent": "code-implementer-agent", "wave": 1, "depends_on": [], "spec_anchors": ["FR-001", "AS-001"], "spec_contributions": [], "verification_policy": {"regression": {"kind": "required"}, "new_tests": {"kind": "waived", "reason": "existing-tests-sufficient"}}, "plan_context": "", "file_list": [], "judged_paths": [], "plan_obligations": [], "pinning_waivers": [], "removed_symbols": [], "reshaped_types": [], "deleted_files": [], "may_change_files": []}
  ]
}'
# populate-task-graph installs only the decompose agent's admitted capture
# (ADR-0129). The State Files below record GOOD_DECOMPOSE's digest as its
# decompose agent's stop would have; `validate-task-graph --decompose-payload`
# admits the payload against the decompose-phase graph and prints that digest,
# so this script never computes it itself.
# Population refuses an unprovable roster (loom#198, Cause 3): T1 completes
# every Requirement the spec below defines, and waives new tests, so these
# layout cases need no engine runner and no test file.
# The plan_file named by the decompose payload must EXIST: populate-task-graph
# fails closed through checkPlanModelBindings when it cannot read the plan, so a
# fixture that names a file it never creates is rejected before any merge. An
# empty plan declares no models and therefore produces zero binding checks.
mkdir -p "$PTEST_DIR/.claude/plans"
: > "$PTEST_DIR/.claude/plans/test.md"
# The spec_file must be a canonical specification: population refuses a
# declared spec it cannot index before it writes anything.
mkdir -p "$PTEST_DIR/.claude/specs/test"
cat > "$PTEST_DIR/.claude/specs/test/spec.md" << 'SPEC'
# Feature: Smoke

## User Scenarios

### US1: [P1] Populate a graph

**Acceptance Scenarios:**
- AS-001: Given a decompose payload, When population runs, Then the graph is populated

## Functional Requirements

- FR-001: System MUST populate the TaskGraph

## Out of Scope

- OOS-001: Anything else

## Appendix: Glossary

| Term | Definition |
|------|------------|
| TaskGraph | Protected orchestration state |
SPEC

# Reset state (may be chmod 444 after previous write)
chmod 644 "$PTEST_DIR/.claude/state/active_task_graph.json" 2>/dev/null || true
rm -rf "$PTEST_DIR/.claude/state/.task_graph.lock" 2>/dev/null || true
DECOMPOSE_STATE='{
  "current_phase": "decompose",
  "phase_artifacts": {},
  "skipped_phases": [],
  "spec_file": null,
  "plan_file": null
}'
printf '%s\n' "$DECOMPOSE_STATE" > "$PTEST_DIR/.claude/state/active_task_graph.json"

GOOD_DECOMPOSE_DIGEST=$(cd "$PTEST_DIR" && echo "$GOOD_DECOMPOSE" | env -u PI_CODING_AGENT -u PI_CODING_AGENT_DIR -u CLAUDE_PROJECT_DIR bun "$CLI" helper validate-task-graph --decompose-payload 2>/dev/null)
if [[ "$GOOD_DECOMPOSE_DIGEST" =~ ^[0-9a-f]{64}$ ]]; then
  pass "validate-task-graph --decompose-payload admits the payload and prints its capture digest"
else
  fail "validate-task-graph --decompose-payload admits the payload and prints its capture digest" "64 hex digits" "$GOOD_DECOMPOSE_DIGEST"
fi
GOOD_CAPTURE="{\"kind\": \"admitted\", \"payloadSha256\": \"$GOOD_DECOMPOSE_DIGEST\", \"agentId\": \"smoke-decompose\", \"attempt\": 1}"
printf '%s\n' "$DECOMPOSE_STATE" | jq --argjson capture "$GOOD_CAPTURE" '. + {decompose_capture: $capture}' \
  > "$PTEST_DIR/.claude/state/active_task_graph.json"

if (cd "$PTEST_DIR" && echo "$GOOD_DECOMPOSE" | env -u PI_CODING_AGENT -u PI_CODING_AGENT_DIR -u CLAUDE_PROJECT_DIR bun "$CLI" helper populate-task-graph >/dev/null 2>&1); then
  pass "populate accepts valid decompose JSON in a non-Git Claude canonical layout"
else
  fail "populate accepts valid decompose JSON in a non-Git Claude canonical layout" "exit 0" "exit 1"
fi

# Pi uses the same non-Git compatibility rule from an absolute LOOM_STATE_PATH:
# only the exact <root>/.pi/state/active_task_graph.json layout can authorize
# the optional manifest lookup without a Git root.
mkdir -p "$PPI_DIR/.pi/state" "$PPI_DIR/.claude/plans"
cp "$PTEST_DIR/.claude/plans/test.md" "$PPI_DIR/.claude/plans/test.md"
mkdir -p "$PPI_DIR/.claude/specs/test"
cp "$PTEST_DIR/.claude/specs/test/spec.md" "$PPI_DIR/.claude/specs/test/spec.md"
cat > "$PPI_DIR/.pi/state/active_task_graph.json" << EOF
{
  "current_phase": "decompose",
  "phase_artifacts": {},
  "skipped_phases": [],
  "spec_file": null,
  "plan_file": null,
  "decompose_capture": $GOOD_CAPTURE
}
EOF

if (cd "$PPI_DIR" && echo "$GOOD_DECOMPOSE" | env -u CLAUDE_PROJECT_DIR PI_CODING_AGENT=1 LOOM_STATE_PATH="$PPI_DIR/.pi/state/active_task_graph.json" bun "$CLI" helper populate-task-graph >/dev/null 2>&1) &&
   jq -e '.verification_manifest.source.kind == "engine-default"' "$PPI_DIR/.pi/state/active_task_graph.json" >/dev/null 2>&1; then
  pass "populate accepts an absolute Pi canonical State File path outside Git"
else
  fail "populate accepts an absolute Pi canonical State File path outside Git" "exit 0 with frozen default manifest" "failure"
fi

# ===== RESULTS =====

echo ""
echo "========================================="
echo "Results: $TESTS_PASSED/$TESTS_RUN passed"

if [[ "$TESTS_PASSED" -eq "$TESTS_RUN" ]]; then
  echo -e "${GREEN}All tests passed!${NC}"
  exit 0
else
  echo -e "${RED}Some tests failed!${NC}"
  exit 1
fi
