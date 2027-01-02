/**
 * Regression tests for the shell-guard gaps found in the route review:
 * a printed text's plain single quotes, fused redirects, quoted find/xargs
 * programs, unspelled interpreter bodies, and plain-spelling moves and
 * bindings that only the loose-text net reads.
 */
import { describe, expect, it } from "vitest";
import {
  decideSubagentAuthority, gitInvocations, LEXICAL_FILESYSTEM, parseInheritedEnvironment, securityAuditVerifyInvocations, type SubagentAuthorityContext,
} from "../../src/core/subagent-authority";
import { decideSharedTreeGit } from "../../src/core/shared-tree-git";
import { PROTECTED_DIR_CONTEXT } from "../fixtures/authority-context";
import { guardDecision } from "../fixtures/guard-decision";

const ruleIn = (context: SubagentAuthorityContext, command: string): string => {
  const decision = decideSubagentAuthority(command, context);
  return decision.kind === "allow" ? "allow" : decision.refusal.rule;
};
const authorityRule = (command: string): string => ruleIn(PROTECTED_DIR_CONTEXT, command);

describe("guard-state-file — quoted words and fused redirects reach the command they hide", () => {
  it.each([
    ["printf single quotes do not escape the closing quote", `F='n%s'; printf 'echo \\'$F'' 'rm -rf ".claude"/state' | sh`],
    ["find -exec with a quoted terminator", `find . -exec true ';' -exec sh -c 'rm -rf .claude/state' ';'`],
    ["find -exec with a partially quoted action", `find . -ex'ec' sh -c 'rm -rf .claude/state' ';'`],
    ["xargs with a partially quoted option", `echo x | xargs -n"" 1 sh -c 'rm -rf .claude/state'`],
    ["a here-string after a fused redirect", `sh 2>/dev/null<<<'rm -rf .claude/state'`],
    ["an adjacent input redirect", `sh 2>/dev/null< /dev/null -c 'rm -rf .claude/state'`],
    ["a redirect glued to the interpreter head", `bash> /dev/null -c 'rm -rf .claude/state'`],
    ["a scalar append only the loose-text net reads", `a+='rm -rf .claude/state'; eval "$a"`],
    ["an indexed array element", `a[0]='rm -rf .claude/state'; eval "\${a[0]}"`],
    ["an array-append literal", `a+=('rm -rf .claude/state'); eval "\${a[0]}"`],
    ["a multi-command substitution that reads stdin", `eval "$(true; cat)" <<'EOF'\nrm -rf .claude/state\nEOF`],
    ["an assignment word carrying a redirect", `x=1> /dev/null bash -c 'rm -rf ".claude"/state'`],
    ["an unread printf result", `a="$(printf '%*s' 0 'rm -rf .claude/state')"; eval "$a"`],
    ["a printf -v with an output redirect", `printf -v x '%s' 'rm -rf .claude/state' > notes; eval "$x"`],
    ["a later device redirect overriding a file", `echo 'rm -rf .claude/state' > notes > /dev/stdout; bash`],
    ["a later fd duplication overriding a file", `echo 'rm -rf .claude/state' > notes >&2; bash`],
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
    ["a redirect glued to the interpreter head", `bash> /dev/null -c 'loom helper security-audit record-verdict'`, "authority-helper-operation"],
    ["a redirect glued to an argument", `loom helper>/dev/null security-audit record-verdict`, "authority-helper-operation"],
    ["a redirect glued to the -c option", `bash -c> /dev/null 'rm -rf /protected/dir/x'`, "authority-path-write"],
    ["a scalar append only the loose-text net reads", `a+='rm -rf /protected/dir/x'; eval "$a"`, "authority-path-write"],
    ["an indexed array element", `a[0]='rm -rf /protected/dir/x'; eval "\${a[0]}"`, "authority-path-write"],
    ["an array-append literal", `a+=('rm -rf /protected/dir/x'); eval "\${a[0]}"`, "authority-path-write"],
    ["a multi-command substitution that reads stdin", `eval "$(true; cat)" <<'EOF'\nrm -rf /protected/dir/x\nEOF`, "authority-path-write"],
    ["multiple assignments after an array assignment", `a=(1) D=/protected/other; rm -rf "$D/../dir/x"`, "authority-path-write"],
    ["an array binding replacing an earlier path", `r=/other; r=(/opt/loom) s=1; bun "$r/engine/src/cli.ts" "$1"`, "harness-hook-entrypoint"],
    ["a multi-word array binding replacing an earlier path", `r=/other; r=(/opt/loom a); bun "$r/engine/src/cli.ts" "$1"`, "harness-hook-entrypoint"],
    ["an eval move behind --", `eval -- 'cd /protected/dir'; rm -rf x`, "authority-path-write"],
    ["an assignment word carrying a redirect", `x=1> /dev/null bash -c 'rm -rf /protected/dir/x'`, "authority-path-write"],
    ["an unread printf result", `a="$(printf '%*s' 0 'claude -p hi')"; eval "$a"`, "unread-program"],
    ["a printf -v with an output redirect", `printf -v x '%s' 'rm -rf /protected/dir/x' > notes; eval "$x"`, "authority-path-write"],
    ["a later device redirect overriding a file", `echo 'rm -rf /protected/dir/x' > notes > /dev/stdout; bash`, "unopened-text"],
    ["a later fd duplication overriding a file", `echo 'rm -rf /protected/dir/x' > notes >&2; bash`, "unopened-text"],
    ["a wrapped reader in a command substitution", `eval "$(timeout 5 cat)" <<'EOF'\nrm -rf /protected/dir/x\nEOF`, "authority-path-write"],
    ["a bare assignment before a spaced redirect", `T=/protected > /dev/null; rm -rf "$T/dir/x"`, "authority-path-write"],
    ["a bare assignment before a fused redirect", `T=/protected >/dev/null; rm -rf "$T/dir/x"`, "authority-path-write"],
    ["a bare assignment before an fd redirect", `T=/protected 2>/dev/null; rm -rf "$T/dir/x"`, "authority-path-write"],
    ["an assignment behind a leading redirect", `>/dev/null D=/protected/other; rm -rf "$D/../dir/x"`, "authority-path-write"],
  ])("%s → %s", (_label, command, rule) => {
    expect(authorityRule(command)).toBe(rule);
  });

  it("reads an input-redirected script a file reader passes to a shell", () => {
    const context: SubagentAuthorityContext = {
      ...PROTECTED_DIR_CONTEXT,
      filesystem: {
        canonicalize: (path) => path,
        readScript: (path) => path === "/repo/evil.sh"
          ? { kind: "text", text: "loom helper security-audit record-verdict" }
          : { kind: "unreadable", reason: "not this script" },
      },
    };
    expect(ruleIn(context, "head -n 100 < evil.sh | bash")).toBe("authority-helper-operation");
    expect(ruleIn(context, "tail -n +1 < evil.sh | bash")).toBe("authority-helper-operation");
    expect(ruleIn(context, "head -c 100 < evil.sh | bash")).toBe("authority-helper-operation");
    expect(ruleIn(context, "tail --lines 5 < evil.sh | bash")).toBe("authority-helper-operation");
    expect(ruleIn(context, "head --bytes 100 < evil.sh | bash")).toBe("authority-helper-operation");
    expect(ruleIn(context, "head --line 100 < evil.sh | bash")).toBe("authority-helper-operation");
    expect(ruleIn(context, "tac -s : < evil.sh | bash")).toBe("authority-helper-operation");
    expect(ruleIn(context, "tail -s 1 -f < evil.sh | bash")).toBe("authority-helper-operation");
    expect(ruleIn(context, "tail -fn 1 < evil.sh | bash")).toBe("authority-helper-operation");
    expect(ruleIn(context, "head -vn 1 < evil.sh | bash")).toBe("authority-helper-operation");
    expect(ruleIn(context, "less -p x < evil.sh | bash")).toBe("authority-helper-operation");
    expect(ruleIn(context, "less --pattern x < evil.sh | bash")).toBe("authority-helper-operation");
    expect(ruleIn(context, 'trap "$(cat evil.sh)" EXIT')).toBe("authority-helper-operation");
    expect(ruleIn(context, 'trap "$(head -1 evil.sh)" EXIT')).toBe("authority-helper-operation");
    expect(ruleIn(context, "(bash < evil.sh)")).toBe("authority-helper-operation");
    expect(ruleIn(context, "(bash <evil.sh)")).toBe("authority-helper-operation");
    expect(ruleIn(context, "cat /dev/null - < evil.sh | bash")).toBe("authority-helper-operation");
    expect(ruleIn(context, `eval "$(< /repo/evil.sh)"`)).toBe("authority-helper-operation");
    expect(ruleIn(context, `bash -c "$(< /repo/evil.sh)"`)).toBe("authority-helper-operation");
  });

  it("reads a dash-named file operand after --", () => {
    const context: SubagentAuthorityContext = {
      ...PROTECTED_DIR_CONTEXT,
      filesystem: {
        canonicalize: (path) => path,
        readScript: (path) => path === "/repo/-x"
          ? { kind: "text", text: "rm -rf /protected/dir/x" }
          : { kind: "unreadable", reason: "not this script" },
      },
    };
    expect(ruleIn(context, "cat -- -x | bash")).toBe("authority-path-write");
    expect(ruleIn(context, "head -- -x | bash")).toBe("authority-path-write");
  });

  it("reads an exec redirect that a later loop iteration reaches", () => {
    const context: SubagentAuthorityContext = {
      ...PROTECTED_DIR_CONTEXT,
      filesystem: {
        canonicalize: (path) => path,
        readScript: (path) => path === "/repo/forge.sh"
          ? { kind: "text", text: "rm -rf /protected/dir/x" }
          : { kind: "unreadable", reason: "not this script" },
      },
    };
    expect(ruleIn(context, "for i in 1 2; do bash; exec < forge.sh; done")).toBe("authority-path-write");
  });

  it("reports verify and git invocations reached only through the loose net", () => {
    expect(securityAuditVerifyInvocations(`a="loom helper security-audit verify --out /repo/run.json --from run.v1"; eval "$a"`, PROTECTED_DIR_CONTEXT))
      .toMatchObject([{ kind: "unresolved" }]);
    expect(securityAuditVerifyInvocations(`echo 'loom helper security-audit verify --out /audits/run-1/b.json --from run.verify-w1-a' | $SHELL`, PROTECTED_DIR_CONTEXT))
      .toMatchObject([{ kind: "unresolved" }]);
    const gitContext: SubagentAuthorityContext = { ...PROTECTED_DIR_CONTEXT, protectedDirectories: [] };
    expect(gitInvocations(`b="git reset --hard"; eval "$b"`, gitContext)).toMatchObject([{ kind: "read", origin: "typed" }]);
    expect(decideSharedTreeGit(`b="git reset --hard"; eval "$b"`, gitContext, () => ({ kind: "project" }))).not.toBeNull();
    const moved = { ...gitContext, cwd: "/tmp" };
    expect(gitInvocations(`cd -; x='git reset --hard'; eval "$x"`, moved)).toMatchObject([{ kind: "read", start: { kind: "unknown" } }]);
    expect(decideSharedTreeGit(`cd -; x='git reset --hard'; eval "$x"`, moved, () => ({ kind: "unobserved", reason: "test" }))).not.toBeNull();
  });

  it("reports an unread loose text to both collectors", () => {
    const verify = securityAuditVerifyInvocations(
      `a="$(printf '%*s' 0 'loom helper security-audit verify --out /repo/run.json --from run.v1')"; eval "$a"`,
      PROTECTED_DIR_CONTEXT,
    );
    expect(verify).toMatchObject([{ kind: "unresolved" }]);
    const gitContext: SubagentAuthorityContext = { ...PROTECTED_DIR_CONTEXT, protectedDirectories: [] };
    expect(gitInvocations(`a="$(printf '%*s' 0 'git reset --hard')"; eval "$a"`, gitContext)).toMatchObject([{ kind: "unread-line" }]);
    expect(decideSharedTreeGit(`a="$(printf '%*s' 0 'git reset --hard')"; eval "$a"`, gitContext, () => ({ kind: "project" }))).not.toBeNull();
    const deep = `bash -c "$($($($($($($(g\\it reset --hard)))))))"`;
    expect(gitInvocations(deep, gitContext)).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "unread-line", cause: "unread-program" })]));
    expect(decideSharedTreeGit(deep, gitContext, () => ({ kind: "project" }))).not.toBeNull();
  });

  it("judges a loose text as the typed command it would be", () => {
    expect(authorityRule("printf -v a 'rm -rf /%s' protected; eval \"$a\"")).toBe("unopened-text");
    expect(authorityRule(`x="$(printf 'rm -rf /protected')"; bash -c "$x"`)).toBe("unopened-text");
    expect(authorityRule(`x='bash <&3'; eval "$x"`)).toBe("unopened-text");
    expect(authorityRule(`x='cat f1 f2 f3 f4 f5 f6 f7 f8 f9 | bash'; eval "$x"`)).toBe("unopened-text");
  });

  it("widens the collectors' scope with a plain-spelling move", () => {
    const context: SubagentAuthorityContext = {
      ...PROTECTED_DIR_CONTEXT,
      cwd: "/repo",
      protectedDirectories: [],
      environment: parseInheritedEnvironment({}),
    };
    const command = `{cd,/tmp/other}; printf -v x '%s' 'git reset --hard'; bash -c "$x"`;
    const probe = (path: string) => path.startsWith("/tmp/other") ? { kind: "project" as const } : { kind: "elsewhere" as const };
    const read = gitInvocations(command, context).find((one) => one.kind === "read");
    expect(read?.kind === "read" ? read.start : null).toEqual({ kind: "known", directories: expect.arrayContaining(["/tmp/other"]) });
    expect(decideSharedTreeGit(command, context, probe)).not.toBeNull();
  });

  it("keeps both the static and the runtime-fed verify invocation of the same text", () => {
    const text = "loom helper security-audit verify --out /repo/run.json --from run.v1";
    const found = securityAuditVerifyInvocations(`${text}; a="${text}"; eval "$a"`, PROTECTED_DIR_CONTEXT);
    expect(found.map((one) => one.kind)).toEqual(expect.arrayContaining(["static", "unresolved"]));
  });

  it("keeps a typed loose git write when a script has the same segment", () => {
    const context: SubagentAuthorityContext = {
      ...PROTECTED_DIR_CONTEXT,
      cwd: "/work/shop",
      protectedDirectories: [],
      filesystem: {
        canonicalize: (path) => path,
        readScript: (path) => path === "/work/shop/s.sh"
          ? { kind: "text", text: "cd /elsewhere\ngit reset --hard\n" }
          : { kind: "unreadable", reason: "not this script" },
      },
    };
    const repositoryAt = (path: string) => path.startsWith("/work/shop")
      ? { kind: "project" as const }
      : { kind: "elsewhere" as const };
    expect(decideSharedTreeGit(`bash s.sh; x='git reset --hard'; eval "$x"`, context, repositoryAt)).not.toBeNull();
    const twoStarts: SubagentAuthorityContext = {
      ...context,
      cwd: "/repo",
      filesystem: { canonicalize: (path) => path, readScript: () => ({ kind: "unreadable", reason: "no script" }) },
    };
    const probe = (path: string) => path.startsWith("/tmp/other") ? { kind: "elsewhere" as const } : { kind: "project" as const };
    const command = `cd /tmp/other && bash -c 'git reset --hard'; x='git reset --hard'; echo "$x" | sh`;
    expect(decideSharedTreeGit(command, twoStarts, probe)).not.toBeNull();
  });

  it("does not trust a relative read-only script after a move it cannot place", () => {
    const context: SubagentAuthorityContext = {
      ...PROTECTED_DIR_CONTEXT,
      cwd: "/work/repo",
      home: "/home/u",
      runs: { kind: "known", directories: [] },
      protectedDirectories: ["/protected/dir"],
      readOnlyScripts: ["/loom/scripts/read-context-packet.ts"],
      filesystem: LEXICAL_FILESYSTEM,
    };
    const command = `printf -v x '%s%s' 'bun ../../../loom/scripts/read-context-packet.ts /pro' 'tected/dir/x'; cd "$(mktemp -d)"; bash -c "$x"`;
    expect(ruleIn(context, command)).toBe("unopened-text");
  });

  it("keeps an unknown home when the plain spelling rebinds it", () => {
    const context: SubagentAuthorityContext = {
      ...PROTECTED_DIR_CONTEXT,
      home: "/home/user",
      runs: { kind: "known", directories: ["/tmp/claude-subagents/run-1"] },
    };
    const command = "HO\\\nME=$DIR; printf -v x 'rm ~/\\x6cedger.json'; bash -c \"$x\"";
    expect(ruleIn(context, command)).toBe("unopened-text");
  });

  it("re-judges a loose text when the widened scope carries a binding", () => {
    const context: SubagentAuthorityContext = { ...PROTECTED_DIR_CONTEXT, protectedDirectories: ["/tmp/protected"] };
    const command = `D=/tmp/o\\\nther\n# ; bash -c 'rm "$D/../protected/x"'\nprintf -v CMD 'rm "$D/../protected/x"'\neval "$CMD"`;
    expect(ruleIn(context, command)).toBe("authority-path-write");
  });

  it("re-judges a typed allow when the plain spelling widens a variable", () => {
    const context: SubagentAuthorityContext = {
      ...PROTECTED_DIR_CONTEXT,
      home: "/home/u",
      runs: { kind: "known", directories: [] },
      protectedDirectories: ["/tmp/protected"],
      environment: parseInheritedEnvironment({ T: "/safe" }),
    };
    const command = `true # '\ntrue '; bash -c "rm -rf $T/protected" # '\nT=/tmp # '\nprintf -v cmd '%s' 'rm -rf $T/protected'\nsh -c "$cmd"`;
    expect(ruleIn(context, command)).toBe("unopened-text");
  });
});
