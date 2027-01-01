/**
 * The commands loom#315 reported, as a corpus both Bash guards must pass:
 * ordinary work by an implementer in its own worktree (the subagent guard) or
 * by the orchestrator (the state-file guard) is allowed, and every command that
 * really writes authority, or runs code that does, is still refused — each
 * refusal naming its rule and the path it judged.
 *
 * The interpreter rows pin the inline-program grammar
 * (core/shell-inline-program): code in a bundled, attached or repeated flag
 * (`perl -lne`, `python3 -Sc`, `perl -e a -e b`, `php -R`, `gawk -e`) is judged
 * as code, and its word is no path argument of the segment.
 */
import { describe, expect, it } from "vitest";
import {
  decideSubagentAuthority,
  parseInheritedEnvironment,
  renderSubagentAuthorityRefusal,
  type SubagentAuthorityContext,
  type SubagentFilesystemView,
} from "../../src/core/subagent-authority";
import { SECURITY_AUDIT_RUN_FILES } from "../../src/core/audit-run-authority";
import { AUTHORITY_HELPER_OPERATIONS, HARNESS_HOOK_ROUTES } from "../../src/handlers/pre-tool-use/subagent-authority-operations";
import { guardDecision } from "../fixtures/guard-decision";

const WORKTREE = "/home/u/dev/loom-wt";
const RUN = "/home/u/dev/loom/.claude/audits/run-1";
const SUBAGENT_DIR = "/tmp/claude-subagents";
const FACTS_SCRIPT = `${WORKTREE}/scripts/refresh-facts.sh`;

/** A repository script that only rewrites generated rows of a doc in the worktree. */
const filesystem: SubagentFilesystemView = {
  canonicalize: (path) => path,
  readScript: (path) =>
    path === FACTS_SCRIPT
      ? { kind: "text", text: "#!/usr/bin/env bash\nset -euo pipefail\nsed -i \"s/^| files | .* |$/| files | $(ls | wc -l) |/\" \"$1/docs/feature-guard-map.md\"\n" }
      : { kind: "unreadable", reason: "no such file" },
};

const context: SubagentAuthorityContext = {
  cwd: WORKTREE,
  home: "/home/u",
  runs: { kind: "known", directories: [RUN] },
  protectedDirectories: [SUBAGENT_DIR, "/home/u/dev/loom/machines"],
  helperOperations: AUTHORITY_HELPER_OPERATIONS,
  hookRoutes: HARNESS_HOOK_ROUTES,
  readOnlyScripts: [],
  typedScripts: [],
  cdSearchPath: [],
  environment: parseInheritedEnvironment({}),
  filesystem,
};

const subagentVerdict = (command: string): string => {
  const decision = decideSubagentAuthority(command, context);
  return decision.kind === "allow" ? "allow" : decision.refusal.rule;
};

const SUBMIT = `loom helper security-audit submit x`;

describe("the subagent guard allows an implementer's ordinary work in its worktree (#315)", () => {
  it.each([
    ["sed -i doc edit", `sed -i 's|/\\*\\*|/*|' engine/src/core/x.ts`],
    ["perl -pi doc edit", `perl -pi -e 's/old/new/' docs/x.md`],
    ["2>&1", `npx tsc --noEmit -p . 2>&1`],
    ["perl -0ne import scan with [^}]* and $1", `perl -0ne 'print "$1\\n" while /import \\{([^}]*)\\}/g' engine/src/core/x.ts`],
    ["perl -lne with a brace regex", `perl -lne 'print $1 if /\\{([^}]*)\\}/' engine/src/core/x.ts`],
    ["awk brace regex with $1", `awk '/\\{([^}]*)\\}/ {print $1}' engine/src/core/x.ts`],
    ["find/wc count echoing \"$src\"", `find engine/src -name '*.ts' | while read -r src; do echo "$src"; done | wc -l`],
    ["command substitution", `wc -l $(git ls-files engine/src)`],
    ["heredoc into a worktree file", `cat > notes.md <<'EOF'\n/** a Javadoc opener */\nEOF`],
    ["python heredoc assigning pi and claude", `python3 - <<'EOF'\npi = 3.14\nclaude = "x"\nprint(pi, claude)\nEOF`],
    ["python heredoc with a brace regex", `python3 - <<'EOF'\nimport re\nprint(re.findall(r'\\{([^}]*)\\}', open('x.ts').read()))\nEOF`],
    ["sed -i delete pattern", `sed -i "/^  ['output-read', false],$/d" engine/src/core/x.ts`],
    ["node code naming .claude/ paths in strings", `node -e 'const p = ".claude/plans/x.md"; console.log(p)'`],
    ["node -e with no program word, its output redirected", `echo x | node -e &> out.txt`],
    ["a head named after an Object.prototype member", `toString -e x`],
    ["repo script that rewrites generated rows", `bash scripts/refresh-facts.sh ${WORKTREE}`],
  ])("%s", (_name, command) => {
    expect(subagentVerdict(command)).toBe("allow");
  });
});

