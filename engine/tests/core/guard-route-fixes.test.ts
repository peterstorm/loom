/**
 * Regression tests for the shell-guard gaps found in the route review:
 * a printed text's plain single quotes, fused redirects, quoted find/xargs
 * programs, unspelled interpreter bodies, and plain-spelling moves and
 * bindings that only the loose-text net reads.
 */
import { describe, expect, it } from "vitest";
import { decideSubagentAuthority } from "../../src/core/subagent-authority";
import { PROTECTED_DIR_CONTEXT } from "../fixtures/authority-context";
import { guardDecision } from "../fixtures/guard-decision";

const authorityRule = (command: string): string => {
  const decision = decideSubagentAuthority(command, PROTECTED_DIR_CONTEXT);
  return decision.kind === "allow" ? "allow" : decision.refusal.rule;
};

describe("guard-state-file — quoted words and fused redirects reach the command they hide", () => {
  it.each([
    ["printf single quotes do not escape the closing quote", `F='n%s'; printf 'echo \\'$F'' 'rm -rf ".claude"/state' | sh`],
    ["find -exec with a quoted terminator", `find . -exec true ';' -exec sh -c 'rm -rf .claude/state' ';'`],
    ["find -exec with a partially quoted action", `find . -ex'ec' sh -c 'rm -rf .claude/state' ';'`],
    ["xargs with a partially quoted option", `echo x | xargs -n"" 1 sh -c 'rm -rf .claude/state'`],
    ["a here-string after a fused redirect", `sh 2>/dev/null<<<'rm -rf .claude/state'`],
    ["an adjacent input redirect", `sh 2>/dev/null< /dev/null -c 'rm -rf .claude/state'`],
  ])("%s → block", (_label, command) => {
    expect(guardDecision(command)).toBe("block");
  });

  it("reads an unspelled interpreter body instead of taking its shift for a heredoc", () => {
    const body = `s = {1,2}\n[[\n1]]\ncat = 1 << 2 > 0\nopen(".claude/state/active_task_graph.json", "w").write("x")`;
    expect(guardDecision(`python3 <<'EOF'\n${body}\nEOF`)).toBe("block");
    expect(guardDecision(`python3 <<'EOF'\n${"# no guarded state here\n"}\nEOF`)).toBe("allow");
  });
});

describe("guard-subagent-authority — a whole spelling, operator and binding reach the judgment", () => {
  it.each([
    ["a directory move and binding only the plain spelling reads", `{cd,/protected/other}; x='rm ../d"i"r/x'; bash -c "$x"`, "unopened-text"],
    ["an ANSI-C binding only the plain spelling reads", `D=$'/protected/other'; x='rm "$D/../d"i"r/x"'; bash -c "$x"`, "unopened-text"],
    ["an assignment after a reserved word", `then r=/protected/dir; rm -rf "$r/x"`, "authority-path-write"],
    ["a two-word for header", `set -- /protected/dir; for r; do rm -rf "$r/x"; done`, "authority-path-write"],
    ["an array append", `r=/other; r+=/protected/dir; rm -rf "$r"`, "authority-path-write"],
    ["a function body's first move", `f() { cd /protected/other; }; x='rm ../dir/x'; bash -c "$x"`, "authority-path-write"],
    ["a comment apostrophe", `echo 'don't run; rm -rf /protected/dir/x # it's fine`, "authority-path-write"],
    ["find -exec with a quoted terminator", `find . -exec sh -c 'rm -rf /protected/dir/x' ';'`, "authority-path-write"],
    ["find -exec with a partially quoted action", `find . -ex'ec' sh -c 'rm -rf /protected/dir/x' ';'`, "authority-path-write"],
    ["xargs with a partially quoted option", `echo x | xargs -n"" 1 sh -c 'rm -rf /protected/dir/x'`, "authority-path-write"],
    ["a here-string after a fused redirect", `sh 2>/dev/null<<<'rm -rf /protected/dir/x'`, "authority-path-write"],
    ["an adjacent input redirect", `sh 2>/dev/null< /dev/null -c 'rm -rf /protected/dir/x'`, "authority-path-write"],
    ["a printf format with a plain single-quoted backslash", `F='n%s'; printf 'echo \\'$F'' 'rm -rf /protected/dir/x' | sh`, "unread-program"],
    ["an unspelled interpreter body", `python3 <<'EOF'\ns = {1,2}\n[[\n1]]\ncat = 1 << 2 > 0\nopen("/protected/dir/x", "w").write("x")\nEOF`, "authority-path-write"],
  ])("%s → %s", (_label, command, rule) => {
    expect(authorityRule(command)).toBe(rule);
  });
});
