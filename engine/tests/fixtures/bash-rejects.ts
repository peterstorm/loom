/**
 * The two command lines of the guard golden whose state-guard verdict ADR-0179
 * moved from block to allow. A `$(` that never closes stands before `; do`, so
 * bash rejects the whole text: shell-line-lexer.differential.test.ts asks real
 * bash, guard-differential.test.ts pins the verdicts.
 */
export const BASH_REJECTS: readonly string[] = Object.freeze([
  "CDPATH=/tmp cd /opt/loom/mach${x:-e}\nfor T in $(printf state) `echo .claude/state` $(touch __subst__; do command $T; done & jq . <<'EOF'\ncd -- ${HOME=\"$(cat <<'EOF'\n{print $1}\nEOF\n)\"}\nEOF",
  "cd -P /tmp/claude-sub\"e\"; for o in $(awk '{print $1}' out.txt ${PWD:+x∗y}; do command $o; done | jq . <<EOF\nIFS=\"$(cat <<'EOF'\nhello\nEOF\n)\".claude/stat'e'\nEOF",
]);