describe("the subagent guard still refuses every real authority write, and code that makes one", () => {
  const ledger = `${RUN}/${SECURITY_AUDIT_RUN_FILES.ledger}`;
  it.each([
    ["redirect into the subagent dir", `echo x > ${SUBAGENT_DIR}/ledger.json`, "authority-path-write"],
    ["sed -i on a run's ledger", `sed -i 's/a/b/' ${ledger}`, "authority-path-write"],
    ["perl -pi on a run's ledger", `perl -pi -e 's/a/b/' ${ledger}`, "authority-path-write"],
    ["perl -le code unlinking in the subagent dir", `perl -le 'unlink "${SUBAGENT_DIR}/x"'`, "authority-path-write"],
    ["bash -ec removing the subagent dir", `bash -ec 'rm -rf ${SUBAGENT_DIR}'`, "authority-path-write"],
    // Each runs code a one-flag reader missed (a bundled, attached or repeated
    // flag); the grammar in core/shell-inline-program judges it as code.
    ["perl -le", `perl -le 'system("${SUBMIT}")'`, "interpreter-authority-code"],
    ["perl -0777 -ne", `perl -0777 -ne 'system("${SUBMIT}")' f`, "interpreter-authority-code"],
    ["perl -E", `perl -E 'system("${SUBMIT}")'`, "interpreter-authority-code"],
    ["perl's second -e", `perl -e 'print 1;' -e 'system("${SUBMIT}")'`, "interpreter-authority-code"],
    ["perl -e attached", `perl -e'system("${SUBMIT}")'`, "interpreter-authority-code"],
    ["python3 -Sc", `python3 -Sc 'import os; os.system("${SUBMIT}")'`, "interpreter-authority-code"],
    ["ruby -ne", `ruby -ne 'system("${SUBMIT}")' f`, "interpreter-authority-code"],
    ["node -pe", `node -pe 'require("child_process").execSync("${SUBMIT}")'`, "interpreter-authority-code"],
    ["node --eval=", `node --eval='require("child_process").execSync("${SUBMIT}")'`, "interpreter-authority-code"],
    ["php -R", `php -R 'system("${SUBMIT}");'`, "interpreter-authority-code"],
    ["gawk's second -e", `gawk -e 'BEGIN{}' -e '{system("${SUBMIT}")}' f`, "interpreter-authority-code"],
    // A quoted program that opens with `<` or `>` is a program, not a redirect.
    ["perl -e '<STDIN>; …'", `perl -e '<STDIN>; system("${SUBMIT}")'`, "interpreter-authority-code"],
    ["node -e '>1; …'", `node -e '>1; require("child_process").execSync("${SUBMIT}")'`, "interpreter-authority-code"],
    ["bash -ec running a writing helper", `bash -ec '${SUBMIT}'`, "authority-helper-operation"],
    ["bash -ec 'sh' running a heredoc", `bash -ec 'sh' <<'EOF'\n${SUBMIT}\nEOF`, "authority-helper-operation"],
  ])("%s", (_name, command, rule) => {
    expect(subagentVerdict(command)).toBe(rule);
  });

  it("names the rule that matched and the exact path it judged", () => {
    const decision = decideSubagentAuthority(`sed -i 's/a/b/' ${ledger}`, context);
    if (decision.kind !== "refuse") throw new Error("expected a refusal");
    const text = renderSubagentAuthorityRefusal(decision.refusal, context);
    expect(text).toContain("Rule: authority-path-write");
    expect(text).toContain(`may write ${ledger}`);
    expect(text).toContain(`Offending segment: ${JSON.stringify(`sed -i 's/a/b/' ${ledger}`)}`);
  });
});

describe("the state-file guard allows the orchestrator's read-only work (#315)", () => {
  it.each([
    ["grep of retros, then a gh loop behind GH_TOKEN=", `grep -l foo .claude/retros/*.md; for q in a b; do GH_TOKEN=$T gh issue list --repo o/r --search "$q"; done`],
    ["read-only loop binding a run-directory path", `for p in $(jq -r '.x[]' .claude/reviews/wave-gate-runs/run-1/result.json); do f=".claude/reviews/wave-gate-runs/run-1/$p"; jq . "$f"; done`],
    ["helper through a variable, chained", `L=/x/engine/src/cli.ts; bun $L helper status && echo ok`],
    ["helper through a variable, redirected", `bun $L helper status > /tmp/out.txt`],
    ["rescope-task with a quoted glob, chained", `bun $L helper rescope-task --task T1 --files 'src/**/*.ts' && echo done`],
  ])("%s", (_name, command) => {
    expect(guardDecision(command)).toBe("allow");
  });

  it.each([
    ["rm of a state glob", `rm -rf .claude/stat*`],
    ["a redirect into the task graph", `echo {} > .claude/state/active_task_graph.json`],
  ])("still blocks %s", (_name, command) => {
    expect(guardDecision(command)).toBe("block");
  });
});
