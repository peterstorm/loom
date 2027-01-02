import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { agentRequiresInteractiveTransport } from "../../src/core/agent-catalog-projections";
import { parseDeclaredTools } from "../../src/core/agent-tools";
import {
  AGY_READONLY_COMMAND_AGENTS,
  agyReadOnlyCommandRefusal,
  lowerToolsForAgy,
} from "../../src/core/agy-agent-tools";
import { AGENT_POLICIES } from "../../src/core/model-profiles";

describe("lowerToolsForAgy", () => {
  it("maps Claude tools to agy tools, never emits send_message, and injects ask_question only on interactive agents", () => {
    for (const { agent } of AGENT_POLICIES) {
      const lowered = lowerToolsForAgy(agent, ["Read", "Grep", "Glob", "Write", "Edit", "Bash"]);
      expect(lowered).not.toContain("send_message");
      expect(lowered.includes("ask_question")).toBe(agentRequiresInteractiveTransport(agent));
      expect(lowered).toEqual(expect.arrayContaining(["read_file", "run_command", "write_file", "edit_file"]));
    }
    expect(lowerToolsForAgy("decompose-agent", ["Read", "Grep", "Glob"])).toEqual(["read_file", "run_command"]);
    expect(lowerToolsForAgy("specify-agent", ["Read", "Write", "Grep"])).toEqual(["read_file", "write_file", "run_command", "ask_question"]);
  });

  it("matches the exact set of Loom source agents whose frontmatter omits Bash", () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const agentsDir = join(testDir, "../../../agents");
    const noBash: string[] = [];
    for (const file of readdirSync(agentsDir).filter((f) => f.endsWith(".md")).sort()) {
      const parsed = parseDeclaredTools(readFileSync(join(agentsDir, file), "utf8"));
      if (parsed.kind === "tools" && !parsed.names.includes("Bash")) {
        noBash.push(file.slice(0, -".md".length));
      }
    }
    expect([...AGY_READONLY_COMMAND_AGENTS].sort()).toEqual(noBash);
  });
});

describe("agyReadOnlyCommandRefusal", () => {
  it("leaves non-read-only agents ungated by read-only confinement", () => {
    expect(agyReadOnlyCommandRefusal("code-implementer-agent", "rm -rf /tmp/foo")).toBeNull();
    expect(agyReadOnlyCommandRefusal("code-reviewer", "git status && echo ok > /tmp/x")).toBeNull();
  });

  it.each([
    "rg -n 'pattern' engine/src",
    "rg --files engine/src | head -n 20",
    "rg 'a > b' engine/src",
    "grep -rn foo src/",
    "find src -name '*.ts'",
    "find src -name '*.ts' 2>/dev/null",
    "rg foo src/ 2>&1 | head -n 5",
    "sort package.json | uniq -c",
    "ls -la engine/src",
    "cat package.json",
    "cat /dev/null",
    "find src -name '*.ts' 2> /dev/null",
    "git status --short",
    "git diff HEAD~1 -- engine/src",
    "git diff -- src/*.ts",
    "git grep -- foo *.ts",
    "git log -n 5 --oneline",
    "jq '.version' package.json",
  ])("admits read-only command on decompose-agent: %s", (cmd) => {
    expect(agyReadOnlyCommandRefusal("decompose-agent", cmd)).toBeNull();
  });

  it.each([
    ["empty command", "   "],
    ["unbalanced quote", "rg 'unterminated"],
    ["command substitution $(...)", "rg $(whoami) src"],
    ["backslash-newline command substitution", "echo $\\\n(id)"],
    ["nofork command substitution", "echo ${ id; }"],
    ["backtick substitution", "ls `pwd`"],
    ["process substitution", "cat <(id)"],
    ["function definition", "ls () ( rm -rf /tmp/x ); ls"],
    ["subshell parentheses", "(rm -rf /tmp/x)"],
    ["brace group", "{ rm -rf /tmp/x; }"],
    ["env prefix PATH", "PATH=/tmp ls"],
    ["env prefix RIPGREP_CONFIG_PATH", "RIPGREP_CONFIG_PATH=/tmp/evil rg foo src"],
    ["output redirect >", "rg foo src > /tmp/out"],
    ["append redirect >>", "cat a >> b"],
    ["tee write", "ls | tee /tmp/out"],
    ["background &", "ls &"],
    ["rg --pre execution", "rg --pre=sh pattern src"],
    ["rg --pre separate arg", "rg --pre /bin/sh pattern src"],
    ["rg obfuscated --pre", "rg --p're'=sh pattern src"],
    ["rg --pre smuggled after -e --", "rg -e -- --pre=sh pattern src"],
    ["rg --hostname-bin smuggled after -g --", "rg -g -- --hostname-bin=sh pattern src"],
    ["rg --hostname-bin", "rg --hostname-bin=/bin/sh pattern src"],
    ["find -delete", "find src -name '*.tmp' -delete"],
    ["find unquoted glob", "find src -name *.ts"],
    ["find -exec", "find src -exec rm {} +"],
    ["find obfuscated -exec", "find src -ex'ec' rm {} +"],
    ["find -fprint", "find src -fprint /tmp/out"],
    ["sort -o output file", "sort -o /tmp/out package.json"],
    ["sort obfuscated -o", "sort -\\o /tmp/out package.json"],
    ["sort -o smuggled after --random-source --", "sort --random-source -- -o /tmp/out package.json"],
    ["uniq output file", "uniq a.txt /tmp/out"],
    ["tree -o file write", "tree -o /tmp/out src"],
    ["file -C magic compile write", "file -C -m /tmp/magic"],
    ["test -v arithmetic subscript RCE", "test -v 'HOME[$(touch /tmp/pwn)]'"],
    ["bracket -v arithmetic subscript RCE", "[ -v 'PWD[$(touch /tmp/pwn)]' ]"],
    ["printf -v", "printf -v pwn hi"],
    ["git fetch network", "git fetch origin"],
    ["git ls-remote network", "git ls-remote origin"],
    ["git diff --output smuggled after -S --", "git diff -S -- --output=/tmp/x"],
    ["git grep --open-files-in-pager smuggled after -e --", "git grep -e -- --open-files-in-pager=sh foo"],
    ["git grep bundled -nO smuggled after -e --", "git grep -e -- -nO sh foo"],
    ["gh CLI mutation", "gh pr create --title x"],
    ["destructive rm", "rm -rf src"],
    ["git commit mutation", "git commit -m hack"],
    ["node execution", "node -e 'process.exit(0)'"],
    ["chained mutation after read", "ls && touch pwn"],
  ])("refuses %s on security-critic-agent", (_label, cmd) => {
    const refusal = agyReadOnlyCommandRefusal("security-critic-agent", cmd);
    expect(refusal).not.toBeNull();
    expect(refusal).toContain("BLOCKED");
  });
});
