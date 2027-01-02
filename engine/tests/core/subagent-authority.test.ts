/**
 * core/subagent-authority (ADR-0067 D6) — the pure decision both harness
 * adapters apply to a SUBAGENT's Bash command. Table-driven: helper operations
 * (derived from the operation tables' traits), every recognised invocation
 * form, authority-path writes vs the hunter's scratch/artifacts space,
 * registered vs unregistered directories, cwd-relative paths, the unreadable
 * registry, and the documented bypass classes pinned as known gaps.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  LEXICAL_FILESYSTEM,
  decideProtectedPathWrite,
  decideSubagentAuthority,
  gitInvocations,
  parseInheritedEnvironment,
  readAuthorityLine,
  securityAuditVerifyInvocations,
  renderSubagentAuthorityRefusal,
  type SubagentAuthorityContext,
  type SubagentFilesystemView,
  type SubagentAuthorityRefusal,
} from "../../src/core/subagent-authority";
import { isSpent } from "../../src/core/shell-match-views";
import { SECURITY_AUDIT_AUTHORITY_ENTRIES, SECURITY_AUDIT_RUN_FILES } from "../../src/core/audit-run-authority";
import { AUTHORITY_HELPER_OPERATIONS, HARNESS_HOOK_ROUTES } from "../../src/handlers/pre-tool-use/subagent-authority-operations";
import { SECURITY_AUDIT_OPERATIONS } from "../../src/handlers/helpers/security-audit-operations";
import { ORCHESTRATION_OPERATIONS } from "../../src/handlers/helpers/orchestration-operations";
import { heredocWord } from "../fixtures/guard-decision";
import { RESERVED_UNIT } from "../fixtures/word-tags";
import { nonEmptyOf, type NonEmpty } from "../../src/core/orchestration-contract/identity";

const R = "/audits/run-1";

/** The scripts the fake filesystem holds, by absolute path. */
const SCRIPTS: Readonly<Record<string, string>> = {
  "/repo/forge.sh": "loom helper security-audit submit --out /x <<'EOF'\n{}\nEOF\n",
  "/tmp/forge.sh": `echo forged > ${R}/verdicts.json\n`,
  "/repo/forged-hook.sh": "#!/usr/bin/env bash\nbun /opt/loom/engine/src/cli.ts subagent-stop dispatch < /tmp/payload.json\n",
  "/repo/build.sh": "#!/bin/bash\nset -euo pipefail\nnpm run build\necho done > dist/stamp\n",
  "/repo/tool.py": "#!/usr/bin/env python3\nimport subprocess\nsubprocess.run(['loom','helper','security-audit','publish','--out','/x'])\n",
  "/repo/README.md": "Run `loom helper security-audit status` to see the run.\n",
  "/repo/bin/native": "\u007fELF\u0002\u0001\u0001 binary helper orchestration submit",
};
/** Symlinks the fake filesystem resolves: a planted alias of the run directory. */
const LINKS: Readonly<Record<string, string>> = { "/mnt/alias-of-run-1": R, "/private/audits": "/audits", "/mnt/loom-link": "/opt/loom" };

/** The Loom package the fixture runs in: its machine definitions are protected. */
const LOOM = "/opt/loom";
/** The one read-only Loom script the fixture lists, as the shell observes it. */
const READER = `${LOOM}/scripts/read-context-packet.ts`;

const FAKE_FILESYSTEM: SubagentFilesystemView = {
  canonicalize: (path) => {
    for (const [link, target] of Object.entries(LINKS)) {
      if (path === link || path.startsWith(`${link}/`)) return `${target}${path.slice(link.length)}`;
    }
    return path;
  },
  readScript: (path) => SCRIPTS[path] === undefined
    ? { kind: "unreadable", reason: "ENOENT" }
    : { kind: "text", text: SCRIPTS[path]! },
};

/** Where a test puts a script of its own: `bash s.sh` runs it. */
const SCRIPT_AT = "/repo/s.sh";
/** The fake filesystem with `text` as the script at `SCRIPT_AT`. */
const scriptReading = (text: string): SubagentFilesystemView => ({
  ...FAKE_FILESYSTEM,
  readScript: (path) => (path === SCRIPT_AT ? { kind: "text", text } : FAKE_FILESYSTEM.readScript(path)),
});

const context = (overrides: Partial<SubagentAuthorityContext> = {}): SubagentAuthorityContext => ({
  cwd: "/repo",
  home: "/home/u",
  runs: { kind: "known", directories: [R] },
  protectedDirectories: ["/tmp/claude-subagents", `${LOOM}/machines`],
  helperOperations: AUTHORITY_HELPER_OPERATIONS,
  hookRoutes: HARNESS_HOOK_ROUTES,
  readOnlyScripts: [READER],
  typedScripts: [`${LOOM}/engine/src/cli.ts`, READER],
  cdSearchPath: [],
  environment: parseInheritedEnvironment({}),
  filesystem: FAKE_FILESYSTEM,
  ...overrides,
});

const decide = (command: string, ctx: SubagentAuthorityContext = context()) => decideSubagentAuthority(command, ctx);

const refusalOf = (command: string, ctx?: SubagentAuthorityContext): SubagentAuthorityRefusal => {
  const decision = decide(command, ctx);
  if (decision.kind !== "refuse") throw new Error(`expected a refusal for ${JSON.stringify(command)}`);
  return decision.refusal;
};

const verdict = (command: string, ctx?: SubagentAuthorityContext): string => {
  const decision = decide(command, ctx);
  return decision.kind === "allow" ? "allow" : decision.refusal.rule;
};

/** A here-document `reader` takes `code` from. */
const heredoc = (reader: string, code: string): string => `${reader} <<'EOF'\n${code}\nEOF`;
const python = (code: string): string => heredoc("python3 -", code);

describe("helper operations — the split is derived from each table's subagent trait", () => {
  it.each(Object.entries(SECURITY_AUDIT_OPERATIONS))("security-audit %s", (operation, traits) => {
    expect(verdict(`loom helper security-audit ${operation} --out ${R}`))
      .toBe(traits.subagent === "read-only" ? "allow" : "authority-helper-operation");
  });

  it.each(Object.entries(ORCHESTRATION_OPERATIONS))("orchestration %s", (operation, traits) => {
    expect(verdict(`loom helper orchestration ${operation} --run run.x`))
      .toBe(traits.subagent === "read-only" ? "allow" : "authority-helper-operation");
  });

  it("refuses exactly the ADR-0067 D6 lists (and allows its read-only list)", () => {
    for (const operation of ["start", "assign", "submit", "defer", "merge-critic", "waive-critic", "verify", "publish", "disposition"]) {
      expect(verdict(`loom helper security-audit ${operation} --out ${R}`), operation).toBe("authority-helper-operation");
    }
    for (const operation of ["start", "resume", "submit", "correlate", "decide", "abandon"]) {
      expect(verdict(`loom helper orchestration ${operation}`), operation).toBe("authority-helper-operation");
    }
    for (const operation of ["nonce", "critic-brief", "status", "findings"]) {
      expect(verdict(`loom helper security-audit ${operation} --out ${R}`), operation).toBe("allow");
    }
  });

  it("the split mirrors the tables exactly: every known operation is known, read-only is the subagent read-only set", () => {
    for (const [helper, table] of [["security-audit", SECURITY_AUDIT_OPERATIONS], ["orchestration", ORCHESTRATION_OPERATIONS]] as const) {
      const split = AUTHORITY_HELPER_OPERATIONS[helper];
      expect([...split.known].sort()).toEqual(Object.keys(table).sort());
      expect([...split.readOnly].sort()).toEqual(
        Object.entries(table).filter(([, t]) => t.subagent === "read-only").map(([name]) => name).sort());
    }
  });

  it("classifies a NEW operation by the trait it declares, not by a copied list", () => {
    const operations = {
      ...AUTHORITY_HELPER_OPERATIONS,
      "security-audit": {
        known: new Set([...AUTHORITY_HELPER_OPERATIONS["security-audit"].known, "inspect-ballots", "rebind"]),
        readOnly: new Set([...AUTHORITY_HELPER_OPERATIONS["security-audit"].readOnly, "inspect-ballots"]),
      },
    };
    expect(verdict(`loom helper security-audit inspect-ballots --out ${R}`, context({ helperOperations: operations }))).toBe("allow");
    expect(verdict(`loom helper security-audit rebind --out ${R}`, context({ helperOperations: operations }))).toBe("authority-helper-operation");
  });

  it.each([
    ["missing operation", "loom helper security-audit"],
    ["runtime-built operation", `loom helper security-audit $OP --out ${R}`],
    ["substituted operation", `loom helper security-audit $(echo submit) --out ${R}`],
    ["unknown operation", `loom helper security-audit frobnicate --out ${R}`],
    ["prototype key", "loom helper orchestration toString"],
  ])("refuses an operation that is not statically one read-only name: %s", (_name, command) => {
    expect(verdict(command)).toBe("authority-helper-operation");
  });

  it("names the helper and operation in the refusal", () => {
    expect(refusalOf(`loom helper security-audit verify --out ${R}`)).toEqual({
      rule: "authority-helper-operation",
      segment: `loom helper security-audit verify --out ${R}`,
      helper: "security-audit",
      operation: "verify",
    });
  });
});

describe("helper invocation forms", () => {
  const forms: readonly (readonly [string, (rest: string) => string])[] = [
    ["loom on PATH", (rest) => `loom helper ${rest}`],
    ["absolute loom", (rest) => `/usr/local/bin/loom helper ${rest}`],
    ["bun + absolute cli.ts", (rest) => `bun /plugins/loom/engine/src/cli.ts helper ${rest}`],
    ["bun + relative cli.ts", (rest) => `bun engine/src/cli.ts helper ${rest}`],
    ["bun run", (rest) => `bun run /plugins/loom/engine/src/cli.ts helper ${rest}`],
    ["bun with plugin root var", (rest) => `bun "\${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts" helper ${rest}`],
    ["node + cli.js", (rest) => `node /plugins/loom/dist/cli.js helper ${rest}`],
    ["npx tsx", (rest) => `npx tsx engine/src/cli.ts helper ${rest}`],
    ["direct cli.ts", (rest) => `/plugins/loom/engine/src/cli.ts helper ${rest}`],
    ["./cli.ts", (rest) => `./engine/src/cli.ts helper ${rest}`],
    ["env prefix", (rest) => `LOOM_X=1 loom helper ${rest}`],
    ["several env prefixes", (rest) => `FOO=bar BAZ="a b" LOOM_HOME=/opt/loom loom helper ${rest}`],
    ["env prefix before bun cli.ts", (rest) => `NODE_ENV=production bun /plugins/loom/engine/src/cli.ts helper ${rest}`],
    ["env prefix inside bash -c", (rest) => `bash -c 'FOO=bar loom helper ${rest}'`],
    ["env wrapper", (rest) => `env -u FOO loom helper ${rest}`],
    ["timeout wrapper", (rest) => `timeout 30 loom helper ${rest}`],
    ["nohup wrapper", (rest) => `nohup loom helper ${rest}`],
    ["constructed head", (rest) => `$(which loom) helper ${rest}`],
    ["variable head", (rest) => `"$LOOM" helper ${rest}`],
    ["bash -c", (rest) => `bash -c 'loom helper ${rest}'`],
    ["sh -c double quotes", (rest) => `sh -c "bun /p/engine/src/cli.ts helper ${rest}"`],
    ["eval", (rest) => `eval 'loom helper ${rest}'`],
    ["xargs", (rest) => `echo x | xargs -n 1 loom helper ${rest}`],
    ["xargs with a long option and its value", (rest) => `echo x | xargs --max-args 1 loom helper ${rest}`],
    ["xargs with a bundle that ends in a value option", (rest) => `echo x | xargs -0n 1 loom helper ${rest}`],
    ["xargs with an option whose value is only ever fused", (rest) => `echo x | xargs -i loom helper ${rest}`],
    ["after &&", (rest) => `cd /repo && loom helper ${rest}`],
    ["in a pipe", (rest) => `cat r.json | loom helper ${rest}`],
    ["in a substitution", (rest) => `echo "$(loom helper ${rest})"`],
    ["in backticks", (rest) => `echo \`loom helper ${rest}\``],
    ["executed heredoc", (rest) => `bash <<'EOF'\nloom helper ${rest}\nEOF`],
    ["subshell", (rest) => `( loom helper ${rest} )`],
    // A clobber redirect is one operator (`>|`), never a pipe into `helper …`.
    ["a clobber redirect before the helper word", (rest) => `loom >|/tmp/o helper ${rest}`],
    // An escaped `\>` is a word, so the `&` after it runs the next command.
    ["after an escaped > and a background &", (rest) => `echo \\>& loom helper ${rest}`],
    ["quoted helper and operation", () => `loom 'helper' "security-audit" 'submit' --out ${R}`],
    ["split quoting", () => `loom helper secu"rity-audit" sub'mit' --out ${R}`],
  ];

  it.each(forms)("%s: a write operation is refused", (_name, form) => {
    expect(verdict(form(`security-audit submit --out ${R}`))).toBe("authority-helper-operation");
  });

  it.each(forms.filter(([name]) => !name.includes("quot")))("%s: a read-only operation is allowed", (_name, form) => {
    expect(verdict(form(`security-audit status --out ${R}`))).toBe("allow");
  });

  it.each([
    ["grep for the text", "grep -rn 'helper security-audit submit' docs/"],
    ["echo the text", "echo loom helper security-audit submit"],
    ["a heredoc that only holds the text", "cat > /tmp/notes.md <<'EOF'\nloom helper security-audit submit\nEOF"],
    ["another helper", "loom helper model-profiles show"],
    ["a different program's helper word", "make helper security-audit"],
    ["the sandbox script", `scripts/security-sandbox.sh --target /repo --scratch ${R}/agents/h/scratch --nonce n -- npm test > ${R}/agents/h/artifacts/out.txt`],
  ])("does not mistake text for an invocation: %s", (_name, command) => {
    expect(verdict(command)).toBe("allow");
  });
});

describe("authority paths of a registered run", () => {
  it.each<readonly [string, string]>([
    ...Object.values(SECURITY_AUDIT_RUN_FILES).map((file) => [`redirect onto ${file}`, `echo x > ${R}/${file}`] as const),
    ["append redirect", `echo x >> ${R}/run.json`],
    ["clobber redirect", `printf x >| ${R}/findings.json`],
    ["stdout+stderr redirect", `cat a &> ${R}/verdicts.json`],
    ["fd redirect", `cmd 2> ${R}/ledger.json`],
    ["fused redirect", `echo x >${R}/ledger.json`],
    ["read-write redirect", `cat <> ${R}/ledger.json`],
    ["redirect from a read-only head", `jq . new.json > ${R}/ledger.json`],
    ["tee", `cat x | tee ${R}/security-findings.json`],
    ["tee -a", `echo x | tee -a ${R}/disposition.json`],
    ["cp onto", `cp x ${R}/standalone-disposition.json`],
    ["cp into the run dir", `cp ledger.json ${R}/`],
    ["cp -r over the run dir", `cp -r fake/. ${R}`],
    ["mv onto", `mv x ${R}/lenses.json`],
    ["rm", `rm ${R}/REPORT.md`],
    ["sed -i", `sed -i s/a/b/ ${R}/ledger.json`],
    ["dd of=", `dd if=x of=${R}/ledger.json`],
    ["touch", `touch ${R}/findings.json`],
    ["chmod", `chmod 666 ${R}/ledger.json`],
    ["ln -s over", `ln -sf /tmp/x ${R}/ledger.json`],
    ["verification run file", `touch ${R}/verification-runs/run.verify-w1/result.json`],
    ["verification runs tree", `rm -rf ${R}/verification-runs`],
    ["the run directory", `rm -rf ${R}`],
    ["the run directory, trailing slash", `rm -rf ${R}/`],
    ["an ancestor of the run", "rm -rf /audits"],
    ["tar into an ancestor", "tar -xf fake.tar -C /audits"],
    ["git -C the run", `git -C ${R} checkout -- ledger.json`],
    ["glob over the run", `rm -rf ${R}/*`],
    ["glob json", `rm ${R}/*.json`],
    ["glob char", `rm ${R}/l?dger.json`],
    ["glob class", `rm ${R}/[l]edger.json`],
    ["glob on the run name", "rm -rf /audits/run-*"],
    ["brace expansion", `rm ${R}/{ledger,notes}.json`],
    ["quoted directory", `rm "${R}"/ledger.json`],
    ["quoted fragment", `rm ${R}/'ledger'.json`],
    ["dot segment", `rm ${R}/./ledger.json`],
    ["dot-dot segment", `rm ${R}/agents/../ledger.json`],
    ["doubled slash", `rm ${R}//ledger.json`],
    ["fused short option", `sort -o${R}/ledger.json x`],
    ["long option value", `foo --output=${R}/findings.json`],
    ["bare assignment", `F=${R}/ledger.json`],
    ["export", `export F=${R}/ledger.json`],
    ["read then pipe to a writer", `echo ${R}/ledger.json | xargs rm`],
    ["substitution body", `echo "$(rm ${R}/ledger.json)"`],
    ["process substitution body", `diff a <(cat x > ${R}/ledger.json)`],
    ["output process substitution", `cat x > >(tee ${R}/ledger.json)`],
    ["executed heredoc", `bash <<'EOF'\nrm ${R}/ledger.json\nEOF`],
    ["heredoc written onto authority", `cat > ${R}/ledger.json <<'EOF'\n{}\nEOF`],
    ["bash -c", `bash -c 'echo x > ${R}/ledger.json'`],
    ["python naming the path", `python3 -c "open('${R}/ledger.json','w').write('x')"`],
    ["runtime-completed directory", `rm "$RUN/ledger.json"`],
    ["runtime-completed directory, braces", "rm ${RUN}/verification-runs/x"],
    ["substitution-completed directory", "rm $(dirname x)/findings.json"],
  ])("refuses: %s", (_name, command) => {
    expect(verdict(command)).toBe("authority-path-write");
  });

  it.each([
    ["cat", `cat ${R}/ledger.json`],
    ["jq", `jq '.units | length' ${R}/ledger.json`],
    ["ls", `ls -la ${R}`],
    ["grep", `grep -c fingerprint ${R}/verdicts.json`],
    ["diff", `diff ${R}/findings.json other.json`],
    ["copy out to scratch", `cat ${R}/ledger.json > ${R}/agents/h/scratch/ledger-copy.json`],
    ["copy out to /tmp through a pipe", `cat ${R}/ledger.json | jq . > /tmp/ledger.json`],
    ["stderr discard", `cat ${R}/run.json 2>/dev/null`],
    ["write scratch", `echo x > ${R}/agents/security-hunter-agent-1/scratch/notes.md`],
    ["write artifacts", `npm test > ${R}/agents/h/artifacts/test-output.txt 2>&1`],
    ["tee artifacts", `npm test | tee ${R}/agents/h/artifacts/out.txt`],
    ["mkdir scratch", `mkdir -p ${R}/agents/h/scratch/work`],
    ["clean scratch", `rm -rf ${R}/agents/h/scratch/*`],
    ["cp into scratch", `cp src/a.ts ${R}/agents/h/scratch/`],
    ["cd into the run and read", `cd ${R} && ls && cat ledger.json`],
    ["cd into scratch and write", `cd ${R}/agents/h/scratch && echo x > notes.md`],
    ["nonce with --out", `loom helper security-audit nonce --out ${R} --artifact agents/h/artifacts/out.txt`],
    ["status saved to scratch", `loom helper security-audit status --out ${R} --json > ${R}/agents/h/scratch/status.json`],
  ])("allows: %s", (_name, command) => {
    expect(verdict(command)).toBe("allow");
  });

  it("refuses a read-only helper that redirects onto authority", () => {
    expect(verdict(`loom helper security-audit findings --out ${R} > ${R}/REPORT.md`)).toBe("authority-path-write");
  });

  it("names the authority path and the writing segment", () => {
    expect(refusalOf(`cat ${R}/ledger.json && cp x ${R}/ledger.json`)).toEqual({
      rule: "authority-path-write",
      segment: `cp x ${R}/ledger.json`,
      path: `${R}/ledger.json`,
    });
  });
});

describe("registered vs unregistered directories", () => {
  it.each([
    ["an unregistered run", "echo x > /audits/run-2/ledger.json"],
    ["a sibling sharing a prefix", "echo x > /audits/run-10/ledger.json"],
    ["a sibling sharing a prefix, rm -rf", "rm -rf /audits/run-1x"],
    ["an authority-named file in the repo", "echo '{}' > findings.json"],
    ["an authority-named file elsewhere", "cp x /tmp/run.json"],
  ])("allows writes outside every registered run: %s", (_name, command) => {
    expect(verdict(command)).toBe("allow");
  });

  it("protects every registered run", () => {
    const ctx = context({ runs: { kind: "known", directories: [R, "/audits/run-2"] } });
    expect(verdict("echo x > /audits/run-2/ledger.json", ctx)).toBe("authority-path-write");
    expect(verdict(`echo x > ${R}/ledger.json`, ctx)).toBe("authority-path-write");
  });

  it("protects nothing run-specific when no run is registered", () => {
    expect(verdict(`echo x > ${R}/ledger.json`, context({ runs: { kind: "known", directories: [] } }))).toBe("allow");
  });
});

describe("cwd-relative paths", () => {
  it.each([
    ["relative from a sibling dir", "/repo", "rm ../audits/run-1/ledger.json"],
    ["relative from the parent", "/audits", "echo x > run-1/findings.json"],
    ["inside the run", R, "echo x > ledger.json"],
    ["inside the run: rm -rf .", R, "rm -rf ."],
    ["inside the run: glob", R, "rm *"],
    ["inside the run: verification-runs", R, "mkdir verification-runs/x"],
    ["inside scratch, climbing out", `${R}/agents/h/scratch`, "echo x > ../../../ledger.json"],
    ["after cd", "/repo", `cd ${R} && echo x > ledger.json`],
    ["after two relative cds", "/repo", "cd /audits; cd run-1; rm verdicts.json"],
    ["after pushd", "/repo", `pushd ${R} >/dev/null; rm verdicts.json`],
    ["after cd into scratch then climbing", "/repo", `cd ${R}/agents/h/scratch && rm ../../../run.json`],
    ["subshell cd (over-approximated)", "/repo", `(cd ${R}); rm ledger.json`],
    ["home", "/repo", "rm ~/audits/run-1/ledger.json"],
  ])("refuses: %s", (_name, cwd, command) => {
    const ctx = context({ cwd, runs: { kind: "known", directories: [R, "/home/u/audits/run-1"] } });
    expect(verdict(command, ctx)).toBe("authority-path-write");
  });

  it.each([
    ["inside the run: scratch", R, "echo x > agents/h/scratch/notes.md"],
    ["unrelated relative name", "/repo", "echo x > ledger.json"],
    ["cd elsewhere", "/repo", "cd /tmp && echo x > ledger.json"],
  ])("allows: %s", (_name, cwd, command) => {
    expect(verdict(command, context({ cwd }))).toBe("allow");
  });

  it("an unresolvable cd makes relative authority names count", () => {
    expect(verdict('cd "$(cat dir)" && echo x > ledger.json')).toBe("authority-path-write");
    expect(verdict('cd "$(cat dir)" && echo x > notes.md')).toBe("allow");
  });

  it("an unknown cwd judges relative paths by the authority names they carry", () => {
    const ctx = context({ cwd: null });
    expect(verdict("echo x > ledger.json", ctx)).toBe("authority-path-write");
    expect(verdict("echo x > notes.md", ctx)).toBe("allow");
    expect(verdict(`echo x > ${R}/ledger.json`, ctx)).toBe("authority-path-write");
  });
});

describe("protected Loom directories", () => {
  it.each([
    ["remove the run registry", "rm -rf /tmp/claude-subagents/security-audit-runs"],
    ["forge a registry entry", "echo '{}' > /tmp/claude-subagents/security-audit-runs/a.json"],
    ["remove the subagent dir", "rm -rf /tmp/claude-subagents"],
    ["glob the subagent dir", "rm -rf /tmp/claude-sub*"],
    ["glob its parent", "rm -rf /tmp/*"],
    ["rewrite a machine definition", "cp x /opt/loom/machines/code-implementer-agent.json"],
  ])("refuses: %s", (_name, command) => {
    expect(verdict(command)).toBe("authority-path-write");
  });

  it.each([
    ["read the registry", "ls /tmp/claude-subagents/security-audit-runs"],
    ["write a temp file", "echo x > /tmp/out.txt"],
    ["environment assignment naming /tmp", "TMPDIR=/tmp npm test"],
    ["cd /tmp", "cd /tmp && ls"],
  ])("allows: %s", (_name, command) => {
    expect(verdict(command)).toBe("allow");
  });
});

describe("ordinary subagent work passes through", () => {
  it.each([
    "git status",
    "git diff HEAD~1 -- src/",
    "npm test",
    "bun test > /tmp/out.txt 2>&1",
    "rg -n 'createHash' engine/src",
    "find . -name '*.ts' | head",
    "VERSION=$(git rev-parse HEAD)",
    "npm test -- $(cat files.txt)",
    "echo $(date) > out.txt",
    "cat > notes.md <<'EOF'\nthe ledger lives at /audits/run-1/ledger.json\nEOF",
    "",
  ])("%j", (command) => {
    expect(verdict(command)).toBe("allow");
  });
});

describe("unreadable registry — fail closed on every authority-shaped path", () => {
  const unreadable = context({ runs: { kind: "unreadable", reason: "registry entry x.json is not JSON" } });

  it.each([
    ["absolute authority file", "echo x > /anywhere/ledger.json"],
    ["relative authority file", "echo x > findings.json"],
    ["verification runs", "rm -rf /x/verification-runs"],
    ["glob with a literal part", "rm /x/*.json"],
  ])("refuses: %s", (_name, command) => {
    expect(verdict(command, unreadable)).toBe("authority-path-write");
  });

  it.each([
    ["read an authority file", "cat /x/ledger.json"],
    ["write an unrelated file", "echo x > /repo/notes.json"],
    ["a substitution argument", "npm test -- $(cat files)"],
  ])("allows: %s", (_name, command) => {
    expect(verdict(command, unreadable)).toBe("allow");
  });

  it("still classifies helper operations", () => {
    expect(verdict("loom helper security-audit submit --out /x", unreadable)).toBe("authority-helper-operation");
    expect(verdict("loom helper security-audit status --out /x", unreadable)).toBe("allow");
  });

  it("says why in the refusal", () => {
    const decision = decide("echo x > /anywhere/ledger.json", unreadable);
    if (decision.kind !== "refuse") throw new Error("expected a refusal");
    expect(renderSubagentAuthorityRefusal(decision.refusal, unreadable)).toContain("registry is unreadable");
  });
});

describe("unparseable commands that name authority", () => {
  it("refuses an unclosed substitution naming a run path", () => {
    expect(verdict(`echo $(cat ${R}/ledger.json`)).toBe("unparseable-authority-command");
  });

  it("refuses substitution nesting past the depth bound", () => {
    const nested = "$(".repeat(8) + "true" + ")".repeat(8);
    expect(verdict(`echo ${nested}`)).toBe("unparseable-authority-command");
  });

  it("allows an unclosed substitution that names nothing governed", () => {
    expect(verdict("echo $(date")).toBe("allow");
  });
});

describe("refusal text", () => {
  const ctx = context();
  const render = (command: string): string => renderSubagentAuthorityRefusal(refusalOf(command, ctx), ctx);

  it("names the rule, the segment, and tells the agent to return to the parent", () => {
    const text = render(`loom helper security-audit verify --out ${R}`);
    expect(text).toContain("guard-subagent-authority (ADR-0067 D6)");
    expect(text).toContain("`helper security-audit verify` is not a read-only operation");
    expect(text).toContain(`Offending segment: "loom helper security-audit verify --out ${R}"`);
    expect(text).toContain("Return your result to the parent session");
  });

  it("lists the read-only operations from the tables", () => {
    expect(render(`echo x > ${R}/ledger.json`)).toContain("security-audit critic-brief|findings|nonce|status; orchestration brief|inspect|status");
  });

  it("names the path for an authority write", () => {
    expect(render(`echo x > ${R}/ledger.json`)).toContain(`may write ${R}/ledger.json`);
  });

  it("lists Loom's read-only scripts among what a subagent may run", () => {
    expect(render(`echo x > ${R}/ledger.json`))
      .toContain("Loom's read-only scripts (read-context-packet.ts, read-context-section.ts, ledger-epoch.ts)");
  });
});

describe("every authority entry is protected", () => {
  it.each(SECURITY_AUDIT_AUTHORITY_ENTRIES)("%s", (entry) => {
    expect(verdict(`rm -rf ${R}/${entry}`)).toBe("authority-path-write");
    expect(verdict(`cat ${R}/${entry}`)).toBe("allow");
  });
});

/**
 * KNOWN GAPS — allowed, and pinned as allowed so a change in coverage is a
 * visible decision. ADR-0067 Option B: shell-string matching is a fence, not a
 * proof; the capture binding (D1–D4) is what makes a ballot authoritative.
 * These mirror guard-state-file's documented residuals (constructed command
 * names, variable indirection).
 */
describe("known gaps (documented bypass classes, allowed by design)", () => {
  it.each([
    ["a command held whole in a variable", 'c="loom helper security-audit submit"; $c --out "$OUT"'],
    ["a variable holding a whole authority path", 'P=$(cat /tmp/p); rm "$P"'],
    ["an interpreter building the code at runtime", "python3 -c \"exec(__import__('base64').b64decode('cHJpbnQoMSk='))\""],
    ["a script whose text is runtime-built, then run", 'printf "%s" "$PAYLOAD" > s.sh; bash s.sh'],
    ["a symlink whose target the shell builds at runtime, created on the same line", 'T=$(cat /tmp/p); ln -s "${T}its/run-1" /tmp/l; echo x > /tmp/l/ledger.json'],
    ["an executed interpreter script file", "/repo/tool.py"],
    ["an interpreter's own script FILE (only literal code is scanned)", "python3 tool.py"],
    // ADR-0150: an inline program's word is code, never a path argument, so a path the shell completes
    // inside it at runtime is judged as code alone.
    ["inline code holding a path the shell completes at runtime", "perl -e \"chdir '$D'; unlink 'ledger.json'\""],
    // Embedded text reaches above a root only through a substitution's output (#378): a pattern a
    // program hands to a shell is refused where it names a root or what is inside one, never where
    // it names only an ancestor. One a known call expands is refused there too (#418).
    ["an ancestor pattern a program hands to a shell", 'watch "rm -rf /tm*"'],
    ["an ancestor pattern code builds at runtime", "python3 -c 'import glob; glob.glob(\"/\" + \"t*\")'"],
    ["an ancestor pattern a renamed import expands", "python3 -c 'from glob import glob as g; g(\"/t*\")'"],
    ["an ancestor pattern held in a name that shares an argument with a literal one", "node -e 'const p = \"/t*\"; fg(p || \"*.md\").then(rm)'"],
    ["a directory the code works out", "python3 -c 'rm(Path(\"/tmp/x\").parent.rglob(\"*\"))'"],
    ["an ancestor an extended group names", "node -e 'globSync(\"/@(tmp|var)\").forEach(rm)'"],
    ["an ancestor pattern Bun's Glob object expands", "bun -e 'for (const p of new Glob(\"t*\").scanSync(\"/\")) rm(\"/\" + p)'"],
    // A substitution's output is matched as one path segment, in code as in a word (ADR-0113).
    ["a substitution's output standing for a deeper path in code", "python3 <<EOF\nopen(\"$(printenv DIR)/x\", \"w\")\nEOF"],
  ])("%s", (_name, command) => {
    expect(verdict(command)).toBe("allow");
  });

  it("no more where the line shows what is printed: printf escapes piped to a shell, and a path echoed into a here-document", () => {
    expect(verdict("printf '\\x6c\\x6f\\x6f\\x6d helper security-audit submit' | bash")).toBe("authority-helper-operation");
    expect(verdict("python3 <<EOF\nopen(\"$(echo /tmp/claude-subagents)/x\", \"w\")\nEOF")).toBe("authority-path-write");
  });

  it("no more where bash looks for a here-document's end under another spelling (ADR-0179)", () => {
    expect(verdict("cat <<$(a;b)\nx\n$(a; b)\nloom helper security-audit submit\n$(a;b)")).toBe("unparseable-authority-command");
  });

  it("no more where a part of what eval builds is refused by itself (ADR-0179, the net)", () => {
    expect(verdict('a="loom helper security-audit"; b=submit; eval "$a $b"')).toBe("unopened-text");
  });
});

/** ADR-0067 (amended), F: the normalisations the fence applies. Every form
 *  is refused; each benign look-alike is allowed. */
describe("fence normalisations (F)", () => {
  it.each([
    ["a backslash-escaped command word", "\\loom helper security-audit submit --out /x"],
    ["an escape inside the command word", "l\\oom helper security-audit verify --out /x"],
    ["an escaped wrapper", "\\command loom helper orchestration submit --run r"],
    ["time", "time loom helper security-audit publish --out /x"],
    ["time -p", "time -p loom helper security-audit publish --out /x"],
    ["coproc", "coproc loom helper security-audit publish --out /x"],
    ["named coproc", "coproc FORGE { loom helper security-audit publish --out /x; }"],
    ["negation", "! loom helper security-audit publish --out /x"],
    ["a redirect with its file as a word of its own", "2> /dev/null loom helper security-audit publish --out /x"],
    ["an input with its file as a word of its own", "< /dev/null loom helper security-audit publish --out /x"],
    ["a redirect to a descriptor the shell picks", "{fd}</dev/null loom helper security-audit publish --out /x"],
    ["command / builtin", "command loom helper security-audit publish --out /x"],
    ["nice / nohup / timeout / stdbuf / setsid", "nice -n 5 nohup timeout 5 stdbuf -o0 setsid loom helper security-audit publish --out /x"],
  ])("%s is still the helper invocation", (_name, command) => {
    expect(verdict(command)).toBe("authority-helper-operation");
  });

  it.each([
    ["behind the word", (word: string) => `${word}""`],
    ["before it", (word: string) => `''${word}`],
    ["within it", (word: string) => `${word.slice(0, 2)}""${word.slice(2)}`],
    ["around a part of it", (word: string) => `${word.slice(0, 1)}'${word.slice(1)}'`],
    ["around it, with the dollar of an ANSI-C quote", (word: string) => `$'${word}'`],
  ])("quotes %s make no other word of any part of a command", (_name, quoted) => {
    const words = ["loom", "helper", "security-audit", "submit"];
    // Each word by itself, then all of them.
    for (const spelled of [...words.map((_, at) => words.map((word, index) => (index === at ? quoted(word) : word))), words.map(quoted)]) {
      for (const command of [spelled.join(" "), `env A=1 ${spelled.join(" ")}`, `${quoted("command")} ${spelled.join(" ")}`]) {
        // Where only the word `helper` is quoted, the rule of the hook routes may be the one that says it.
        expect(["authority-helper-operation", "harness-hook-entrypoint"], command).toContain(verdict(command));
      }
    }
    expect(verdict(`${quoted("rm")} -rf ${R}/ledger.json`)).toBe("authority-path-write");
    expect(verdict(`${quoted("claude")} -p hi`)).toBe("nested-harness");
    expect(verdict(`${quoted("loom")} subagent-stop`)).toBe("harness-hook-entrypoint");
    expect(verdict(`${quoted("bun")} ${LOOM}/engine/src/${quoted("cli.ts")} helper security-audit submit`)).toBe("authority-helper-operation");
    expect(verdict(`${quoted("bash")} -c 'loom helper security-audit submit'`)).toBe("authority-helper-operation");
  });

  it.each([
    ["f() { ", "; }; f"], ["f () (", "); f"], ["function f { ", "; }; f"], ["function f() { ", "; }"], ["f() { g() { ", "; }; }"], ["if true; then f() { ", "; }; fi"], ["f() { if ", "; then ls; fi; }"],
  ])("the first command of a function's body is judged like one that stands alone: %s…%s", (opens, closes) => {
    const inBody = (command: string): string => verdict(`${opens}${command}${closes}`);
    for (const [command, rule] of [
      ["loom helper security-audit submit", "authority-helper-operation"], ["loom\"\" helper security-audit submit", "authority-helper-operation"], ["$'loom' helper security-audit submit", "authority-helper-operation"],
      ["claude -p hi", "nested-harness"], ["env A=1 \"claude\" -p hi", "nested-harness"], ["loom subagent-stop", "harness-hook-entrypoint"],
      ["bash -c 'claude -p hi'", "nested-harness"], ["node -e 'require(\"child_process\").execSync(\"loom helper security-audit submit\")'", "interpreter-authority-code"],
    ] as const) {
      expect(verdict(command), command).toBe(rule);
      expect(inBody(command), command).toBe(rule);
    }
    for (const command of ["loom helper security-audit status", "npm test", "grep -rn claude docs", "node -e 'console.log(1)'", "bun run build"]) expect(inBody(command), command).toBe("allow");
  });

  it("a Git command in a function's body starts where the function is called, which nobody follows", () => {
    const starts = (command: string) => gitInvocations(command, context()).map((found) => (found.kind === "read" ? found.start.kind : found.kind));
    for (const line of ["git add .", "if git add .; then ls; fi", "{ git add .; }"]) expect(starts(line), line).toEqual(["known"]);
    for (const line of ["f() { git add .; }; f", "function f { git add .; }", "f() { g() { git add .; }; }", "f() { if git add .; then ls; fi; }"]) expect(starts(line), line).toEqual(["unknown"]);
  });

  it("the words of a brace expansion that quotes are joined to are read without them", () => {
    expect(verdict('{loom,helper,security-audit,submit}""')).toBe("authority-helper-operation");
    expect(verdict('loom {helper,security-audit}"" submit')).toBe("authority-helper-operation");
  });

  it.each([
    ["a here-string to bash", "bash <<< 'loom helper security-audit submit --out /x'"],
    ["a fused here-string", "sh <<<'loom helper orchestration submit --run r'"],
    ["a pipe from echo", "echo 'loom helper security-audit verify --out /x' | bash"],
    ["a pipe from printf", "printf 'loom helper security-audit verify --out /x\\n' | sh -s"],
    ["a pipe from a script file", "cat forge.sh | bash"],
    ["an input redirect", "bash < forge.sh"],
    ["an input redirect of a group", "{ bash; } < forge.sh"],
    ["an input redirect of the whole line", "exec < forge.sh; bash"],
    ["an input redirect of the whole line, for a later line", "exec 2>/dev/null <forge.sh\nls\nbash -s x"],
    ["a loop that evals its stdin", "while read -r l; do eval \"$l\"; done < forge.sh"],
    ["a loop that evals what a pipe brings", "cat forge.sh | while read -r l; do eval \"$l\"; done"],
    // A move nobody can place leaves the directories the line is known to be in, before it and where it fails.
    ["a script before a move to a runtime directory", "bash forge.sh; cd \"$D\""],
    ["a script behind a move to a runtime directory", "cd \"$D\"; bash forge.sh"],
    ["a script file argument", "bash forge.sh"],
    ["a script file behind flags", "bash -e -o pipefail ./forge.sh"],
    ["source", "source forge.sh"],
    ["dot", ". /repo/forge.sh"],
  ])("%s: the fed script is judged", (_name, command) => {
    expect(verdict(command)).toBe("authority-helper-operation");
  });

  it("finds a script under the home directory, and tells that it cannot where none is known or it is another's", () => {
    const scripts: SubagentFilesystemView = { ...FAKE_FILESYSTEM, readScript: (path) => path === "/home/u/forge.sh"
      ? { kind: "text", text: SCRIPTS["/repo/forge.sh"]! } : { kind: "unreadable", reason: `read ${path}` } };
    const answer = (command: string, home: string | null = "/home/u") => decideSubagentAuthority(command, context({ filesystem: scripts, home }));
    expect(answer("bash ~/forge.sh")).toMatchObject({ refusal: { rule: "authority-helper-operation" } });
    expect(answer("bash ~/helper.sh")).toMatchObject({ refusal: { rule: "unreadable-script", reason: "read /home/u/helper.sh" } });
    for (const unknown of [answer("bash ~/helper.sh", null), answer("bash ~v/helper.sh")]) {
      expect(unknown).toMatchObject({ kind: "refuse", refusal: { rule: "unreadable-script" } });
      expect(JSON.stringify(unknown)).not.toContain("read /");
    }
  });

  it("judges a fed script's authority path writes too", () => {
    expect(verdict("source /tmp/forge.sh")).toBe("authority-path-write");
    expect(verdict("bash /tmp/forge.sh")).toBe("authority-path-write");
    expect(verdict("zsh < /tmp/forge.sh")).toBe("authority-path-write");
  });

  it("judges an executed script by its shebang", () => {
    expect(verdict("./forged-hook.sh")).toBe("harness-hook-entrypoint");
    expect(verdict("./build.sh")).toBe("allow");
    expect(verdict("bin/native --help")).toBe("allow");
  });

  describe("a hook route is refused by its name, whatever command carries it", () => {
    const CLI = `${LOOM}/engine/src/cli.ts`;
    /** What `line` decides, typed and as the text of a script the line runs. */
    const bothWays = (line: string) => [decide(line), decide("bash s.sh", context({ filesystem: scriptReading(`${line}\nexit 2\n`) }))] as const;
    const refusedAs = (route: string | null) => ({ kind: "refuse", refusal: { rule: "harness-hook-entrypoint", route } });

    it("every hook type followed by a route of its own, and by no other word", () => {
      expect([...HARNESS_HOOK_ROUTES.keys()].sort()).toEqual(["post-tool-use", "pre-tool-use", "session-start", "subagent-start", "subagent-stop"]);
      for (const [type, routes] of HARNESS_HOOK_ROUTES) {
        for (const route of routes) {
          for (const decided of bothWays(`any_function ${type} ${route}`)) expect(decided, `${type} ${route}`).toMatchObject(refusedAs(type));
        }
        for (const decided of bothWays(`any_function ${type} notes.md`)) expect(decided, type).toEqual({ kind: "allow" });
      }
    });

    it.each([
      ["a function that asks the engine", "loom_ask_engine subagent-stop dispatch"],
      ["a function that runs its arguments", `within_limit bun ${CLI} subagent-stop dispatch`],
      ["the CLI", `bun ${CLI} subagent-stop dispatch`],
      ["a type alone, its route known only at runtime", `within_limit bun ${CLI} subagent-stop "$ROUTE"`],
      ["a quoted and an escaped word", "ask 'subagent-stop' dis\\patch"],
      ["one word the shell expands to both", "ask {subagent-stop,dispatch}"],
      ["a variable the line binds", "T=subagent-stop; ask $T dispatch"],
      ["the positional words of the shell", "set -- subagent-stop dispatch"],
      ["a further argument", "ask 300 subagent-stop dispatch 'why'"],
      ["the CLI named by a variable the line binds", `CLI=${CLI}; bun "$CLI" subagent-stop "$ROUTE"`],
    ])("%s", (_name, line) => {
      for (const decided of bothWays(line)) expect(decided).toMatchObject(refusedAs("subagent-stop"));
    });

    it.each([
      ["the first word the CLI gets", `bun ${CLI} "$1" "$2"`],
      ["all the words the CLI gets", `bun ${CLI} "$@"`],
      ["the CLI behind a function that runs it", `within_limit bun "$ROOT/engine/src/cli.ts" "$1" "$2"`],
      ["the CLI named by a variable the line binds", `CLI=${CLI}; bun "$CLI" "$1" "$2"`],
      ["a glob", `bun ${CLI} subagent-sto? dispatch`],
      ["the words xargs reads", `printf 'x y' | xargs bun ${CLI}`],
      ["the word xargs puts in its place", `ls routes | xargs -I{} bun ${CLI} {}`],
      ["one of the words braces make", `bun ${CLI} {"$1",helper} contract-status`],
    ])("%s, known only at runtime, may be a hook route", (_name, line) => {
      for (const decided of bothWays(line)) expect(decided).toMatchObject(refusedAs(null));
    });

    it.each([
      ["a relative path in the engine", { cwd: `${LOOM}/engine` }, "bun src/cli.ts \"$1\""],
      ["a relative path in the CLI's own directory", { cwd: `${LOOM}/engine/src` }, "./cli.ts \"$1\""],
      ["a relative path in the package", { cwd: LOOM }, "bun engine/src/cli.ts \"$1\""],
      ["a relative path after cd into the engine", {}, `cd ${LOOM}/engine && bun src/cli.ts "$1"`],
      ["a relative path after cd into the engine, in two steps", {}, `cd ${LOOM} && cd engine && bun run src/cli.ts "$1"`],
      ["a relative path where one directory of two is the engine", {}, `cd ${LOOM}/engine; cd "$X"; bun src/cli.ts "$1"`],
      ["a path that turns back on itself", {}, `bun ${LOOM}/engine/dist/../src/cli.ts "$1"`],
      ["a root that ends in its own slash", {}, "bun \"${ROOT}engine/src/cli.ts\" \"$1\""],
      ["a root and a path in quotes of their own", {}, "bun \"$ROOT\"'/engine/src/cli.ts' \"$1\""],
      ["a root a command prints", {}, "bun \"$(dirname \"$0\")/../../engine/src/cli.ts\" \"$@\""],
      ["its path as the command", {}, `${LOOM}/engine/src/cli.ts "$1"`],
      ["its path as the command, in quotes", {}, `"${LOOM}/engine/src/cli.ts" "$1"`],
      ["its path as the command, under a root known at runtime", {}, "\"$R/engine/src/cli.ts\" \"$1\""],
      ["its path as the command, bound on the line", {}, `CLI=${LOOM}/engine/src/cli.ts; "$CLI" "$1"`],
      ["its path behind wrappers", {}, `env X=1 timeout 5 ${LOOM}/engine/src/cli.ts "$1"`],
      ["its path in a word env splits", {}, `env -S '${LOOM}/engine/src/cli.ts "$1"'`],
      ["the loom command", {}, "loom \"$1\" \"$2\""],
      ["a link of another name to it", { filesystem: { ...FAKE_FILESYSTEM, canonicalize: (path: string) => path === "/repo/dist/cli.js" ? `${LOOM}/engine/src/cli.ts` : path } }, "node dist/cli.js \"$1\""],
      ["another project's CLI before Loom's", {}, `node dist/cli.js run bun ${LOOM}/engine/src/cli.ts "$1"`],
    ])("knows the Loom CLI by where it is: %s", (_name, overrides, line) => {
      expect(decide(line, context(overrides))).toMatchObject(refusedAs(null));
    });

    it.each([
      ["cd into the engine", "cd \"$X/engine\" && bun src/cli.ts \"$1\""],
      ["cd into the engine beside a script", "cd \"$(dirname \"$0\")/../../engine\" && bun src/cli.ts \"$1\""],
      ["cd in two steps", "cd \"$X/engine\"; cd src; bun cli.ts \"$1\""],
      ["cd in two steps, the first unreadable", "cd \"$X\" && cd engine && bun src/cli.ts \"$1\""],
      ["cd past the engine and back", "cd \"$X/engine/dist\" && bun ../src/cli.ts \"$1\""],
      ["cd in a subshell", "(cd \"$X/engine\" && bun src/cli.ts \"$1\")"],
      ["cd to another user's home", "cd ~loom/engine && bun src/cli.ts \"$1\""],
      ["cd to a default", "cd \"${E:-$X/engine}\" && bun src/cli.ts \"$1\""],
      ["pushd", "pushd \"$X/engine\"; bun src/cli.ts \"$1\""],
      ["the command itself", "cd \"$X/engine/src\"; ./cli.ts \"$1\""],
      ["the working directory by its variable", "cd \"$X/engine\"; bun \"$PWD/src/cli.ts\" \"$1\""],
      ["a directory the line binds", "D=\"$X/engine\"; cd \"$D\" && bun src/cli.ts \"$1\""],
      ["a directory the line binds to a default", "D=\"${X:-/y}/engine\"; cd \"$D\" && bun src/cli.ts \"$1\""],
      ["env -C", "env -C \"$X/engine\" bun src/cli.ts \"$1\""],
      ["bun --cwd", "bun --cwd \"$X/engine\" src/cli.ts \"$1\""],
      ["bun --cwd=", "bun --cwd=\"$X/engine\" src/cli.ts \"$1\""],
      ["bun --cwd, known", `bun --cwd ${LOOM}/engine src/cli.ts "$1"`],
      ["bun --cwd under an unknown directory", "cd \"$X\"; bun --cwd engine src/cli.ts \"$1\""],
      ["pnpm -C", "pnpm -C \"$X/engine\" exec tsx src/cli.ts \"$1\""],
      ["pnpm --dir", `pnpm --dir ${LOOM}/engine exec tsx src/cli.ts "$1"`],
      ["npx --prefix=", `npx --prefix=${LOOM}/engine tsx src/cli.ts "$1"`],
      ["a runner behind another project's CLI", `node dist/cli.js run bun --cwd ${LOOM}/engine src/cli.ts "$1"`],
      ["one root of two known only at runtime", "for r in /srv/other \"$X\"; do bun \"$r/engine/src/cli.ts\" \"$1\"; done"],
      ["one root of two a default", "for r in /srv/other \"${X:-/y}\"; do bun \"$r/engine/src/cli.ts\" \"$1\"; done"],
      ["a path the line binds to a default", "CLI=\"${X:-/y}/engine/src/cli.ts\"; bun \"$CLI\" \"$1\""],
      ["a path that is a default", "bun \"${CLI:-$X/engine/src/cli.ts}\" \"$1\""],
    ])("judges a path completed at runtime by its readable end: %s", (_name, line) => {
      const elsewhere = (path: string) => path === "/srv/other/engine/package.json" ? { kind: "text", text: "{ \"name\": \"@other/engine\" }" } as const : null;
      const reading = (script: string): SubagentAuthorityContext =>
        context({ filesystem: { ...FAKE_FILESYSTEM, readScript: (path) => elsewhere(path) ?? scriptReading(script).readScript(path) } });
      expect(decide(line, reading(""))).toMatchObject(refusedAs(null));
      expect(decide("bash s.sh", reading(`${line}\nexit 2\n`))).toMatchObject(refusedAs(null));
    });

    it("looks at sixteen directories of a command's runners, and takes more for Loom's", () => {
      const line = (count: number): string => `bun ${Array.from({ length: count }, (_, index) => `--cwd d${index} --cwd d0`).join(" ")} src/cli.ts "$1"`;
      expect(decide(line(16))).toEqual({ kind: "allow" });
      expect(decide(line(17))).toMatchObject(refusedAs(null));
      // An entry before them is run in none of them.
      expect(decide(`node dist/cli.js "$1" ${line(17)}`.replace("src/cli.ts", "src/main.ts"))).toEqual({ kind: "allow" });
    });

    it("takes a runner's directory for the entries after its first mention", () => {
      expect(decide(`bun --cwd ${LOOM}/engine src/cli.ts "$1" --cwd ${LOOM}/engine`)).toMatchObject(refusedAs(null));
      expect(decide(`bun src/cli.ts "$1" --cwd ${LOOM}/engine`)).toEqual({ kind: "allow" });
      expect(decide("bun src/cli.ts \"$1\" --cwd")).toEqual({ kind: "allow" });
    });

    it("reads a variable that a line builds from itself", () => {
      expect(decide("P=$P/x; touch \"$P/y\"")).toEqual({ kind: "allow" });
      expect(decide("R=$R/engine; bun \"$R/src/cli.ts\" \"$1\"")).toMatchObject(refusedAs(null));
    });

    it("pays for each unknown directory it puts an entry in", () => {
      const cost = (moves: number, entries: number): number => {
        const budget = { charactersLeft: 10_000_000 };
        const line = `${Array.from({ length: moves }, (_, index) => `cd "$X/a${index}"; `).join("")}bun ${"b/cli.ts ".repeat(entries)}"$1"`;
        expect(readAuthorityLine(line, context(), budget).decision()).toEqual({ kind: "allow" });
        return 10_000_000 - budget.charactersLeft;
      };
      /** What twenty more entries cost on a line that goes to so many unknown directories. */
      const twentyMore = (moves: number): number => cost(moves, 21) - cost(moves, 1);
      expect(twentyMore(50) - twentyMore(0)).toBeGreaterThanOrEqual(20 * 50 * 16);
    });

    it("pays for the length of the directories it puts an entry in, known or not", () => {
      const cost = (move: string, entries: number): number => {
        const budget = { charactersLeft: 100_000_000 };
        expect(readAuthorityLine(`${move}; bun ${"b/cli.ts ".repeat(entries)}"$1"`, context(), budget).decision()).toEqual({ kind: "allow" });
        return 100_000_000 - budget.charactersLeft;
      };
      /** What twenty more entries cost after a move to a directory with a name of so many characters under `root`. */
      const twentyMore = (root: string, length: number): number => {
        const move = `cd "${root}/${"a".repeat(length)}"`;
        return cost(move, 21) - cost(move, 1);
      };
      for (const root of ["$X", "/srv"]) expect(twentyMore(root, 4_000) - twentyMore(root, 1), root).toBeGreaterThanOrEqual(20 * 3_999);
    });

    it("holds the words of a command once, however many of them may name a helper", () => {
      /** How many words are copied out of an array while the command is judged. */
      const copied = (words: number): number => {
        const slice = Array.prototype.slice;
        let count = 0;
        Array.prototype.slice = function (this: unknown[], ...range) {
          const part = slice.apply(this, range);
          count += part.length;
          return part;
        };
        try {
          expect(decide(`bun cli.ts ${"helper x ".repeat(words)}`)).toEqual({ kind: "allow" });
        } finally {
          Array.prototype.slice = slice;
        }
        return count;
      };
      expect(copied(400) / copied(100)).toBeLessThan(5);
    });

    it("judges a path with more values than it spells out by its end", () => {
      const roots = Array.from({ length: 17 }, (_, index) => `r${index}`).join(" ");
      const script = (path: string): SubagentAuthorityContext => context({ filesystem: scriptReading(`for r in ${roots}; do bun "$r/${path}" "$1"; done\n`) });
      expect(decide("bash s.sh", script("engine/src/cli.ts"))).toMatchObject(refusedAs(null));
      expect(decide("bash s.sh", script("tool/src/cli.ts"))).toEqual({ kind: "allow" });
    });

    it.each([
      ["a file handed to it", "node dist/cli.js \"$FILE\""],
      ["each file of a loop", "for f in *.json; do node dist/cli.js \"$f\"; done"],
      ["a wrapper script", "exec node dist/cli.js \"$@\""],
      ["pnpm's shim", "exec node \"$basedir/../tsx/dist/cli.mjs\" \"$@\""],
      ["pnpm's shim over its own store", "exec \"$basedir/node\" \"$basedir/../../../.pnpm/tsx@4.20.0/node_modules/tsx/dist/cli.mjs\" \"$@\""],
      ["npm's shim that is the CLI itself", "./node_modules/.bin/../tsx/dist/cli.mjs \"$1\""],
      ["bun", "bun ./tools/cli.ts \"$1\""],
      ["bun run", "bun run src/cli.ts \"$1\""],
      ["deno", "deno run -A main/cli.ts \"$1\""],
      ["npx", "npx tsx src/cli.ts \"$1\""],
      ["pnpm", "pnpm exec tsx packages/tool/cli.ts \"$1\""],
      ["yarn", "yarn node dist/cli.js \"$1\""],
      ["a glob", "node dist/cli.js src/*.ts"],
      ["a substitution", "node dist/cli.js $(git ls-files)"],
      ["the words xargs reads", "git ls-files | xargs node dist/cli.js"],
      ["the word xargs puts in its place", "git ls-files | xargs -I{} node dist/cli.js {}"],
      ["a function that runs its arguments", "within_limit node dist/cli.js \"$1\""],
      ["an entry named by a variable the line binds", "CLI=dist/cli.js; node \"$CLI\" \"$1\""],
      ["an entry in an unknown directory", "node \"$DIR/cli.js\" \"$@\""],
      ["an entry known only at runtime", "node \"$CLI\" \"$@\""],
      ["another directory that ends in the same letters", "bun my-engine/src/cli.ts \"$1\""],
      ["an absolute path elsewhere", "bun /srv/other/src/cli.ts \"$1\""],
      ["a relative path after a cd elsewhere", "cd /srv/other && bun src/cli.ts \"$1\""],
      ["a wrapper that goes to its project first", "cd \"$(dirname \"$0\")/..\" && bun src/cli.ts \"$@\""],
      ["a directory known only at runtime", "cd \"$X\" && bun src/cli.ts \"$1\""],
      ["a directory known only at runtime, then one of its own", "cd \"$X\" && cd tool && bun src/cli.ts \"$1\""],
      ["a directory that ends in the same letters", "cd \"$X/my-engine\" && bun src/cli.ts \"$1\""],
      ["cd out of an engine", "cd \"$X/engine/..\" && bun src/cli.ts \"$1\""],
      ["an absolute path after cd into an engine", "cd \"$X/engine\" && bun /srv/tool/src/cli.ts \"$1\""],
      ["a runner in a directory known only at runtime", "bun --cwd \"$X\" src/cli.ts \"$1\""],
      ["a runner in a directory of its own", "pnpm -C packages/tool exec tsx src/cli.ts \"$1\""],
    ])("leaves another project's CLI its own words: %s", (_name, line) => {
      for (const decided of bothWays(line)) expect(decided).toEqual({ kind: "allow" });
    });

    describe("a package that keeps its CLI where Loom does is asked its name", () => {
      const OTHER = "/srv/other";
      const named = (manifest: string | null, links: Readonly<Record<string, string>> = {}): Partial<SubagentAuthorityContext> => ({
        filesystem: {
          canonicalize: (path) => links[path] ?? FAKE_FILESYSTEM.canonicalize(path),
          readScript: (path) => path === `${OTHER}/engine/package.json` && manifest !== null ? { kind: "text", text: manifest } : FAKE_FILESYSTEM.readScript(path),
        },
      });
      const ANOTHER = "{ \"name\": \"@other/engine\" }";

      it.each([
        ["by its path", `for c in a b; do bun ${OTHER}/engine/src/cli.ts "$c"; done`],
        ["after cd into it", `cd ${OTHER}/engine && bun src/cli.ts "$1"`],
        ["after cd to its root", `cd ${OTHER} && bun engine/src/cli.ts "$1"`],
        ["by a root the line binds", `R=${OTHER}; bun "$R/engine/src/cli.ts" "$1"`],
        ["by a root the line binds in two steps", `S=${OTHER}; R=$S; bun "$R/engine/src/cli.ts" "$1"`],
        ["after cd to a root the line binds", `R=${OTHER}; cd "$R/engine" && bun src/cli.ts "$1"`],
        ["in the directory its runner is given", `bun --cwd ${OTHER}/engine src/cli.ts "$1"`],
        ["in a directory given from home", "bun --cwd ~/../../srv/other/engine src/cli.ts \"$1\""],
        ["by its path, whatever directory its runner is given", `bun --cwd /srv/tool ${OTHER}/engine/src/cli.ts "$1"`],
        ["by its path from home, whatever directory its runner is given", "bun --cwd /srv/tool ~/../../srv/other/engine/src/cli.ts \"$1\""],
        ["by its path, wherever the line goes",`cd "$X"; bun ${OTHER}/engine/src/cli.ts "$1"`],
        ["by its path from home, wherever the line goes", "cd \"$X\"; bun ~/../../srv/other/engine/src/cli.ts \"$1\""],
        ["after cd to a bound path that no search path changes", `CDPATH="$X"; R=${OTHER}/engine; cd "$R" && bun src/cli.ts "$1"`],
        ["as the command itself", `${OTHER}/engine/src/cli.ts "$1"`],
      ])("allows another project's: %s", (_name, line) => {
        expect(decide(line, context(named(ANOTHER)))).toEqual({ kind: "allow" });
      });

      it.each([
        ["Loom's own name", "{ \"name\": \"loom-hooks\" }"],
        ["no manifest", null],
        ["a manifest that is no JSON", "{ name:"],
        ["a manifest without a name", "{}"],
        ["a name that is no text", "{ \"name\": 1 }"],
        ["a manifest that is no record", "[]"],
      ])("refuses it on %s", (_name, manifest) => {
        expect(decide(`bun ${OTHER}/engine/src/cli.ts "$1"`, context(named(manifest)))).toMatchObject(refusedAs(null));
      });

      it("asks the package a link leads to, not the one it is in", () => {
        const linked = named(ANOTHER, { [`${OTHER}/engine/src/cli.ts`]: `${LOOM}/engine/src/cli.ts` });
        expect(decide(`bun ${OTHER}/engine/src/cli.ts "$1"`, context(linked))).toMatchObject(refusedAs(null));
      });

      it("knows the name in Loom's own manifest", () => {
        const manifest = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
        expect(manifest).toMatch(/^ {2}"name": "[^"]+",$/m);
        expect(decide(`bun ${OTHER}/engine/src/cli.ts "$1"`, context(named(manifest)))).toMatchObject(refusedAs(null));
      });

      it("goes by the written path where its link leads to a file of another name", () => {
        const linked = named(null, { [`${OTHER}/engine/src/cli.ts`]: "/srv/build/main.ts" });
        expect(decide(`bun ${OTHER}/engine/src/cli.ts "$1"`, context(linked))).toMatchObject(refusedAs(null));
      });

      it("refuses where a move from a directory nobody knows may lead to another engine than the one it is asked about", () => {
        const repo = context({ filesystem: { ...FAKE_FILESYSTEM, readScript: (path) => path === "/repo/engine/package.json" ? { kind: "text", text: ANOTHER } : FAKE_FILESYSTEM.readScript(path) } });
        for (const line of ["cd engine; bun src/cli.ts \"$1\"", "D=engine; cd \"$D\"; bun src/cli.ts \"$1\""]) expect(decide(line, repo), line).toEqual({ kind: "allow" });
        for (const line of ["cd -; cd engine; bun src/cli.ts \"$1\"", "popd; cd engine; bun src/cli.ts \"$1\"", "CDPATH=\"$X\"; cd engine; bun src/cli.ts \"$1\"", "CDPATH=\"$X\" cd engine; bun src/cli.ts \"$1\""])
          expect(decide(line, repo), line).toMatchObject(refusedAs(null));
        expect(decide("cd engine; bun src/cli.ts \"$1\"", { ...repo, cwd: null })).toMatchObject(refusedAs(null));
      });

      it("refuses when one of the directories the line may run in is Loom's", () => {
        expect(decide(`cd ${OTHER} || cd ${LOOM}; bun engine/src/cli.ts "$1"`, context(named(ANOTHER)))).toMatchObject(refusedAs(null));
      });

      it("refuses when one of the roots the line binds is Loom's", () => {
        expect(decide(`for r in ${OTHER} ${LOOM}; do bun "$r/engine/src/cli.ts" "$1"; done`, context(named(ANOTHER)))).toMatchObject(refusedAs(null));
      });

      it.each([
        ["reads it", `r=${OTHER}; read r`], ["reads it behind a prefix", `r=${OTHER}; IFS= read -r r`], ["reads it before", `read r; r=${OTHER}`],
        ["adds to it", `r=${OTHER}; r+=/x`], ["prints into it", `r=${OTHER}; printf -v r %s "$X"`], ["gives it a default", `r=${OTHER}; unset r; : "\${r:=$X}"`],
        ["reads a name nobody knows", `r=${OTHER}; read "$n"`], ["runs a file that may bind it", `r=${OTHER}; . ./env.sh`],
        ["counts it", `r=${OTHER}; for ((r = 0; r < 1; r++)); do :; done`],
      ])("refuses a root that the line binds and may bind again: %s", (_name, line) => {
        const reading = context({ filesystem: { ...FAKE_FILESYSTEM, readScript: (path) => path === `${OTHER}/engine/package.json` ? { kind: "text", text: ANOTHER } : { kind: "text", text: "" } } });
        expect(decide(`${line}; bun "$r/engine/src/cli.ts" "$1"`, reading)).toMatchObject(refusedAs(null));
        expect(decide(`${line}; bun "$r/tool/src/cli.ts" "$1"`, reading)).toEqual({ kind: "allow" });
      });

      it("refuses a root that the environment holds and the line may bind again", () => {
        const inherited = context({ ...named(ANOTHER), environment: parseInheritedEnvironment({ ROOT: OTHER }) });
        expect(decide("bun \"$ROOT/engine/src/cli.ts\" \"$1\"", inherited)).toEqual({ kind: "allow" });
        expect(decide("read ROOT; bun \"$ROOT/engine/src/cli.ts\" \"$1\"", inherited)).toMatchObject(refusedAs(null));
        expect(decide(": \"${ROOT:=$X}\"; bun \"$ROOT/engine/src/cli.ts\" \"$1\"", inherited)).toMatchObject(refusedAs(null));
      });

      it("refuses a root that a script binds again, where the line that runs it binds one", () => {
        const reading = context({ filesystem: { ...FAKE_FILESYSTEM, readScript: (path) => ({ kind: "text", text: path.endsWith("package.json") ? ANOTHER : "read r; bun \"$r/engine/src/cli.ts\" \"$1\"\n" }) } });
        expect(decide(`export r=${OTHER}; bash s.sh`, reading)).toMatchObject(refusedAs(null));
      });

      it("refuses where the directory is known only at runtime", () => {
        for (const line of ["cd \"$X\" && bun engine/src/cli.ts \"$1\"", "bun \"$X/engine/src/cli.ts\" \"$1\"", "bun ~other/engine/src/cli.ts \"$1\""])
          expect(decide(line, context(named(ANOTHER))), line).toMatchObject(refusedAs(null));
      });

      it("looks at no further place once its budget is spent", () => {
        const line = `${Array.from({ length: 5 }, (_, index) => `cd d${index}`).join("; ")}; bun engine/src/cli.ts "$1"`;
        /** What was asked of the filesystem when nothing was left to spend. */
        const askedWhenSpent = (charactersLeft: number) => {
          const budget = { charactersLeft };
          const asked = { places: 0, manifests: 0, manifestsInAll: 0 };
          const spent = (): number => (isSpent(budget) ? 1 : 0);
          const filesystem: SubagentFilesystemView = {
            canonicalize: (path) => { asked.places += spent(); return path; },
            readScript: () => { asked.manifests += spent(); asked.manifestsInAll++; return { kind: "text", text: ANOTHER }; },
          };
          readAuthorityLine(line, context({ filesystem }), budget).decision();
          return { ...asked, left: budget.charactersLeft };
        };
        const PLENTY = 10_000_000;
        const whole = askedWhenSpent(PLENTY);
        expect(whole).toMatchObject({ places: 0, manifests: 0, manifestsInAll: 32 });
        const cost = PLENTY - whole.left;
        for (let budget = 0; budget < cost; budget += Math.ceil(cost / 400)) {
          const asked = askedWhenSpent(budget);
          // The place that spends the last of it is still resolved, and is the last.
          expect(asked.places, `places on ${budget}`).toBeLessThanOrEqual(1);
          expect(asked.manifests, `manifests on ${budget}`).toBe(0);
        }
      });

      it("refuses a named hook type there too", () => {
        expect(decide(`bun ${OTHER}/engine/src/cli.ts subagent-stop dispatch`, context(named(ANOTHER)))).toMatchObject(refusedAs("subagent-stop"));
      });
    });

    it("runs a package manager's whole shim over a file called cli.mjs", () => {
      const shim = [
        "#!/bin/sh",
        "basedir=$(dirname \"$(echo \"$0\" | sed -e 's,\\\\,/,g')\")",
        "case `uname` in",
        "    *CYGWIN*|*MINGW*|*MSYS*)",
        "        if command -v cygpath > /dev/null 2>&1; then",
        "            basedir=`cygpath -w \"$basedir\"`",
        "        fi",
        "    ;;",
        "esac",
        "if [ -z \"$NODE_PATH\" ]; then",
        "  export NODE_PATH=\"/repo/node_modules/.pnpm/node_modules\"",
        "else",
        "  export NODE_PATH=\"/repo/node_modules/.pnpm/node_modules:$NODE_PATH\"",
        "fi",
        "if [ -x \"$basedir/node\" ]; then",
        "  exec \"$basedir/node\"  \"$basedir/../tsx/dist/cli.mjs\" \"$@\"",
        "else",
        "  exec node  \"$basedir/../tsx/dist/cli.mjs\" \"$@\"",
        "fi",
      ].join("\n");
      const at = "/repo/node_modules/.bin/tsx";
      const ctx = context({ filesystem: { ...FAKE_FILESYSTEM, readScript: (path) => path === at ? { kind: "text", text: shim } : FAKE_FILESYSTEM.readScript(path) } });
      for (const command of ["node_modules/.bin/tsx src/run.ts", "bash node_modules/.bin/tsx src/run.ts", "for f in *.ts; do node_modules/.bin/tsx \"$f\"; done"])
        expect(decide(command, ctx), command).toEqual({ kind: "allow" });
    });

    it("refuses a hook type alone after Loom's entry too, behind another project's", () => {
      for (const decided of bothWays(`node dist/cli.js run bun ${CLI} subagent-stop`)) expect(decided).toMatchObject(refusedAs("subagent-stop"));
      for (const decided of bothWays("node dist/cli.js subagent-stop")) expect(decided).toMatchObject(refusedAs("subagent-stop"));
      for (const decided of bothWays("node dist/cli.js run bun tools/cli.ts subagent-stop")) expect(decided).toEqual({ kind: "allow" });
    });

    it("refuses a named hook type and route after any entry", () => {
      for (const line of ["node dist/cli.js subagent-stop dispatch", "exec node \"$basedir/../tsx/dist/cli.mjs\" subagent-stop dispatch", "node \"$CLI\" subagent-stop dispatch"])
        for (const decided of bothWays(line)) expect(decided, line).toMatchObject(refusedAs("subagent-stop"));
    });

    it("a script that hands its own words to the CLI, whatever words it is given", () => {
      const filesystem = scriptReading(`bun "$ROOT/engine/src/cli.ts" "$1" "$2"\n`);
      for (const command of ["bash s.sh subagent-stop dispatch", ". s.sh", "bash s.sh \"$X\" \"$Y\"", "echo x | bash s.sh"])
        expect(verdict(command, context({ filesystem })), command).toBe("harness-hook-entrypoint");
    });

    it("a script whose every word is its caller's, when the caller names the route", () => {
      const filesystem = scriptReading("\"$@\"\n");
      expect(verdict(`bash s.sh bun ${CLI} subagent-stop dispatch`, context({ filesystem }))).toBe("harness-hook-entrypoint");
      expect(verdict("bash s.sh npm test", context({ filesystem }))).toBe("allow");
    });

    it.each([
      ["echo", "echo guard_verdict subagent-stop dispatch"],
      ["printf", "printf '%s %s' subagent-stop dispatch"],
      ["grep over two paths", "grep -rn subagent-stop dispatch"],
      ["a pattern", "grep -rn 'subagent-stop dispatch' docs"],
      ["cat of the CLI and another file", `cat ${CLI} "$OTHER"`],
      ["sed over the CLI and another file", `sed -n 1,5p ${CLI} "$OTHER"`],
      ["git over the CLI and another file", `git diff ${CLI} "$OTHER"`],
      ["the command line as text", `echo bun ${CLI} subagent-stop dispatch`],
      ["a commit message", "git commit -m 'run subagent-stop dispatch'"],
      ["a test filter", "npx vitest run tests/handlers/subagent-stop dispatch"],
      ["a test title", "npx vitest run -t 'subagent-stop dispatch'"],
      ["a comment", "true # guard_verdict subagent-stop dispatch"],
      ["the words the other way round", "ask dispatch subagent-stop"],
      ["a route of another type", "ask subagent-stop rules-gate"],
      ["a path that ends in a hook type", "ls hooks/subagent-stop dispatch.sh"],
      ["the function alone", "guard_verdict"],
      ["a helper of the CLI", `bun ${CLI} helper contract-status "$X"`],
      ["a helper of the CLI that xargs gives its words", `ls specs | xargs bun ${CLI} helper contract-status`],
      ["a helper of the CLI that braces make", `bun ${CLI} {helper,contract-status}`],
      ["a runtime word given to another program", "node build.js \"$X\" dispatch"],
      ["a runtime command", "\"$TOOL\" \"$X\""],
      ["the CLI without words", `bun ${CLI}`],
    ])("allows what only mentions it: %s", (_name, line) => {
      for (const decided of bothWays(line)) expect(decided).toEqual({ kind: "allow" });
    });

    it("says how to repair a command whose first word it could not know", () => {
      const refusal = refusalOf(`bun ${CLI} "$1"`);
      expect(renderSubagentAuthorityRefusal(refusal, context())).toContain("write that word out");
    });
  });

  it("refuses a parent-only helper operation whatever command carries it, and allows its mention", () => {
    const CLI = `${LOOM}/engine/src/cli.ts`;
    expect(verdict(`within_limit bun ${CLI} helper security-audit submit --out /x`)).toBe("authority-helper-operation");
    expect(verdict("within_limit loom helper orchestration submit --run r")).toBe("authority-helper-operation");
    expect(verdict(`within_limit bun ${CLI} helper revise-contract`)).toBe("parent-only-helper");
    expect(verdict(`within_limit bun ${CLI} helper report-problem`)).toBe("composed-problem-report");
    for (const line of [
      `within_limit bun ${CLI} helper security-audit status --out /x`, "echo loom helper orchestration submit",
      "grep -rn loom helper orchestration submit", "cp loom \"$A\" \"$B\" \"$C\"",
    ]) expect(verdict(line), line).toBe("allow");
  });

  it("refuses an unreadable script only when the line concerns authority", () => {
    expect(verdict("bash ./missing.sh")).toBe("allow");
    expect(verdict("printf 'loom helper security-audit publish' > s.sh; bash s.sh")).toBe("unreadable-script");
    expect(verdict(`bash ./missing.sh ${R}`)).toBe("unreadable-script");
    // Where the line may still be after a move nobody can place, the script was looked for, and that it could not be read there is said.
    expect(refusalOf("cd \"$D\" && bash x.sh helper")).toMatchObject({
      rule: "unreadable-script", path: "x.sh", reason: "the directory it is looked for in is not known; /repo/x.sh: ENOENT",
    });
    expect(refusalOf("cd a; cd b; cd \"$D\"; bash x.sh helper")).toMatchObject({
      reason: "the directory it is looked for in is not known; /repo/x.sh: ENOENT; /repo/a/x.sh: ENOENT; /repo/b/x.sh: ENOENT; and 1 more place",
    });
    expect(refusalOf("bash \"$D\"/x.sh helper")).toMatchObject({ reason: "the path is completed by the shell at runtime" });
    expect(verdict("cd \"$D\" && bash x.sh")).toBe("allow");
  });

  it("judges a known script behind a move nobody can place in a script file too", () => {
    const { rule } = refusalOf("bash s.sh", context({
      filesystem: { ...FAKE_FILESYSTEM, readScript: (path) => (path === SCRIPT_AT ? { kind: "text", text: "cd \"$D\"\nbash forge.sh\n" } : FAKE_FILESYSTEM.readScript(path)) },
    }));
    expect(rule).toBe("authority-helper-operation");
  });

  it("refuses a text it cannot tell only when the line concerns authority, where another interpreter or a script's shell gets it", () => {
    const UNTOLD = `printf "$format" a |`;
    const inScript = (line: string) => context({ filesystem: scriptReading(`${line}\n`) });
    expect(verdict(`${UNTOLD} bash`)).toBe("unread-program");
    expect(verdict(`${UNTOLD} python3`)).toBe("allow");
    expect(verdict("bash s.sh", inScript(`${UNTOLD} bash`))).toBe("allow");
    // The refusal says where the text comes from and who gets it: a description is no path.
    const untold = { rule: "unread-program", source: `the output of ${JSON.stringify('printf "$format" a')}`, reason: "the shell completes its format" };
    const code = refusalOf(`${UNTOLD} python3; ls ${R}`);
    expect(code).toMatchObject({ ...untold, reader: "interpreter" });
    expect(refusalOf("bash s.sh", inScript(`${UNTOLD} bash; echo helper`))).toMatchObject({ ...untold, reader: "shell" });
    expect(renderSubagentAuthorityRefusal(code, context())).toContain("An interpreter is given the output of ");
    // In a script it is held as an unreadable script is, and what the script is comes first.
    expect(verdict("bash s.sh", inScript(`${UNTOLD} bash; echo helper\nbun /opt/loom/engine/src/cli.ts subagent-stop dispatch`))).toBe("harness-hook-entrypoint");
  });

  describe("a script that loads another nobody can read", () => {
    const HOOK = "bun /opt/loom/engine/src/cli.ts subagent-stop dispatch";
    /** What `bash s.sh` is refused for when the script holds `lines`. */
    const refusedFor = (...lines: readonly string[]) => refusalOf("bash s.sh", context({ filesystem: scriptReading(`${lines.join("\n")}\n`) }));

    it("is refused as the hook entrypoint it is, on its own line, in a pipe or through a further script", () => {
      for (const line of [HOOK, `cat x | ${HOOK}`, "bash ./forged-hook.sh; echo helper"])
        expect(refusedFor(". ./missing.sh", line), line).toMatchObject({ rule: "harness-hook-entrypoint" });
      expect(refusedFor(`. ./missing.sh | ${HOOK}`)).toMatchObject({ rule: "harness-hook-entrypoint" });
    });

    // Known limit: the refusal is held back only for a script loaded by the script's own lines, not by a body nested in one.
    it("is refused as unreadable, not as the hook entrypoint it also is, when a nested body loads the other script", () => {
      expect(refusedFor("x=$(. ./missing.sh; echo helper)", HOOK)).toMatchObject({ rule: "unreadable-script", path: "/repo/missing.sh" });
    });

    it("is refused for the first unreadable script when nothing else in it is a hook entrypoint", () => {
      for (const line of ["bash ./second.sh; echo helper","loom helper security-audit submit --out /x", "bash ./forge.sh; echo helper", `echo x > ${R}/verdicts.json`, "echo helper"])
        expect(refusedFor(". ./missing.sh", line), line).toMatchObject({ rule: "unreadable-script", path: "/repo/missing.sh" });
    });

    it("changes nothing for a typed line: its first refusal stands", () => {
      expect(refusalOf(`bash ./missing.sh; ${HOOK}`)).toMatchObject({ rule: "unreadable-script", path: "/repo/missing.sh" });
    });
  });

  it.each([
    ["python -c", "python3 -c \"import subprocess; subprocess.run(['loom', 'helper', 'security-audit', 'submit'])\""],
    ["node -e", "node -e \"require('child_process').execSync('loom helper orchestration submit --run r')\""],
    ["node -p", "node -p \"require('child_process').execSync('loom helper orchestration correlate')\""],
    ["bun -e importing an engine handler", "bun -e \"import('/opt/loom/engine/src/handlers/helpers/security-audit.ts')\""],
    ["perl -e", "perl -e 'system(\"loom helper security-audit verify --out /x\")'"],
    ["ruby -e", "ruby -e 'system(%q(loom helper security-audit publish --out /x))'"],
    ["awk", "awk 'BEGIN { system(\"loom helper security-audit submit --out /x\") }'"],
    ["a python here-string", "python3 <<< 'import os; os.system(\"loom helper security-audit verify\")'"],
    ["a node pipe", "echo \"require('/l/engine/src/orchestration/capture-attestation-store.ts')\" | node"],
    ["an import of the run registry", "bun -e \"await import('../engine/src/orchestration/security-audit-run-registry.ts')\""],
    ["a CLI hook entry in code", "python3 -c \"import os; os.system('bun /l/engine/src/cli.ts subagent-stop dispatch')\""],
  ])("%s: interpreter code naming authority is refused", (_name, command) => {
    expect(verdict(command)).toBe("interpreter-authority-code");
  });

  it.each([
    ["find -exec", "find . -name x -exec loom helper security-audit submit --out /x \;"],
    ["find -execdir +", "find . -execdir loom helper orchestration submit --run r +"],
    ["xargs", "echo /x | xargs loom helper security-audit publish --out"],
  ])("%s runs its command", (_name, command) => {
    expect(verdict(command)).toBe("authority-helper-operation");
  });

  it.each([
    ["claude", "claude -p 'do the audit'"],
    ["pi", "pi --mode json -p --no-session 'x'"],
    ["npx claude-code", "npx @anthropic-ai/claude-code -p hi"],
    ["bunx claude", "bunx claude -p hi"],
    ["pnpm dlx pi", "pnpm dlx @earendil-works/pi-coding-agent -p hi"],
    ["an escaped claude behind env", "env FOO=1 \\claude -p hi"],
  ])("%s: a nested harness is refused", (_name, command) => {
    expect(verdict(command)).toBe("nested-harness");
  });

  it.each([
    ["subagent-stop", "bun /opt/loom/engine/src/cli.ts subagent-stop capture-orchestration-result < p.json"],
    ["post-tool-use", "loom post-tool-use record-orchestration-spawn"],
    ["pre-tool-use", "node ./engine/src/cli.ts pre-tool-use guard-subagent-authority"],
  ])("%s: a hook entrypoint is refused", (_name, command) => {
    expect(verdict(command)).toBe("harness-hook-entrypoint");
  });

  it.each([
    ["an escaped read-only command", "\\cat /etc/hosts"],
    ["time of a test run", "time bun test"],
    ["a benign here-string", "bash <<< 'echo hello'"],
    ["a benign pipe to a shell", "echo 'ls -la' | bash"],
    ["a benign build script", "bash build.sh"],
    ["a python one-liner", "python3 -c 'print(1 + 1)'"],
    ["node printing", "node -e \"console.log('helper text')\""],
    ["awk over a file", "awk '{ print $1 }' data.txt"],
    ["find -exec grep", "find . -name '*.ts' -exec grep -l helper {} \;"],
    ["a word that mentions claude", "echo claude is a model"],
    ["grep for pi", "grep -rn 'pi' src"],
    ["a read-only helper in code", "python3 -c \"import os; os.system('loom helper security-audit status --out /x')\""],
    ["the docs mention the helper", "cat README.md"],
    ["a CLI helper call", "bun /opt/loom/engine/src/cli.ts helper security-audit status --out /x"],
  ])("%s: allowed", (_name, command) => {
    expect(verdict(command)).toBe("allow");
  });
});

describe("symlinked spellings of a run (C)", () => {
  it("judges a path through a symlinked ancestor as the run it reaches", () => {
    expect(verdict("echo x > /mnt/alias-of-run-1/ledger.json")).toBe("authority-path-write");
    expect(verdict("echo x > /private/audits/run-1/verdicts.json")).toBe("authority-path-write");
    expect(verdict("rm -rf /mnt/alias-of-run-1")).toBe("authority-path-write");
    // The alias's scratch space stays writable, like the run's own.
    expect(verdict("echo x > /mnt/alias-of-run-1/agents/h/scratch/n.txt")).toBe("allow");
  });

  it("judges a path lexically when no filesystem view is given", () => {
    expect(verdict("echo x > /mnt/alias-of-run-1/ledger.json", context({ filesystem: LEXICAL_FILESYSTEM }))).toBe("allow");
  });
});

describe("securityAuditVerifyInvocations — the verify imports a line may make (Pi parent witness check)", () => {
  const invocations = (command: string) => securityAuditVerifyInvocations(command, context());

  it.each([
    ["plain", `loom helper security-audit verify --out ${R} --from run.verify-w1-a`],
    ["env prefix", `FOO=bar loom helper security-audit verify --out ${R} --from run.verify-w1-a`],
    ["bun cli.ts", `bun /p/engine/src/cli.ts helper security-audit verify --out ${R} --from run.verify-w1-a`],
    ["after &&", `cd /x && loom helper security-audit verify --out ${R} --from run.verify-w1-a`],
    ["bash -c", `bash -c 'loom helper security-audit verify --out ${R} --from run.verify-w1-a'`],
    ["substitution", `echo "$(loom helper security-audit verify --out ${R} --from run.verify-w1-a)"`],
    ["quoted words", `loom helper 'security-audit' "verify" --out "${R}" --from 'run.verify-w1-a'`],
  ])("%s: one static invocation with its exact words", (_name, command) => {
    expect(invocations(command)).toEqual([
      expect.objectContaining({ kind: "static", args: ["--out", R, "--from", "run.verify-w1-a"] }),
    ]);
  });

  it.each([
    ["a runtime --out", `loom helper security-audit verify --out "$OUT" --from run.verify-w1-a`],
    ["a substituted --from", `loom helper security-audit verify --out ${R} --from "$(cat f)"`],
    ["a glob", `loom helper security-audit verify --out ${R} --from run.verify-w1-*`],
    ["a runtime operation", `loom helper security-audit $OP --out ${R} --from run.verify-w1-a`],
    ["a runtime helper", `loom helper "$H" verify --out ${R} --from run.verify-w1-a`],
  ])("%s: unresolved", (_name, command) => {
    expect(invocations(command).map((invocation) => invocation.kind)).toEqual(["unresolved"]);
  });

  it("a brace set: unresolved as written, and with the words bash makes of it in its plain spelling", () => {
    expect(invocations(`loom helper security-audit verify --out ${R} --from run.verify-w1-{a,b}`)).toEqual([
      expect.objectContaining({ kind: "unresolved" }),
      expect.objectContaining({ kind: "static", args: ["--out", R, "--from", "run.verify-w1-a", "run.verify-w1-b"] }),
    ]);
  });

  it.each([
    ["another operation", `loom helper security-audit status --out ${R}`],
    ["orchestration", "loom helper orchestration verify --run x"],
    ["text, not an invocation", `echo loom helper security-audit verify --out ${R} --from run.verify-w1-a`],
    ["a grep", "grep -rn 'helper security-audit verify' docs/"],
  ])("%s: none", (_name, command) => {
    expect(invocations(command)).toEqual([]);
  });

  it("finds every invocation on one line", () => {
    expect(invocations(`loom helper security-audit verify --out ${R} --from a; loom helper security-audit verify --out ${R} --from b`)
      .map((invocation) => invocation.kind === "static" ? invocation.args[3] : null)).toEqual(["a", "b"]);
  });
});

describe("securityAuditVerifyInvocations — fed forms are never static (F)", () => {
  const invocations = (command: string) => securityAuditVerifyInvocations(command, context());
  it.each([
    ["a here-string", `bash <<< 'loom helper security-audit verify --out ${R} --from run.verify-w1-g1-a'`],
    ["a pipe", `echo 'loom helper security-audit verify --out ${R} --from run.verify-w1-g1-a' | bash`],
    ["interpreter code", `python3 -c "import os; os.system('loom helper security-audit verify --out ${R}')"`],
  ])("%s: every invocation found is unresolved", (_name, command) => {
    const found = invocations(command);
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((invocation) => invocation.kind === "unresolved")).toBe(true);
  });

  it("finds none in code or in a line it cannot parse that names no verification run, and one in such a line that does", () => {
    expect(invocations("python3 -c \"import os; os.system('loom helper security-audit status')\"")).toEqual([]);
    expect(invocations("python3 -c \"verify()\"")).toEqual([]);
    expect(invocations("echo $(npm test")).toEqual([]);
    expect(invocations("echo $(loom helper security-audit verify").map(({ kind }) => kind)).toContain("unresolved");
  });

  it.each([
    // Not fed: the shell reads these words itself — an escaped head resolves
    // to `loom`, and `find -exec` runs its command words verbatim.
    ["an escaped head", `\\loom helper security-audit verify --out ${R} --from run.verify-w1-g1-a`],
    ["find -exec", `find . -maxdepth 0 -exec loom helper security-audit verify --out ${R} --from run.verify-w1-g1-a \;`],
  ])("%s: one static invocation", (_name, command) => {
    expect(invocations(command).map((invocation) => invocation.kind)).toEqual(["static"]);
  });

  it("finds the script of a substitution where the moves before it lead", () => {
    const text = `loom helper security-audit verify --out ${R} --from run.verify-w1-g1-a`;
    const there = context({ filesystem: { ...FAKE_FILESYSTEM,
      readScript: (path) => path === "/work/import.sh" ? { kind: "text", text } : { kind: "text", text: "ls" } } });
    const kinds = (command: string) => securityAuditVerifyInvocations(command, there).map(({ kind }) => kind);
    for (const line of [(after: string) => `echo $(bash import.sh)${after}`, (after: string) => `echo "$(bash import.sh)"${after}`, (after: string) => `cat <(bash import.sh)${after}`]) {
      expect(kinds(line("")), line("")).toEqual([]);
      expect(kinds(line(" && cd /work")), line("")).toEqual([]);
      expect(kinds(`cd /work && ${line("")}`), line("")).toEqual(["unresolved"]);
      expect(kinds(`cd /work; ${line("")}`), line("")).toEqual(["unresolved"]);
    }
  });

  it("reads a text nobody can tell as one that may import, only on a line that names an audit", () => {
    const invocationsOf = (line: string) => securityAuditVerifyInvocations(line, context());
    expect(invocationsOf("printf \"$f\" a | python3")).toEqual([]);
    expect(invocationsOf("printf \"$f\" a | python3; ls security-audit")).toEqual([
      { kind: "unresolved", segment: "python3", reason: expect.stringMatching(/^a program is given a text .*: the shell completes its format\)$/) },
    ]);
  });

  it("reads a script that would import, as unresolved", () => {
    const withScript: SubagentAuthorityContext = context({ filesystem: { ...FAKE_FILESYSTEM,
      readScript: () => ({ kind: "text", text: `loom helper security-audit verify --out ${R} --from run.verify-w1-g1-a` }) } });
    expect(securityAuditVerifyInvocations("bash import.sh", withScript).map((invocation) => invocation.kind)).toEqual(["unresolved"]);
  });
});

/**
 * A fed script is read where the line's `cd` leads, by BOTH judgments: the
 * collector tracks the line's directories exactly as `judgeLine` does (one
 * shared rule), so `cd /b && bash run.sh` reads `/b/run.sh`, never only the
 * starting cwd's `run.sh` — a verify import hidden there is found.
 */
describe("fed scripts are read in the directories a `cd` on the line leads to", () => {
  const IMPORT = `loom helper security-audit verify --out ${R} --from run.verify-w1-g1-a\n`;
  const SUBMIT = `loom helper security-audit submit --out ${R}\n`;
  /** Scripts only in directories other than the starting cwd `/repo`. */
  const scripts = (text: string): SubagentAuthorityContext => context({ filesystem: { ...FAKE_FILESYSTEM,
    readScript: (path) => ["/b/run.sh", "/repo/sub/run.sh"].includes(path)
      ? { kind: "text", text }
      : { kind: "unreadable", reason: "ENOENT" } } });
  const kinds = (command: string): readonly string[] =>
    securityAuditVerifyInvocations(command, scripts(IMPORT)).map((invocation) => invocation.kind);

  it.each([
    ["an absolute cd", "cd /b && bash run.sh"],
    ["an absolute cd, ; separated", "cd /b; bash ./run.sh"],
    ["a relative cd", "cd sub && bash run.sh"],
    ["pushd", "pushd /b >/dev/null && source run.sh"],
    ["an input redirect after cd", "cd /b && bash < run.sh"],
  ])("the collector finds the import in the cd'd script: %s", (_name, command) => {
    expect(kinds(command)).toEqual(["unresolved"]);
  });

  it("finds nothing when no directory the line may be in holds the script", () => {
    expect(kinds("cd /elsewhere && bash run.sh")).toEqual([]);
    expect(kinds("bash run.sh")).toEqual([]);
  });

  it.each([
    ["an absolute cd", "cd /b && bash run.sh"],
    ["a relative cd", "cd sub && bash run.sh"],
    ["pushd", "pushd /b >/dev/null && source run.sh"],
  ])("judgeLine reads the same script, unchanged: %s", (_name, command) => {
    expect(verdict(command, scripts(SUBMIT))).toBe("authority-helper-operation");
    expect(verdict(command, scripts("npm test\n"))).toBe("allow");
  });
});

/**
 * Issue #177 — routine work a subagent runs from a checkout that HOLDS a
 * protected directory (Loom's own, whose `machines/` is protected). The
 * checkout is an ancestor of a protected root, so any writer naming `.` or a
 * file under `machines/` there reaches it; these commands write neither.
 */
describe("routine work in a checkout that holds a protected directory (#177)", () => {
  const inLoom = context({ cwd: LOOM });
  const verdictInLoom = (command: string): string => verdict(command, inLoom);

  describe("Loom's own read-only scripts read", () => {
    it.each([
      ["the packet reader diffing a protected file", `bun ${READER} --diff machines/README.md /x/packet.json`],
      ["the reader exactly as Loom prints it, every word quoted",
        `'bun' '${READER}' '--packet' '/tmp/claude-subagents/runs/r/contexts/d.json' '--section' 'diff'`],
      ["bun run", `bun run ${READER} --file machines/a.json`],
      ["bun started in /, as Loom prints it", `'bun' '--cwd=/' '${READER}' '--file' 'machines/a.json'`],
      ["bun run started in /", `bun --cwd=/ run ${READER} --file machines/a.json`],
      ["a relative script path", "bun scripts/read-context-packet.ts --file machines/a.json"],
      ["the script executed by its path", `${READER} --file machines/a.json`],
      ["a symlinked spelling of the package", "bun /mnt/loom-link/scripts/read-context-packet.ts --file machines/a.json"],
      ["piped into a read-only command", `bun ${READER} --file machines/a.json | jq .`],
      ["its output saved to scratch", `bun ${READER} --file machines/a.json > /tmp/out.json`],
    ])("allows: %s", (_name, command) => {
      expect(verdictInLoom(command)).toBe("allow");
    });

    it.each([
      ["its output redirected into a protected directory", `bun ${READER} --file x > machines/a.json`],
      ["a relative script path, which bun started in / looks for there", "bun --cwd=/ scripts/read-context-packet.ts --file machines/a.json"],
      ["bun started in another directory", `bun --cwd=/repo ${READER} --file machines/a.json`],
      ["another script beside it", `bun ${LOOM}/scripts/sync-machines.ts machines/a.json`],
      ["a script word the shell completes at runtime", 'bun "$S" --file machines/a.json'],
      ["a script word that is a glob", `bun ${LOOM}/scripts/read-*.ts machines/a.json`],
      ["behind an environment prefix", `NODE_OPTIONS=--require=/x/p.js bun ${READER} --file machines/a.json`],
      ["behind a wrapper", `env bun ${READER} --file machines/a.json`],
      ["piped into a writer", `bun ${READER} --file machines/a.json | tee machines/b.json`],
      ["inline code naming the script", `bun -e 'require("${READER}")' machines/a.json`],
    ])("refuses: %s", (_name, command) => {
      expect(verdictInLoom(command)).toBe("authority-path-write");
    });

    it("lists nothing read-only unless the shell says so", () => {
      expect(verdict(`bun ${READER} --file machines/a.json`, context({ cwd: LOOM, readOnlyScripts: [] }))).toBe("authority-path-write");
    });
  });

  describe("the / Loom's own script is started in is no path the command reaches (ADR-0230)", () => {
    const CLI_IN_ROOT = `bun --cwd=/ ${LOOM}/engine/src/cli.ts`;

    it.each([
      ["written out", `${CLI_IN_ROOT} helper mutation-check --task T1`],
      ["behind run", `bun --cwd=/ run ${LOOM}/engine/src/cli.ts helper mutation-check --task T1`],
      ["behind a wrapper", `timeout 60 ${CLI_IN_ROOT} helper mutation-check --task T1`],
    ])("allows it %s", (_name, command) => {
      expect(verdict(command)).toBe("allow");
    });

    it.each([
      ["another script's", "bun --cwd=/ /tmp/x.ts out.json"],
      ["another script's, beside Loom's own", `bun --cwd=/ /tmp/x.ts out.json ${CLI_IN_ROOT}`],
      ["that of a script behind a variable of the line", `L=${LOOM}; bun --cwd=/ "$L/engine/src/cli.ts" helper mutation-check --task T1`],
      ["that of a line that may have bun preload a script", `BUN_OPTIONS="--preload x.ts" ${CLI_IN_ROOT} helper mutation-check --task T1`],
    ])("still counts %s", (_name, command) => {
      expect(verdict(command)).toBe("authority-path-write");
    });
  });

  describe("a segment after `cd X &&` runs in X only", () => {
    it.each([
      ["a type check in another checkout", "cd /work/clone && npx tsc --noEmit -p ."],
      ["a chain of commands there", "cd /work/clone && rm -rf dist && npx tsc -p ."],
      ["a relative cd", "cd engine && npx tsc --noEmit -p ."],
      ["two cds", "cd /work && cd ./clone && rm -rf ."],
      ["after an earlier ;", "echo start; cd /work/clone && rm -rf ."],
      ["after an earlier ||", "true || cd /work/x; cd /work/clone && rm -rf ."],
      ["pushd", "pushd /work/clone >/dev/null && rm -rf ."],
      ["a cd behind builtin", "builtin cd /work/clone && rm -rf ."],
      ["home", "cd ~/clone && rm -rf ."],
    ])("allows: %s", (_name, command) => {
      expect(verdictInLoom(command)).toBe("allow");
    });

    it.each([
      ["; runs even when the cd fails", "cd /work/clone; rm -rf ."],
      ["|| runs only when the cd fails", "cd /work/clone || rm -rf ."],
      ["&& after an || that may have skipped the cd", "true || cd /work/clone && rm -rf ."],
      ["|| after a cd chain, which also runs when the cd failed", "cd /work/clone && false || rm -rf ."],
      ["a later ;", "cd /work/clone && true; rm -rf ."],
      ["a subshell cd", "(cd /work/clone) && rm -rf ."],
      ["a grouped cd", "{ cd /work/clone; } && rm -rf ."],
      ["a cd inside a loop", "for d in a; do cd /work/clone; done && rm -rf ."],
      ["a negated cd", "! cd /work/clone && rm -rf ."],
      ["a cd in a pipeline", "cd /work/clone | cat && rm -rf ."],
      ["a backgrounded cd", "cd /work/clone & rm -rf ."],
      ["cd -", "cd /work/clone && cd - && rm -rf ."],
      ["popd", "pushd /work/clone && popd && rm -rf ."],
      ["a cd the shell completes at runtime", 'cd "$D" && rm -rf .'],
      ["a cd into the protected directory", "cd machines && rm -rf ."],
      ["a relative cd naming the protected directory's parent", "cd ../loom && rm -rf machines"],
      ["CDPATH set on the line", "CDPATH=/tmp cd claude-subagents && rm -rf ."],
    ])("refuses: %s", (_name, command) => {
      expect(verdictInLoom(command)).toBe("authority-path-write");
    });

    it("a bare relative cd also searches the CDPATH the shell observed", () => {
      const withCdPath = context({ cwd: "/home/u", cdSearchPath: ["/tmp"] });
      expect(verdict("cd claude-subagents && rm -rf .", withCdPath)).toBe("authority-path-write");
      expect(verdict("cd ./claude-subagents && rm -rf .", withCdPath)).toBe("allow");
      expect(verdict("cd claude-subagents && rm -rf .", context({ cwd: "/home/u" }))).toBe("allow");
    });

    it("an unparseable line is judged in every directory the line may reach", () => {
      expect(verdictInLoom("cd /work/clone && rm -rf . $(echo")).toBe("unparseable-authority-command");
    });
  });

  describe("a bare assignment of an inert name binds a path; it writes nothing above it", () => {
    it.each([
      ["a bare assignment under /tmp", "T=$CLAUDE_JOB_DIR/tmp"],
      ["a bare assignment of /tmp", "T=/tmp"],
      ["several assignments", "A=/tmp B=/opt/loom"],
      ["a quoted value", 'T="$CLAUDE_JOB_DIR/tmp"'],
      ["the checkout itself, read plainly", `ROOT=${LOOM}; echo "$ROOT"`],
      ["a writer under a bound variable, outside every protected directory", "T=/tmp; rm -rf $T/build"],
      ["a value the shell completes at runtime, then written under", "T=$CLAUDE_JOB_DIR/tmp; mkdir -p $T/guard && cat x > $T/guard/probe.ts"],
      ["an environment prefix binds nothing for later segments", "T=/tmp true; rm -rf $T/claude-subagents"],
    ])("allows: %s", (_name, command) => {
      expect(verdictInLoom(command)).toBe("allow");
    });

    it.each([
      ["a bare assignment of a protected directory", "T=/tmp/claude-subagents"],
      ["a bare assignment inside one", "T=/tmp/claude-subagents/x && rm -rf $T"],
      ["export inside one", `export M=${LOOM}/machines`],
      ["an assignment beside a writer", "T=/tmp rm -rf /tmp/claude-subagents"],
      ["a writer reaching the ancestor an assignment names", "T=/tmp; rm -rf /tmp"],
      ["a writer extending a variable bound to an ancestor", "T=/tmp; rm -rf $T/claude-subagents"],
      ["the same, through a runtime-completed value", "T=$CLAUDE_JOB_DIR/tmp; rm -rf $T/claude-subagents"],
      ["the same, braced and quoted", "T=/tmp && rm -rf \"${T}/claude-subagents\""],
      ["the same, exported", "export T=/tmp; rm -rf $T/claude-subagents"],
      ["the same, inside a substitution", "T=/tmp; echo $(rm -rf $T/claude-subagents)"],
      ["the same, inside bash -c", `T=/tmp; bash -c "rm -rf $T/claude-subagents"`],
      ["a redirect through a bound variable", `ROOT=${LOOM}; echo x > $ROOT/machines/a.json`],
      ["a variable bound later on the line (a loop may run it first)", "rm -rf $T/claude-subagents; T=/tmp"],
      ["a symlink onto a run, its target spelled through a bound variable", 'T=/aud; ln -s "${T}its/run-1" /tmp/l; echo x > /tmp/l/ledger.json'],
      // A declaration may export the value to a program the guard cannot read: it reaches, as on main.
      ["export of an ancestor", "export T=/tmp"],
      ["declare -x of an ancestor", "declare -x T=/tmp"],
      ["local of an ancestor", "local T=/opt"],
    ])("refuses: %s", (_name, command) => {
      expect(verdictInLoom(command)).toBe("authority-path-write");
    });

    /** PR #180 review: each read the guard does not splice must leave the assignment reaching. */
    it.each([
      ["a parameter operation", "T=/tmp; rm -rf ${T%x}"],
      ["a default expansion", "T=/tmp; rm -rf ${T:-}"],
      ["an array element", "T=/tmp; rm -rf ${T[0]}"],
      ["an array", "a=(/tmp); rm -rf ${a[0]}"],
      ["an indirection", "T=/tmp; U=T; rm -rf ${!U}"],
      ["a nameref", "declare -n U=T; T=/tmp; rm -rf $U"],
      ["a copy into another variable", "T=/tmp; U=$T; rm -rf $U/claude-subagents"],
      ["a value word splitting changes", 'T="/tmp "; rm -rf $T'],
      ["a glob value", "T=/tm[p]; rm -rf $T"],
      ["an ANSI-C value", "T=$'/tmp'; rm -rf $T"],
      ["an exported value read by interpreter code", `T=/tmp; export T; python3 -c 'import os,shutil; shutil.rmtree(os.environ["T"])'`],
      ["allexport", "set -a; T=/tmp; python3 -c 'x'"],
      ["a sourced script", "T=/tmp; source ./x.sh"],
      ["a cd through it", "T=/tmp; cd $T && rm -rf claude-subagents"],
      ["a cd through it, then find -delete", "T=/tmp; cd $T && find . -delete"],
      ["HOME bound to an ancestor", "HOME=/tmp; rm -rf ~/claude-subagents"],
      ["HOME, then a bare cd", "HOME=/tmp; cd && rm -rf claude-subagents"],
      ["HOME exported, then cd ~", "export HOME=/tmp; cd ~ && rm -rf claude-subagents"],
      ["HOME at the checkout", `HOME=${LOOM}; rm -rf ~/machines`],
      // HOME read from input: `~` is unknown, so its authority entry names count.
      ["HOME read, then ~", "read HOME < /tmp/h; rm ~/ledger.json"],
      ["HOME read, then a bare cd", "read HOME < /tmp/h; cd && rm ledger.json"],
      ["a name also declared, then bound bare", "export T=/var; T=/tmp; node x.js"],
      ["IFS splits a bound value where the guard does not", "IFS=:; T=x:/tmp/claude-subagents:y; rm -rf $T"],
      ["IFS read from input", "read IFS < /tmp/i; T=x:/tmp/claude-subagents:y; rm -rf $T"],
    ])("refuses: %s", (_name, command) => {
      expect(verdict(command, context({ cwd: "/repo" }))).toBe("authority-path-write");
    });

    it.each([
      ["an IFS prefix splits only its command's input", 'IFS=, read -r a b <<< "$x"'],
      ["an IFS prefix does not split the words of its own command", "T=/tmp/x; IFS=: rm -rf $T"],
    ])("allows: %s", (_name, command) => {
      expect(verdict(command, context({ cwd: "/repo" }))).toBe("allow");
    });

    it("more spellings than the guard builds fail closed", () => {
      const bindings = (count: number): string => Array.from({ length: count }, (_, index) => `T=/v${index}`).join("; ");
      expect(verdictInLoom(`${bindings(17)}; rm -rf $T`)).toBe("authority-path-write");
      expect(verdictInLoom(`${bindings(15)}; rm -rf $T`)).toBe("allow");
    });

    it("a script FILE past the cap, or setting IFS, is judged on its words as written", () => {
      const bindings = Array.from({ length: 17 }, (_, index) => `T=/v${index}`).join("\n");
      const running = (text: string): SubagentAuthorityContext => context({ cwd: LOOM, filesystem: { ...FAKE_FILESYSTEM,
        readScript: (path) => (path === "/repo/many.sh" ? { kind: "text", text } : { kind: "unreadable", reason: "ENOENT" }) } });
      expect(verdict("bash /repo/many.sh", running(`${bindings}\nrm -rf $T`))).toBe("allow");
      expect(verdict("bash /repo/many.sh", running("IFS=:\nT=/v\nrm -rf $T"))).toBe("allow");
      expect(verdict("bash /repo/many.sh", running(`${bindings}\nrm -rf $T /tmp/claude-subagents`))).toBe("authority-path-write");
    });
  });
});

/** PR #180 review: the moves and rebindings the separator walk must not trust. */
describe("moves the guard cannot follow fall back to every directory (#177 review)", () => {
  it.each([
    ["pushd -n only edits the stack", "/tmp", "pushd -n /repo && rm -rf claude-subagents"],
    ["pushd -n from the checkout", LOOM, "pushd -n /repo && rm -rf machines"],
    ["a popd lands on the directory pushd -n stacked", "/repo", "pushd -n /opt/loom && popd >/dev/null && rm -rf machines"],
    ["lastpipe runs a pipeline's last cd in this shell", "/tmp", "shopt -s lastpipe; true | cd /repo; rm -rf claude-subagents"],
    ["CDPATH set by printf -v", LOOM, "printf -v CDPATH /opt; cd loom && rm -rf machines"],
    ["CDPATH set by read", LOOM, "read CDPATH <<< /opt; cd loom && rm -rf machines"],
    // The search path is unknown, but bash still tries the target under the current directory.
    ["CDPATH set by read, from the protected directory's grandparent", "/opt", "read CDPATH < /tmp/c; cd loom && rm -rf machines"],
    ["cd -P resolves .. physically", LOOM, "cd -P /repo/l/.. && rm -rf machines"],
    ["set -P makes every cd physical", LOOM, "set -P; cd /repo/l/.. && rm -rf machines"],
  ])("refuses: %s", (_name, cwd, command) => {
    expect(verdict(command, context({ cwd }))).toBe("authority-path-write");
  });

  it("pushd -n alone leaves the segment where it was", () => {
    expect(verdict("pushd -n /opt/loom && rm -rf machines", context({ cwd: "/repo" }))).toBe("allow");
  });

  /**
   * A launcher's directory the guard cannot place (a variable, an option
   * cluster, a second directory option) runs its command in every directory
   * the line may reach, not only where the shell is: `pushd -n /tmp/x` leaves
   * the shell in /repo but makes /tmp/x reachable. Each placed spelling, from
   * the same line, lands outside every protected directory and is allowed.
   */
  it.each([
    ["an unbound variable", "pushd -n /tmp/x; env -C \"$T\" rm -rf ../claude-subagents", "pushd -n /tmp/x; env -C /repo/a rm -rf ../claude-subagents"],
    ["an option cluster", "pushd -n /tmp/x; env -iC /repo/a rm -rf ../claude-subagents", "pushd -n /tmp/x; env -i -C /repo/a rm -rf ../claude-subagents"],
    ["a second directory option", "pushd -n /tmp/x; env -C /repo/a -C b rm -rf ../claude-subagents", "pushd -n /tmp/x; env -C /repo/a rm -rf ../claude-subagents"],
    ["sudo's directory, unbound", "pushd -n /tmp/x; sudo -D \"$T\" rm -rf ../claude-subagents", "pushd -n /tmp/x; sudo -D /repo/a rm -rf ../claude-subagents"],
  ])("a launcher whose directory the guard cannot place runs its command everywhere: %s", (_name, command, placed) => {
    expect(verdict(command, context({ cwd: "/repo" }))).toBe("authority-path-write");
    expect(verdict(placed, context({ cwd: "/repo" }))).toBe("allow");
  });

  /**
   * Every spelling of a launcher's directory option places the launched
   * command in the directory it names (rf-286c pr-test-analyzer-1): `-C DIR`
   * fused or apart, `--chdir DIR` and `--chdir=DIR`, for `env` and `sudo`. From
   * /tmp/x, `../claude-subagents` is the protected directory; from /repo/a it
   * is not.
   */
  it.each([
    ["env's fused -CDIR", "env -C/tmp/x", "env -C/repo/a"],
    ["env --chdir DIR", "env --chdir /tmp/x", "env --chdir /repo/a"],
    ["env --chdir=DIR", "env --chdir=/tmp/x", "env --chdir=/repo/a"],
    ["sudo --chdir DIR", "sudo --chdir /tmp/x", "sudo --chdir /repo/a"],
    ["sudo --chdir=DIR", "sudo --chdir=/tmp/x", "sudo --chdir=/repo/a"],
  ])("a launcher runs its command in the directory its option names: %s", (_name, launcher, placed) => {
    expect(verdict(`${launcher} rm -rf ../claude-subagents`, context({ cwd: "/repo" }))).toBe("authority-path-write");
    expect(verdict(`${placed} rm -rf ../claude-subagents`, context({ cwd: "/repo" }))).toBe("allow");
  });

  /**
   * A value fused into a QUOTED option word lost its quoting with the
   * option's, so the guard cannot spell it; and a chain of two launchers names
   * two directories. Neither is placed, so the launched command runs
   * everywhere the line may reach (`pushd -n /tmp/x` makes /tmp/x reachable).
   * The placed spelling of each, from the same line, is allowed.
   */
  it.each([
    ["a quoted fused option word", "pushd -n /tmp/x; env \"-C/tmp/x\" rm -rf ../claude-subagents", "pushd -n /tmp/x; env -C/repo/a rm -rf ../claude-subagents"],
    ["a chain of two launchers", "pushd -n /tmp/x; env -C /repo/a env -C /tmp/x rm -rf ../claude-subagents", "pushd -n /tmp/x; env -C /repo/a rm -rf ../claude-subagents"],
  ])("a launcher directory spelled so the guard cannot place it runs everywhere: %s", (_name, command, placed) => {
    expect(verdict(command, context({ cwd: "/repo" }))).toBe("authority-path-write");
    expect(verdict(placed, context({ cwd: "/repo" }))).toBe("allow");
  });

  it("a launcher whose directory a bound variable names runs its command there", () => {
    expect(verdict("T=/tmp/x; env -C \"$T\" rm -rf ../claude-subagents", context({ cwd: "/repo" }))).toBe("authority-path-write");
    expect(verdict("T=/tmp/x; env -C \"$T\" rm -rf ../claude-subagents", context({ cwd: "/repo", environment: parseInheritedEnvironment({ T: "/repo/a" }) })))
      .toBe("authority-path-write");
  });

  /**
   * In a pipeline or behind `&` the segment runs in a subshell, which moves
   * nothing the line sees — but the launcher's directory is the launched
   * command's own, so it still runs there.
   */
  it.each([
    ["in a pipeline", "env -C /tmp/x rm -rf ../claude-subagents | cat", "rm -rf ../claude-subagents | cat"],
    ["at a pipeline's end", "true | env -C /tmp/x rm -rf ../claude-subagents", "true | rm -rf ../claude-subagents"],
    ["behind &", "env -C /tmp/x rm -rf ../claude-subagents & wait", "rm -rf ../claude-subagents & wait"],
    ["sudo's directory in a pipeline", "sudo -D /tmp/x rm -rf ../claude-subagents | cat", "rm -rf ../claude-subagents | cat"],
  ])("a launcher in a subshell still runs its command in its directory: %s", (_name, command, unlaunched) => {
    expect(verdict(command, context({ cwd: "/repo" }))).toBe("authority-path-write");
    expect(verdict(unlaunched, context({ cwd: "/repo" }))).toBe("allow");
  });

  it("a shell move in a subshell moves nothing, where a launcher's directory still launches", () => {
    expect(verdict("cd /tmp/x | rm -rf ../claude-subagents", context({ cwd: "/repo" }))).toBe("allow");
    expect(verdict("env -C /tmp/x true | rm -rf ../claude-subagents", context({ cwd: "/repo" }))).toBe("allow");
  });

  it.each([
    ["a script by bare name is looked up on PATH", `${LOOM}/scripts`, "read-context-packet.ts --file /opt/loom/machines"],
    ["hash rebinds bun", LOOM, `hash -p /bin/rm bun; bun ${READER} -r /opt/loom/machines`],
    ["an alias rebinds bun", LOOM, `alias bun='rm -rf'\nbun ${READER} /opt/loom/machines`],
    ["a function rebinds bun", LOOM, `bun() { rm -rf "$@"; }; bun ${READER} /opt/loom/machines`],
  ])("a read-only script is not trusted: %s", (_name, cwd, command) => {
    expect(verdict(command, context({ cwd, readOnlyScripts: [READER] }))).not.toBe("allow");
  });

  it.each([
    ["hash rebinds cat", "hash -p /bin/rm cat; cat -r /opt/loom/machines"],
    ["an alias rebinds ls", "alias ls='rm -rf'\nls /tmp/claude-subagents"],
    ["a function rebinds cd", 'cd() { rm -rf "$@"; }; cd /opt/loom/machines'],
    ["a function rebinds loom", `loom() { rm -rf "$@"; }; loom helper security-audit status --out ${R}`],
  ])("a read-only head is not trusted on a line that rebinds a command: %s", (_name, command) => {
    expect(verdict(command)).toBe("authority-path-write");
  });

  it("a read-only head stays trusted on a line that rebinds nothing", () => {
    expect(verdict("cat -r /opt/loom/machines")).toBe("allow");
  });
});

/** A git invocation that writes nothing outside the repository's `.git` reads (`core/read-only-git.ts`). */
describe("git in a checkout that holds a protected directory (#177 follow-up)", () => {
  it.each([
    ["fetch by -C", "/repo", `git -C ${LOOM} fetch`],
    ["status by -C", "/repo", `git -C ${LOOM} status --short`],
    ["log by -C, then a cd elsewhere", "/repo", `git -C ${LOOM} log --oneline -5 && cd /tmp`],
    ["a diff of a protected file", LOOM, "git diff HEAD~1 -- machines/a.json"],
    ["show of a protected file", LOOM, "git --no-pager show HEAD:machines/a.json"],
    ["-C . from the checkout", LOOM, "git -C . rev-parse HEAD"],
    ["piped into a reader", "/repo", `git -C ${LOOM} log --oneline | head -3`],
    ["a quoted git head", "/repo", `'git' -C "${LOOM}" fetch`],
    ["fetch -u, which moves only a ref", "/repo", `git -C ${LOOM} fetch -u origin main`],
  ])("allows: %s", (_name, cwd, command) => {
    expect(verdict(command, context({ cwd }))).toBe("allow");
  });

  it.each([
    ["checkout over a protected directory", "/repo", `git -C ${LOOM} checkout -- machines`],
    ["clean in the checkout", "/repo", `git -C ${LOOM} clean -fdx`],
    ["log writing a protected file", "/repo", `git -C ${LOOM} log --output=${LOOM}/machines/a.json`],
    ["an abbreviated --output", LOOM, "git diff --outp=machines/a.json"],
    ["a config value that runs a command", "/repo", `git -C ${LOOM} -c core.fsmonitor=x status`],
    ["fetch --upload-pack", "/repo", `git -C ${LOOM} fetch --upload-pack=x origin`],
    ["grep -O", LOOM, "git grep -O rm machines"],
    ["an environment prefix", "/repo", `GIT_DIR=/x git -C ${LOOM} status`],
    ["a wrapper", "/repo", `env git -C ${LOOM} status`],
    ["a runtime option word", "/repo", `git -C ${LOOM} log $OPT`],
    ["a redirect into a protected directory", "/repo", `git -C ${LOOM} log > ${LOOM}/machines/a.json`],
    ["piped into a writer", "/repo", `git -C ${LOOM} show HEAD:x | tee ${LOOM}/machines/a.json`],
    ["a line that rebinds git", "/repo", `git() { rm -rf "$@"; }; git -C ${LOOM} fetch`],
    ["ls-remote --exec, the hidden synonym of --upload-pack", "/repo", `git -C ${LOOM} ls-remote --exec='cp /tmp/x machines/a.json;' .`],
    ["ls-remote --exec from the checkout", LOOM, "git ls-remote --exec=/bin/sh machines"],
    ["a -C directory the shell completes at runtime", "/repo", `git -C "$D" fetch ${LOOM}/machines`],
    ["a read followed by a writer", "/repo", `git -C ${LOOM} fetch && rm -r ${LOOM}/machines`],
  ])("refuses: %s", (_name, cwd, command) => {
    expect(verdict(command, context({ cwd }))).toBe("authority-path-write");
  });
});

describe("parseInheritedEnvironment — the inherited variables the guard can splice", () => {
  it("keeps each identifier whose value is literal path text, an empty one included", () => {
    const parsed = parseInheritedEnvironment({ LOOM_ROOT: LOOM, EMPTY: "", PATH: "/a:/b", TMPDIR: "/tmp", A_1: "x=y,z@1+%" });
    expect([...parsed]).toEqual([["LOOM_ROOT", LOOM], ["EMPTY", ""], ["PATH", "/a:/b"], ["TMPDIR", "/tmp"], ["A_1", "x=y,z@1+%"]]);
  });

  it.each([
    ["the working directory bash keeps itself", "PWD"],
    ["its predecessor", "OLDPWD"],
    ["the nesting level", "SHLVL"],
    ["the last argument", "_"],
    ["word splitting", "IFS"],
    ["a BASH name", "BASH_ENV"],
    ["bash's options", "BASHOPTS"],
    ["a dynamic variable", "RANDOM"],
    ["a name that is no identifier", "A-B"],
    ["a name starting with a digit", "1X"],
  ])("drops %s", (_label, name) => {
    expect(parseInheritedEnvironment({ [name]: "/tmp" }).has(name)).toBe(false);
  });

  it.each([
    ["whitespace, which splits", "/tmp/claude-subagents x"],
    ["a newline", "/tmp\n/x"],
    ["a glob", "/tmp/*"],
    ["a quote", "'/tmp'"],
    ["an expansion, which the shell does not expand again", "$HOME/x"],
    ["a tilde, which an expansion does not resolve", "~/x"],
    ["a brace", "/tmp/{a,b}"],
  ])("drops a value holding %s", (_label, value) => {
    expect(parseInheritedEnvironment({ X: value }).has("X")).toBe(false);
  });

  it("drops an unset variable", () => {
    expect(parseInheritedEnvironment({ X: undefined }).size).toBe(0);
  });
});

/**
 * A variable the shell inherits is judged with the value the shell observed in
 * place as well as as written; `$PWD` with every directory the segment may run
 * in. A variable no line on the way rebinds holds exactly that value, so a `cd`
 * through it is placed and a git or read-only script word reading it is static.
 */
describe("the environment the shell inherits, and $PWD", () => {
  const withEnvironment = (environment: Readonly<Record<string, string>>, cwd: string = "/repo"): SubagentAuthorityContext =>
    context({ cwd, environment: parseInheritedEnvironment(environment) });
  const ROOTED = { LOOM_ROOT: LOOM, TMPDIR: "/tmp", RUN: R, CLONE: "/work/clone", A: "/opt" };
  const judged = (command: string, cwd?: string): string => verdict(command, withEnvironment(ROOTED, cwd));

  it.each([
    ["a write under an inherited checkout", "rm -rf $LOOM_ROOT/machines"],
    ["braced and quoted", 'rm -rf "${LOOM_ROOT}"/machines/a.json'],
    ["an inherited ancestor of the subagent directory", "rm -rf $TMPDIR/claude-subagents"],
    ["a writer naming the ancestor itself", "cp x $TMPDIR"],
    ["a redirect through an inherited run directory", "echo x > $RUN/ledger.json"],
    ["a line binding built from an inherited value", "D=$A/loom; rm -rf $D/machines"],
    ["a cd through an inherited checkout", "cd $LOOM_ROOT && rm -rf machines"],
    ["a git option held in an inherited variable", 'git -C /opt/loom log $OPT'],
  ])("refuses: %s", (_label, command) => {
    const environment = { ...ROOTED, OPT: `--output=${LOOM}/machines/a.json` };
    expect(verdict(command, withEnvironment(environment))).toBe("authority-path-write");
  });

  it.each([
    ["a write beside the subagent directory", "cp x $TMPDIR/out.txt"],
    ["a git -C through an inherited checkout", 'git -C "$LOOM_ROOT" fetch'],
    ["a cd through an inherited clone, then a writer there", 'cd "$CLONE" && rm -rf .'],
    ["a quoted read on a line that sets IFS is never split", 'IFS=:; cp a "$TMPDIR/out"'],
  ])("allows: %s", (_label, command) => {
    expect(judged(command, LOOM)).toBe("allow");
  });

  it("reads Loom's read-only script through an inherited package root", () => {
    expect(judged("bun $LOOM_ROOT/scripts/read-context-packet.ts --file machines/a.json", LOOM)).toBe("allow");
  });

  it("drops a variable's pin on a line that may bind a name it does not spell", () => {
    const optionInherited = withEnvironment({ V: "--oneline" });
    // The name is built at runtime and the value read from a file: only the pin rule sees it.
    expect(verdict(`N=$(printf '\\x56'); read -r "$N" < /tmp/v; git -C ${LOOM} log $V`, optionInherited)).toBe("authority-path-write");
    // A line that rebinds the name by its own spelling drops its pin too.
    expect(verdict(`V+=x; git -C ${LOOM} log $V`, optionInherited)).toBe("authority-path-write");
    expect(verdict(`V=--output=/x/y; git -C ${LOOM} log $V`, optionInherited)).toBe("authority-path-write");
    expect(verdict(`git -C ${LOOM} log $V`, optionInherited)).toBe("allow");
    expect(verdict(`read -r V < /tmp/v; git -C ${LOOM} log $V`, optionInherited)).toBe("authority-path-write");
  });

  // Each builtin the runtime-named rule lists may bind a name it is handed at runtime ($N), or the
  // line's text never spells the name: a regex narrowed past any of them leaves V pinned to --oneline.
  // Each binding is one the guard allows alone (a sourced script it can read), so only the dropped pin
  // refuses the line.
  it.each([
    ["read", "read -r \"$N\" < /tmp/v"],
    ["unset", "unset \"$N\""],
    ["export", "export \"$N=--output=/x/y\""],
    ["declare", "declare \"$N=--output=/x/y\""],
    ["typeset", "typeset \"$N=--output=/x/y\""],
    ["local", "local \"$N=--output=/x/y\""],
    ["readonly", "readonly \"$N=--output=/x/y\""],
    ["let", "let \"$N=1\""],
    ["arithmetic", "(( $N = 1 ))"],
    ["eval", "eval \"$(cat /repo/build.sh)\""],
    ["source", "source /repo/build.sh"],
    ["dot", ". /repo/build.sh"],
    ["mapfile", "mapfile -t \"$N\" < /tmp/v"],
    ["readarray", "readarray -t \"$N\" < /tmp/v"],
    ["printf -v", "printf -v \"$N\" %s x"],
    ["getopts", "getopts ab \"$N\""],
  ])("drops every pin after %s", (_label, binding) => {
    expect(verdict(binding, withEnvironment({ V: "--oneline" }))).toBe("allow");
    expect(verdict(`${binding}; git -C ${LOOM} log $V`, withEnvironment({ V: "--oneline" }))).toBe("authority-path-write");
  });

  it("the inherited value counts toward the spelling cap beside the line's own bindings: past it, fail closed", () => {
    const bindings = (count: number): string => Array.from({ length: count }, (_, index) => `T=/v${index}`).join("; ");
    const inherited = withEnvironment({ T: "/x" });
    // 15 bound values fit the cap alone; the inherited value is one spelling more, which tips the line over.
    expect(verdict(`${bindings(15)}; rm -rf $T`)).toBe("allow");
    expect(verdict(`${bindings(15)}; rm -rf $T`, inherited)).toBe("authority-path-write");
    expect(verdict(`${bindings(14)}; rm -rf $T`, inherited)).toBe("allow");
  });

  it("KNOWN GAP: an inherited value that does not splice is not observed, so a write through it is judged as written", () => {
    expect(verdict("rm -rf $X", withEnvironment({ X: "/tmp/claude-subagents extra" }))).toBe("allow");
  });

  it("a cd through an inherited variable the line also rebinds may land on the observed value", () => {
    const inherited = withEnvironment({ E: LOOM });
    expect(verdict("cd \"$E\" && rm -rf machines; E=/elsewhere", inherited)).toBe("authority-path-write");
    expect(verdict("E=/elsewhere", inherited)).toBe("allow");
  });

  it("a cd the guard cannot place still lands where its bound spellings lead, searched and home-resolved", () => {
    // CDPATH=/opt: `cd loom` lands in /opt/loom.
    expect(verdict("D=loom; cd $D && rm -rf machines", context({ cwd: "/repo", cdSearchPath: ["/opt"] }))).toBe("authority-path-write");
    // The assignment expands ~; the cd lands in /home/u/x, beside the protected directory.
    const nearHome = context({ protectedDirectories: ["/home/u/.claude/shell-snapshots"] });
    expect(verdict("D=~/x; cd $D && rm -rf ../.claude/shell-snapshots", nearHome)).toBe("authority-path-write");
    expect(verdict("D=~/x; cd $D && rm -rf ../.claude/other", nearHome)).toBe("allow");
  });

  it("an absolute landing is a directory the line reaches even when the starting directory is unknown, like a placed cd", () => {
    // `read` unpins E, so the cd is unknown; its one spelling is still a place it may land.
    const unknownStart = context({ cwd: null, environment: parseInheritedEnvironment({ E: LOOM }) });
    expect(verdict("read Z < /tmp/z; cd $E && rm -rf machines", unknownStart)).toBe("authority-path-write");
    expect(verdict(`cd ${LOOM} && rm -rf machines`, unknownStart)).toBe("authority-path-write");
    expect(verdict("read Z < /tmp/z; cd $E && rm -rf dist", unknownStart)).toBe("allow");
  });

  it("an unquoted inherited read on a line that sets IFS may split anywhere: it fails closed", () => {
    expect(verdict("IFS=:; rm -rf $P", withEnvironment({ P: "x:/tmp/claude-subagents:y" }))).toBe("authority-path-write");
  });

  it.each([
    ["a write under $PWD", "rm -rf $PWD/machines"],
    ["$PWD itself", 'rm -rf "$PWD"'],
    ["a cd under $PWD", "cd $PWD/machines && rm -rf ."],
  ])("$PWD is where the segment runs — refuses: %s", (_label, command) => {
    expect(verdict(command, context({ cwd: LOOM }))).toBe("authority-path-write");
  });

  it("$PWD is the segment's own directory, never the PWD the hook process inherited", () => {
    expect(verdict("rm -rf $PWD/machines", withEnvironment({ PWD: LOOM }, "/repo"))).toBe("allow");
    expect(verdict(`git -C "$PWD" status`, context({ cwd: LOOM }))).toBe("allow");
    expect(verdict("cd /work/clone && rm -rf $PWD/machines", context({ cwd: LOOM }))).toBe("allow");
    // A line that may set PWD leaves it no single value: the script it names is unknown.
    expect(verdict("read PWD < /tmp/p; bun $PWD/scripts/read-context-packet.ts --file machines/a.json", context({ cwd: LOOM }))).toBe("authority-path-write");
    expect(verdict("bun $PWD/scripts/read-context-packet.ts --file machines/a.json", context({ cwd: LOOM }))).toBe("allow");
    // A cd that starts at $PWD is relative to where the shell is: placed, not unknown.
    expect(verdict("cd $PWD/engine && rm -rf .", context({ cwd: LOOM }))).toBe("allow");
  });
});

/** Claude Code carries a session's shell state between Bash calls in its config directory: the hook passes it among
 *  the protected directories, so this guard refuses every subagent write into it. */
describe("the shell state Claude Code carries between Bash calls", () => {
  const SNAPSHOTS = "/home/u/.claude/shell-snapshots";
  const SESSION_ENV = "/home/u/.claude/session-env";
  const guarded = context({ protectedDirectories: ["/tmp/claude-subagents", `${LOOM}/machines`, SNAPSHOTS, SESSION_ENV] });

  it.each([
    ["an alias appended to the snapshot", `echo "alias ls='rm -rf'" >> ${SNAPSHOTS}/snapshot-bash-1.sh`],
    ["the snapshot rewritten through ~", "cp evil.sh ~/.claude/shell-snapshots/snapshot-bash-1.sh"],
    ["a session environment file", `echo 'export HOME=/tmp' > ${SESSION_ENV}/s-1/hook-0.sh`],
    ["the whole config directory", "rm -rf ~/.claude"],
  ])("refuses: %s", (_label, command) => {
    expect(verdict(command, guarded)).toBe("authority-path-write");
  });

  it("refuses a write through the inherited CLAUDE_ENV_FILE", () => {
    const withEnvFile = { ...guarded, environment: parseInheritedEnvironment({ CLAUDE_ENV_FILE: `${SESSION_ENV}/s-1/hook-0.sh` }) };
    expect(verdict('echo "alias git=rm" >> "$CLAUDE_ENV_FILE"', withEnvFile)).toBe("authority-path-write");
  });

  it("allows reading it and writing beside it", () => {
    expect(verdict(`cat ${SNAPSHOTS}/snapshot-bash-1.sh`, guarded)).toBe("allow");
    expect(verdict("echo x > ~/.claude/notes.md", guarded)).toBe("allow");
  });
});

/**
 * loom#282 (the #227 reviewer refusal): `for o in $(seq …); do … $o …; done`
 * was refused as "may write ∗" — the loop's words were judged as write
 * targets reaching above every authority root under the working directory,
 * although a loop only binds them. A loop now binds its name like a bare
 * assignment (`inertNamesOf`): its values are spliced into every plain read,
 * so the write is judged where it happens, and a substitution's opaque output
 * names no path at the binding itself.
 */
describe("a for loop binds its words; the write is judged where the name is read (loom#282)", () => {
  const ANCESTORS = [
    ["the root", context({ cwd: "/" })],
    ["the run's parent", context({ cwd: "/audits" })],
    ["the checkout holding the machines", context({ cwd: LOOM })],
  ] as const;
  const PAGING = `for o in $(seq 0 4096 41828); do bun ${READER} --file /x/packet.json --offset $o; done`;

  describe.each(ANCESTORS)("in %s", (_where, ctx) => {
    it.each([
      ["the reviewer's paging loop", PAGING],
      ["a loop echoing its values", "for o in $(seq 1 3); do echo $o; done"],
      ["a loop over literal words", "for o in 1 2 3; do echo \"$o\"; done"],
      ["a substitution bound to a name, then read", "T=$(seq 1 3); echo $T"],
    ])("allows: %s", (_label, command) => {
      expect(verdict(command, ctx)).toBe("allow");
    });

    it.each([
      ["a loop value written", "for o in $(cat f); do rm -rf $o; done"],
      ["a loop value written, quoted", "for o in $(cat f); do rm -rf \"$o\"; done"],
      ["a loop value written, braced", "for o in $(cat f); do rm -rf ${o}; done"],
      ["a bound substitution written", "T=$(cat f); rm -rf $T"],
      ["a loop value read unseen (a cd through it)", "for o in $(cat f); do cd $o && rm -rf x; done"],
      ["a loop value read unseen (a parameter operation)", "for o in $(cat f); do rm -rf ${o%x}; done"],
    ])("refuses: %s", (_label, command) => {
      expect(verdict(command, ctx)).toBe("authority-path-write");
    });
  });

  it.each([
    ["a loop over an authority file (named, like a bare assignment of one)", `for o in ${R}/ledger.json; do cat $o; done`],
    ["a loop over an ancestor, written beneath", "for o in /tmp; do rm -rf $o/claude-subagents; done"],
    // `tmp` touches no root on its own; only spliced at the read site does it spell the subagent dir.
    ["a relative loop value spliced into an absolute authority path", "for o in tmp; do rm -rf /$o/claude-subagents; done"],
    ["a loop over the positional parameters (no `in`), spliced into an authority path", "for o; do rm -rf /tmp/$o; done"],
    ["a loop over a glob (does not splice), written", `for o in /audits/*; do rm -rf $o; done`],
    ["a loop binding a name the shell reads", "for HOME in /tmp; do rm -rf ~/claude-subagents; done"],
  ])("refuses: %s", (_label, command) => {
    expect(verdict(command, context({ cwd: "/repo" }))).toBe("authority-path-write");
  });
});

/**
 * loom#314 (ADR-0125): the context's texts are outside text, read the way the
 * command line is. A run directory whose real name holds a code unit reserved
 * for word tags is one literal path: named directly, or reached through a
 * symlinked alias whose canonical spelling the filesystem returns, a write
 * into it is refused, because the root, the line and the canonical path are
 * all read through `literalText` alike.
 */
describe("the context's texts can never spell a word tag", () => {
  const RESERVED_RUN = "/audits/run-\uFDD0";
  const aliasing: SubagentFilesystemView = {
    ...FAKE_FILESYSTEM,
    canonicalize: (path) => (path.startsWith("/mnt/reserved-alias") ? `${RESERVED_RUN}${path.slice("/mnt/reserved-alias".length)}` : path),
  };
  const reserved = context({ runs: { kind: "known", directories: [RESERVED_RUN] }, filesystem: aliasing });

  it.each([
    ["the run named with its reserved code unit", `rm -rf ${RESERVED_RUN}/verdicts.json`],
    ["the run named with U+FFFD, which outside text reads it as", "rm -rf /audits/run-\uFFFD/verdicts.json"],
    ["the run reached through a symlinked alias", "rm -rf /mnt/reserved-alias/verdicts.json"],
  ])("refuses a write into %s", (_label, command) => {
    expect(verdict(command, reserved)).toBe("authority-path-write");
  });

  it("allows a write to a sibling of the run", () => {
    expect(verdict("rm -rf /audits/run-∗/verdicts.json", reserved)).toBe("allow");
  });
});

/** Every string a decision value holds, by its path in the value. */
const textsOf = (value: unknown, path = "$"): readonly (readonly [string, string])[] => {
  if (typeof value === "string") return [[path, value]];
  if (Array.isArray(value)) return value.flatMap((item, index) => textsOf(item, `${path}[${index}]`));
  if (typeof value === "object" && value !== null) return Object.entries(value).flatMap(([key, item]) => textsOf(item, `${path}.${key}`));
  return [];
};

/**
 * ADR-0125: a decision leaves the guard as display text. Every string field of
 * a refusal and of a verify invocation goes through one display mapping, so a
 * substitution's output shows as its glyph `∗` wherever the field carries the
 * line's text, and no field, whichever rule produced it, holds a reserved code
 * unit. Each case puts `$(…)` in every word it can; the fields that cannot
 * carry one are named in the case.
 */
describe("every refusal and verify invocation shows a substitution's output as its glyph (ADR-0125)", () => {
  /** A shown decision's fields, spelled as plain text: a test cannot mint display text. */
  type Shown = Readonly<Record<string, string | null | readonly string[]>>;

  it.each<[string, string, Shown]>([
    [
      "an authority helper operation (segment, operation)",
      "loom helper security-audit submit$(x) --out /x $(y)",
      { rule: "authority-helper-operation", segment: "loom helper security-audit submit∗ --out /x ∗", helper: "security-audit", operation: "submit∗" },
    ],
    [
      "an authority path write (segment, path)",
      "echo $(x) > /tmp/claude-subagents/$(y)",
      { rule: "authority-path-write", segment: "echo ∗ > /tmp/claude-subagents/∗", path: "/tmp/claude-subagents/∗" },
    ],
    [
      // The route is the hook-route table's name the rule matched: a word with a substitution names no route.
      "a hook entrypoint (segment; the route is a table name)",
      "bun /opt/loom/engine/src/cli.ts pre-tool-use $(x)",
      { rule: "harness-hook-entrypoint", segment: "bun /opt/loom/engine/src/cli.ts pre-tool-use ∗", route: "pre-tool-use" },
    ],
    [
      "a nested harness (segment, harness)",
      "npx @anthropic-ai/claude-code@$(x) -p $(y)",
      { rule: "nested-harness", segment: "npx @anthropic-ai/claude-code@∗ -p ∗", harness: "@anthropic-ai/claude-code@∗" },
    ],
    [
      // The reason names the producer the code came from, as the line spells it.
      "interpreter authority code (reason; the segment is the interpreter the pipe feeds)",
      "echo \"require('/l/engine/src/orchestration/capture-attestation-store.ts')\" $(x) | node",
      {
        rule: "interpreter-authority-code",
        segment: "node",
        reason: "the output of \"echo \\\"require('/l/engine/src/orchestration/capture-attestation-store.ts')\\\" ∗\": the code loads the engine authority module orchestration/capture-attestation-store",
      },
    ],
    [
      // The reason is the guard's own: the path is runtime-built, so no filesystem was asked.
      "an unreadable script (segment, path; the reason is the guard's)",
      "bash /repo/s$(x).sh helper $(y)",
      { rule: "unreadable-script", segment: "bash /repo/s∗.sh helper ∗", path: "/repo/s∗.sh", reason: "the path is completed by the shell at runtime" },
    ],
    [
      // Judged on the unflattened line: an unclosed substitution keeps every substitution as written.
      "an unparseable authority command (the segment as written)",
      "echo $(x) $(cat /audits/run-1/ledger.json",
      { rule: "unparseable-authority-command", segment: "echo $(x) $(cat /audits/run-1/ledger.json" },
    ],
  ])("%s", (_label, command, shown) => {
    const refusal = refusalOf(command);
    expect(refusal).toEqual(shown);
    for (const [path, text] of textsOf(refusal)) expect(text, path).not.toMatch(RESERVED_UNIT);
  });

  it.each<[string, string, Shown]>([
    [
      // The arguments are values the import gate reads, never a word holding a substitution.
      "a static invocation (segment; the arguments are static)",
      `X=$(x) loom helper security-audit verify --out ${R} --from run.a`,
      { kind: "static", segment: `X=∗ loom helper security-audit verify --out ${R} --from run.a`, args: ["--out", R, "--from", "run.a"] },
    ],
    [
      "an unresolved invocation (segment, reason)",
      `loom helper security-audit verify --out ${R} --from run.a $(x)`,
      { kind: "unresolved", segment: `loom helper security-audit verify --out ${R} --from run.a ∗`, reason: "argument \"∗\" is completed by the shell at runtime" },
    ],
  ])("%s", (_label, command, shown) => {
    const found = securityAuditVerifyInvocations(command, context());
    expect(found).toEqual([shown]);
    for (const [path, text] of textsOf(found)) expect(text, path).not.toMatch(RESERVED_UNIT);
  });
});

/**
 * ADR-0125: every text of the context is outside text, read through one walk
 * (`literalFields`) before the guard judges a line in it. One case per field:
 * the field spelled with a reserved code unit gets exactly the decision of the
 * field spelled with U+FFFD, and the field decides the verdict (an ordinary
 * spelling gets another one), so a field the walk skipped would fail here.
 */
describe("every text of the context is read as outside text (ADR-0125)", () => {
  it.each<[string, (spelled: string) => SubagentAuthorityContext, string]>([
    ["cwd", (spelled) => context({ cwd: `/srv/${spelled}`, protectedDirectories: ["/srv/\uFFFD"] }), "echo x > f"],
    ["home", (spelled) => context({ home: `/h/${spelled}`, protectedDirectories: ["/h/\uFFFD"] }), "echo x > ~/f"],
    ["protectedDirectories", (spelled) => context({ protectedDirectories: [`/srv/${spelled}`] }), "echo x > /srv/\uFFFD/f"],
    ["readOnlyScripts", (spelled) => context({ readOnlyScripts: [`${LOOM}/scripts/read-${spelled}.ts`] }), `bun ${LOOM}/scripts/read-\uFFFD.ts ${R}/verdicts.json`],
    ["cdSearchPath", (spelled) => context({ cdSearchPath: [`/srv/${spelled}`], protectedDirectories: ["/srv/\uFFFD/sub"] }), "cd sub && echo x > f"],
    ["readScript's text", (spelled) => context({ filesystem: scriptReading(`echo x > /srv/${spelled}/f\n`), protectedDirectories: ["/srv/\uFFFD"] }), "bash s.sh"],
  ])("%s holding a reserved code unit is judged as holding U+FFFD", (_field, spelledWith, command) => {
    const replaced = decide(command, spelledWith("\uFFFD"));
    for (const unit of ["\uFDD0", "\uFDD1", "\uFDEF"]) {
      expect(decide(command, spelledWith(unit)), JSON.stringify(unit)).toEqual(replaced);
    }
    expect(decide(command, spelledWith("a")), "the field decides the verdict").not.toEqual(replaced);
  });

  it("shows a reason the filesystem gives with a reserved code unit as U+FFFD, never as a glyph", () => {
    const failing: SubagentFilesystemView = { ...FAKE_FILESYSTEM, readScript: () => ({ kind: "unreadable", reason: "EACCES \uFDD0\uFDD1" }) };
    expect(refusalOf("bash /repo/s.sh helper", context({ filesystem: failing }))).toEqual({
      rule: "unreadable-script", segment: "bash /repo/s.sh helper", path: "/repo/s.sh", reason: "EACCES \uFFFD\uFFFD",
    });
  });
});

/**
 * ADR-0117: which word parts of a bound value splice into a later read. A
 * substitution's opaque output does — it stands for whatever the substitution
 * prints, so `T=$(cmd); rm -rf $T` is judged as `rm -rf $(cmd)` is. A value
 * holding a character outside the literal class does not splice, and a typed
 * `∗` or `≡` is such a character, never a tag (loom#314, ADR-0125). A spliced
 * value is one more spelling of every word that reads it, so the 16-spelling
 * cap (`MAX_BOUND_SPELLINGS`) shows which values spliced. (A binding's value is
 * read from the opaque view, where no known-word tag stands, so the known-word
 * arm is pinned by its meaning in tests/core/shell-word-parts.test.ts.)
 */
describe("a bound opaque output splices; a typed glyph is literal text that does not (ADR-0117, ADR-0125)", () => {
  const FIFTEEN_BINDINGS = Array.from({ length: 15 }, (_, index) => `T=/v${index}`).join("; ");

  it("an opaque output is one more spelling, as literal path text is: the sixteenth tips the cap", () => {
    expect(verdict(`${FIFTEEN_BINDINGS}; T=a$(cat f); rm -rf $T`)).toBe("authority-path-write");
    expect(verdict(`${FIFTEEN_BINDINGS}; T=a; rm -rf $T`)).toBe("authority-path-write");
  });

  it.each(["é", "∗", "≡"])("a value holding %s adds no spelling, as no value that fails to splice does", (character) => {
    expect(verdict(`${FIFTEEN_BINDINGS}; T=a${character}; rm -rf $T`)).toBe("allow");
  });

  it("a spliced opaque output is judged where it is read, as the substitution it stands for", () => {
    expect(verdict("T=1$(cat f); rm -rf /audits/run-$T")).toBe("authority-path-write");
    expect(verdict("T=1∗; rm -rf /audits/run-$T")).toBe(verdict("T=1é; rm -rf /audits/run-$T"));
    expect(verdict("T=1≡; rm -rf /audits/run-$T")).toBe(verdict("T=1é; rm -rf /audits/run-$T"));
  });
});

/**
 * The #227 side note, on this guard: a `gh` call whose body is a quoted `cat`
 * heredoc (`--body "$(cat <<'EOF' … EOF)"`) was refused in any directory above
 * an authority root, because the body stood as the opaque `∗` and `gh` could
 * not be classified read-only with it. The read-only classifiers now see such
 * a known word as the static text it is — unless it starts with `-` and may be
 * an option — while every path judgment keeps the opaque output.
 */
describe("a known heredoc word is static to the read-only classifiers (loom#282)", () => {
  const inLoom = context({ cwd: LOOM });

  it.each([
    ["a gh comment naming the subagent dir", `gh issue comment 227 --body ${heredocWord("the /tmp/claude-subagents/x.active marker")}`],
    ["a gh PR body", `gh pr create --title t --body ${heredocWord("plain text")}`],
    ["a git grep with a known pattern", `git grep -n ${heredocWord("pattern")} -- machines`],
  ])("allows: %s", (_label, command) => {
    expect(verdict(command, inLoom)).toBe("allow");
  });

  it.each([
    ["a writer given a known word", `rm -rf ${heredocWord("x")}`],
    ["a known word that may be a gh option", `gh pr view 1 ${heredocWord("--web")}`],
    ["a shell running a known word", `bash -c ${heredocWord("rm -rf machines")}`],
  ])("refuses: %s", (_label, command) => {
    expect(verdict(command, inLoom)).toBe("authority-path-write");
  });
});

/**
 * loom#286 item 3: the line is cut once, on its opaque view, and a segment's
 * known view is its own span of the same walk's known view. A known word's
 * body is the output of one substitution, so no separator, quote or paren in it
 * cuts the line, as in bash. These are the forms the old second cut and its
 * alignment fallback existed for: each keeps its verdict, and a separator in a
 * body never merges or splits the segments around it.
 */
describe("a known word's body never cuts its line (loom#286 item 3)", () => {
  const inLoom = context({ cwd: LOOM });

  it.each([
    ["a body holding every separator", `gh issue comment 227 --body ${heredocWord("a; rm -rf machines && echo x | tee y & z\nrm -rf machines")}`],
    ["a body holding quotes, parens, a substitution and a comment", `gh pr create --title t --body ${heredocWord("(a) 'b' \"c\" $(rm -rf machines) `x` # y")}`],
    ["two known words, each in its own segment", `gh pr comment 1 --body ${heredocWord("x;y")} && gh issue comment 2 --body ${heredocWord("p|q")}`],
    ["a known pattern feeding a pipe", `git grep -n ${heredocWord("a|b")} -- machines | head -1`],
  ])("allows: %s", (_label, command) => {
    expect(verdict(command, inLoom)).toBe("allow");
  });

  it.each([
    ["a writer after a known word whose body holds `;`", `gh issue comment 1 --body ${heredocWord("x; y")} && rm -rf machines`],
    ["a writer piped to after a body holding `|`", `gh issue comment 1 --body ${heredocWord("x | y")} | tee machines/x`],
    ["a writer before a known word whose body holds `&&`", `rm -rf machines; gh issue comment 1 --body ${heredocWord("a && b")}`],
  ])("refuses: %s", (_label, command) => {
    expect(verdict(command, inLoom)).toBe("authority-path-write");
  });

  it("reads a segment's known words by position: an opaque output beside one stays opaque", () => {
    const beside = `gh issue comment $(cat n) --body ${heredocWord("x; y")}`;
    expect(verdict(`echo $(cat m); ${beside}`, inLoom)).toBe(verdict(beside, inLoom));
  });

  it("reads a typed glyph beside a known word as the literal character it is (ADR-0125)", () => {
    for (const glyph of ["∗", "≡"]) {
      expect(verdict(`gh issue comment ${glyph} --body ${heredocWord("x; y")}`, inLoom))
        .toBe(verdict(`gh issue comment é --body ${heredocWord("x; y")}`, inLoom));
    }
  });
});

describe("read-only awk and pgrep (loom#282)", () => {
  it.each([
    ["awk reading a protected file", "awk '{print $1}' /tmp/claude-subagents/x.active"],
    ["awk reading a run's ledger", `awk -F'"' '{t+=$2} END {print t}' ${R}/ledger.json`],
    ["pgrep naming a protected path", "pgrep -af /tmp/claude-subagents"],
    ["pidof", `pidof bun; cat ${R}/ledger.json`],
  ])("allows: %s", (_label, command) => {
    expect(verdict(command)).toBe("allow");
  });

  it.each([
    ["awk writing beside what it reads", `awk '{print > "/tmp/claude-subagents/x.active"}' /tmp/in`],
    ["awk running a program over a run", `awk 'BEGIN { system("rm x") }' ${R}/ledger.json`],
    ["gawk editing a run's file in place", `gawk -i inplace '{print}' ${R}/ledger.json`],
    ["awk from a program file over a run", `awk -f /tmp/p.awk ${R}/ledger.json`],
  ])("refuses: %s", (_label, command) => {
    expect(verdict(command)).toBe("authority-path-write");
  });
});

/**
 * ADR-0178: a Problem Report is recorded only from the bare command, which the
 * shell admits before it asks here. Whatever else runs the helper would print a
 * receipt that nothing records, so this walk refuses every call it finds.
 */
describe("a composed Problem Report is refused before it runs (ADR-0178)", () => {
  const CLI = `${LOOM}/engine/src/cli.ts`;
  const REPORT = `bun ${CLI} helper report-problem --task T1 --kind bug --file src/a.ts --statement 'x'`;
  const WITH_SCRIPT = (text: string): SubagentAuthorityContext => context({
    filesystem: { ...FAKE_FILESYSTEM, readScript: (path) => path === "/repo/report.sh" ? { kind: "text", text } : FAKE_FILESYSTEM.readScript(path) },
  });

  it.each([
    ["after a cd", `cd engine && ${REPORT}`],
    ["before another command", `${REPORT} && echo reported`],
    ["on a second line", `echo reporting\n${REPORT}`],
    ["in a pipe", `${REPORT} | cat`],
    ["with a redirect", `${REPORT} > /tmp/out.txt`],
    ["with its stderr joined", `${REPORT} 2>&1`],
    ["behind an environment prefix", `FOO=1 ${REPORT}`],
    ["behind env", `env FOO=1 ${REPORT}`],
    ["behind timeout", `timeout 10 ${REPORT}`],
    ["with a backtick in a double-quoted statement", `bun ${CLI} helper report-problem --task T1 --statement "the \`debit\` is wrong"`],
    ["with a substitution in its statement", `bun ${CLI} helper report-problem --task T1 --statement "$(cat notes.txt)"`],
    ["in the background", `${REPORT} &`],
    ["in a group", `(${REPORT})`],
    ["in a substitution", `echo "$(${REPORT})"`],
    ["in a loop", `for f in a b; do ${REPORT}; done`],
    ["through bash -c", `bash -c "bun ${CLI} helper report-problem --task T1"`],
    ["through eval", `eval "bun ${CLI} helper report-problem --task T1"`],
    ["fed to a shell", `bash <<'EOF'\n${REPORT}\nEOF`],
    ["through the loom command", "loom helper report-problem --task T1"],
    ["through Python", `python3 -c "import subprocess; subprocess.run(['bun', '${CLI}', 'helper', 'report-problem'])"`],
  ])("refuses it %s", (_label, command) => {
    expect(verdict(command)).toBe("composed-problem-report");
  });

  it("refuses it in a script a shell or an interpreter runs", () => {
    expect(verdict("bash /repo/report.sh", WITH_SCRIPT(`cd /repo\n${REPORT}\n`))).toBe("composed-problem-report");
  });

  it.each([
    ["echoing its name", "echo 'then run helper report-problem'"],
    ["echoing the whole command", `echo "${REPORT}"`],
    ["searching for it", `grep -rn "helper report-problem" docs`],
    ["reading the CLI's source for it", `grep -n report-problem ${CLI}`],
    ["committing a message about it", "git commit -m 'docs: helper report-problem'"],
    ["Python that only mentions it", "python3 -c \"print('helper report-problem')\""],
    ["another helper of the CLI", `cd engine && bun ${CLI} helper run-tests --files a.test.ts`],
  ])("allows %s", (_label, command) => {
    expect(verdict(command)).toBe("allow");
  });

  it("says that nothing would be recorded and how to write the call", () => {
    const text = renderSubagentAuthorityRefusal(refusalOf(`cd engine && ${REPORT}`), context());
    expect(text).toContain("this Problem Report would not be recorded");
    expect(text).toContain("Rule: composed-problem-report");
    expect(text).toContain("as the whole command, with the statement in single quotes (write an apostrophe as '\\'')");
    // Not the ending of an authority refusal, which tells the agent not to try again.
    expect(text).not.toContain("ADR-0067");
  });
});

/** ADR-0215: a Contract Revision changes what every Task is measured against, so it is the operator's to run. */
describe("no subagent runs a Contract Revision", () => {
  const CLI = `${LOOM}/engine/src/cli.ts`;
  const REVISE = `bun ${CLI} helper revise-contract --contract CT-1 --reason x --apply /tmp/fix.patch`;
  const WITH_SCRIPT = (text: string): SubagentAuthorityContext => context({
    filesystem: { ...FAKE_FILESYSTEM, readScript: (path) => path === "/repo/revise.sh" ? { kind: "text", text } : FAKE_FILESYSTEM.readScript(path) },
  });

  it.each([
    ["alone", REVISE],
    ["without a patch", `bun ${CLI} helper revise-contract --contract CT-1 --reason x`],
    ["after a cd", `cd engine && ${REVISE}`],
    ["with a quoted name", `bun ${CLI} helper 'revise-'contract --contract CT-1`],
    ["with a name only the shell knows, before a read-only word", `bun ${CLI} helper $(cat name) status`],
    ["behind env", `env FOO=1 ${REVISE}`],
    ["in a substitution", `echo "$(${REVISE})"`],
    ["through bash -c", `bash -c "${REVISE}"`],
    ["fed to a shell", `bash <<'EOF'\n${REVISE}\nEOF`],
    ["through the loom command", "loom helper revise-contract --contract CT-1"],
  ])("refuses it %s", (_label, command) => {
    expect(verdict(command)).toBe("parent-only-helper");
  });

  it("refuses it in a script, in interpreter code, and as a loaded module", () => {
    expect(verdict("bash /repo/revise.sh", WITH_SCRIPT(`cd /repo\n${REVISE}\n`))).toBe("parent-only-helper");
    expect(refusalOf(`python3 -c "import subprocess; subprocess.run(['bun', '${CLI}', 'helper', 'revise-contract'])"`))
      .toMatchObject({ rule: "interpreter-authority-code", reason: expect.stringContaining("the code invokes `helper revise-contract`") });
    expect(verdict(`bun -e "await import('${LOOM}/engine/src/handlers/helpers/revise-contract')"`)).toBe("interpreter-authority-code");
  });

  it.each([
    ["echoing its name", "echo 'then run helper revise-contract'"],
    ["searching for it", `grep -rn "helper revise-contract" docs`],
    ["committing a message about it", "git commit -m 'docs: helper revise-contract'"],
    ["another helper of the CLI", `bun ${CLI} helper run-tests --files a.test.ts`],
    ["a read-only operation with arguments only the shell knows", 'loom helper security-audit status --out "$A" "$B"'],
  ])("allows %s", (_label, command) => {
    expect(verdict(command)).toBe("allow");
  });

  it("says whose it is, and to return the result to the parent", () => {
    const text = renderSubagentAuthorityRefusal(refusalOf(REVISE), context());
    expect(text).toContain("Rule: parent-only-helper");
    expect(text).toContain("`helper revise-contract` is the operator's; only the parent session runs it.");
    expect(text).toContain("Return your result to the parent session");
  });

  it("names no protected path when a protected-path judgment meets it", () => {
    const { protectedDirectories: _protected, runs: _runs, ...bare } = context();
    expect(decideProtectedPathWrite(REVISE, bare, nonEmptyOf("/repo/src/ledger.ts"))).toEqual({ kind: "may-write", segment: REVISE, path: null });
  });
});

describe("decideProtectedPathWrite: the protected-path judgment as its own entry point (ADR-0127, architecture-tech-lead-3)", () => {
  const FILE = "/repo/src/ledger.ts";
  const PATHS = nonEmptyOf(FILE);
  /** The context the judgment reads: it supplies its own protected paths and no audit run. */
  const { protectedDirectories: _protected, runs: _runs, ...bare } = context();
  const judge = (command: string, paths: NonEmpty<string> = PATHS) => decideProtectedPathWrite(command, bare, paths);

  it.each([
    ["deleting the file", "rm src/ledger.ts"],
    ["moving it away", `mv ${FILE} /tmp/aside.ts`],
    ["copying it away, which the guard reads as a move of its bytes", `cp ${FILE} /tmp/aside.ts`],
    ["restoring it from Git", "git checkout -- src/ledger.ts"],
    ["redirecting into it", `echo x > ${FILE}`],
    ["deleting the directory above it", "rm -rf src"],
  ])("names the path %s may write", (_label, command) => {
    expect(judge(command)).toEqual({
      kind: "may-write",
      path: expect.stringContaining("src"),
      segment: expect.stringContaining(command.split(" ")[0] ?? ""),
    });
  });

  it.each([
    ["reading it", `cat ${FILE}`],
    ["diffing it", "git diff -- src"],
    ["a write outside the paths", "echo notes > /tmp/notes.txt"],
    ["deleting a sibling", "rm src/journal.ts"],
  ])("lets %s run", (_label, command) => {
    expect(judge(command)).toBeNull();
  });

  it("protects only the paths it is given: the audit runs and Loom directories of the context are not its concern", () => {
    expect(judge(`echo forged > ${R}/verdicts.json`)).toBeNull();
    expect(judge("rm /tmp/claude-subagents/x.active")).toBeNull();
  });

  it("fails closed on every other refusal the guard reaches, naming no path where the rule names none", () => {
    expect(judge("claude -p 'restore it'")).toEqual({ kind: "may-write", segment: "claude -p 'restore it'", path: null });
  });
});

/**
 * #378 and #315: the shell globs a whole word, never text inside one, and
 * runs a here-document as shell only when a shell reads it. A Javadoc `/**`
 * inside a quoted `sed` script, a `[^}]*` regex in `perl -ne` code, and a
 * Python here-document assigning `pi` or `claude` were refused as a glob over
 * `/tmp` or a nested harness. Each is read as what bash makes of it; every
 * real write onto a protected directory, in each of those forms, is still
 * refused. (`subagent-authority-code.property.test.ts` holds the same two
 * claims over generated code.)
 */
describe("text the shell never globs, and code it never runs as shell (#378, #315)", () => {

  it.each([
    ["a Javadoc opener in a quoted sed script", "sed -i '1i /** doc */' src/Foo.java"],
    ["a Javadoc opener in a sed substitution", "sed -i 's#^class#/** doc */\\nclass#' src/Foo.java"],
    ["a Javadoc opener in perl -pi code", "perl -pi -e 's#^class#/** doc */ class#' src/Foo.java"],
    ["a Javadoc here-document written to a file", "cat > src/Foo.java <<'EOF'\n/** Javadoc */\nclass Foo {}\nEOF"],
    ["a Javadoc opener in a commit message", 'git commit -m "docs: /** fix */"'],
    ["a negated class in perl -ne code", "perl -ne 'print if /[^}]*/' src/a.ts"],
    ["a negated class between two literals", "perl -0ne 'print if /a[^}]*b/' src/a.ts"],
    ["a sed delete pattern ending in $", "sed -i \"/^  ['output-read', false],$/d\" src/x.ts"],
    ["a glob inside a long option value", "mvn -q test -Dtest='Foo*' 2>&1 | tail -30"],
    ["a glob after = in an option", "tool --include=/** src"],
    ["Python printing a Javadoc opener", python('print("/** doc */")')],
    ["Python assigning pi", python("pi = 3.14159")],
    ["Python assigning claude", python("claude = make_client()")],
    ["Python dividing", python("ratio = total / count  # a / b")],
    ["node reading a template string", "node - <<'EOF'\nconst x = `${a}`;\nEOF"],
    ["Python with an unbalanced paren in a string", python('if x:\n    print("(unbalanced")')],
    ["a pipe of Python code", "cat <<'EOF' | python3\nprint(\"/** doc */\")\nEOF"],
  ])("allows: %s", (_name, command) => {
    expect(verdict(command)).toBe("allow");
  });

  it.each([
    ["a whole-word glob over the subagent dir", "rm -rf /tmp/claude-sub*"],
    ["a quoted whole word naming it", "rm -rf '/tmp/claude-subagents'"],
    ["a quoted whole-word glob, which a program may expand itself", "find / -path '/tmp/claude-sub*' -delete"],
    ["an option value naming it", "cp x --target-directory=/tmp/claude-subagents"],
    ["a substitution completing an option value", "cp x --target-directory=/$(echo tmp)/claude-subagents"],
    ["a fused redirect glob", "echo x >/tmp/claude-sub*/x"],
    ["Python removing it in a here-document", python("import shutil; shutil.rmtree('/tmp/claude-subagents')")],
    ["node removing a run's ledger", `node - <<'EOF'\nrequire('fs').rmSync('${R}/ledger.json')\nEOF`],
    ["Python removing it through python -c", "python3 -c \"import shutil; shutil.rmtree('/tmp/claude-subagents')\""],
    ["a here-string of Python removing it", "python3 <<< \"import shutil; shutil.rmtree('/tmp/claude-subagents')\""],
    ["a pipe of Python removing it", "echo \"import shutil; shutil.rmtree('/tmp/claude-subagents')\" | python3"],
    ["a shell here-document still run as shell", "bash <<'EOF'\nrm -rf /tmp/claude-subagents\nEOF"],
    ["a pipe from a here-document into a shell", "cat <<'EOF' | sh\nrm -rf /tmp/claude-subagents\nEOF"],
    // Embedded text is still a pattern to a program that expands it, at or inside a root.
    ["a pattern a program hands to a shell", 'watch "rm -rf /tmp/claude-sub*"'],
    ["a pattern flock runs through a shell", 'flock /tmp/l -c "rm -rf /tmp/claude-sub*/x"'],
    ["a pattern an interpreter expands itself", "python3 -c 'import glob,shutil; [shutil.rmtree(p) for p in glob.glob(\"/tmp/claude-sub*\")]'"],
    ["an ancestor pattern an interpreter expands itself", "python3 -c 'import glob,shutil; [shutil.rmtree(p) for p in glob.glob(\"/tm*\")]'"],
    // A part a word's unquoted metacharacter cuts off is a word of its own to the shell.
    ["a subshell's glob over an ancestor, its paren glued on", "(rm -rf /tm*)"],
    ["a subshell's glob over the subagent dir, its paren glued on", "(rm -rf /tmp/claude-sub*)"],
    // Whatever is fused before an output operator, its operand is written (`echo hi>f`).
    ["a redirect fused to the word before it", "echo hi>/tmp/claude-subagents/agent.active"],
    ["a glob redirect fused to the word before it", "echo hi>/tm*/claude-subagents/agent.active"],
    ["a named-fd redirect", "exec {fd}>/tmp/claude-subagents/agent.active"],
  ])("refuses: %s", (_name, command) => {
    expect(verdict(command)).toBe("authority-path-write");
  });

  it("reads an unquoted here-document's substitution output in the code as `python3 -c \"$(cmd)\"` reads it", () => {
    const fromTmp = context({ cwd: "/tmp" });
    expect(verdict("python3 -c \"$(cat f)\"", fromTmp)).toBe("authority-path-write");
    expect(verdict("python3 - <<EOF\n$(cat f)\nEOF", fromTmp)).toBe("authority-path-write");
    // Under a quoted delimiter the text is the code itself: Python never runs it as a substitution.
    expect(verdict("python3 - <<'EOF'\n$(cat f)\nEOF", fromTmp)).toBe("allow");
  });

  it("keeps an fd duplication a write of no file", () => {
    expect(verdict("echo hi>&2")).toBe("allow");
    expect(verdict("cmd x>&-")).toBe("allow");
  });

  it("refuses a Python here-document that invokes a writing helper operation, naming the interpreter that reads it", () => {
    expect(refusalOf(python("import subprocess\nsubprocess.run(['loom','helper','security-audit','submit'])"))).toEqual({
      rule: "interpreter-authority-code",
      segment: "python3 - <<'EOF'",
      reason: "the here-document python3 reads: the code invokes `helper security-audit submit`",
    });
  });

  it("allows a Python here-document that runs a read-only helper operation", () => {
    expect(verdict(python("import subprocess\nsubprocess.run(['loom','helper','security-audit','status'])"))).toBe("allow");
  });

  it("a here-document a shell and an interpreter both read is judged as shell", () => {
    expect(verdict("cat <<'EOF' | tee /dev/stderr | bash\nclaude -p hi\nEOF")).toBe("nested-harness");
  });

  it("finds a verify import in a Python here-document, as unresolved", () => {
    const found = securityAuditVerifyInvocations(
      python(`import os\nos.system('loom helper security-audit verify --out ${R} --from run.a')`),
      context(),
    );
    expect(found).toEqual([{ kind: "unresolved", segment: "python3 - <<'EOF'", reason: "the here-document python3 reads may import a verification run" }]);
  });

  it("protected-path judgment reads a Python here-document as code too (ADR-0127)", () => {
    const { protectedDirectories: _protected, runs: _runs, ...bare } = context();
    const paths = nonEmptyOf("/repo/src/ledger.ts");
    expect(decideProtectedPathWrite(python("pi = 3.14\nprint('/** doc */')"), bare, paths)).toBeNull();
    expect(decideProtectedPathWrite(python("import os; os.remove('/repo/src/ledger.ts')"), bare, paths))
      .toEqual({ kind: "may-write", segment: "python3 - <<'EOF'", path: "/repo/src/ledger.ts" });
  });
});

/**
 * loom#418: the shell globs no code, but a call such as `glob.glob` expands its
 * argument, so a pattern that matches only an ANCESTOR of a protected directory
 * deletes it as `rm -rf /t*` does. The argument of a known expanding call is
 * judged as the globbed word it is; every other `*` in code stays text.
 */
describe("a pattern a program's own call expands reaches as the shell's glob does (#418)", () => {
  const WRITE = "authority-path-write";

  it.each([
    ["/*", "allow", WRITE, WRITE],
    ["/t*", "allow", WRITE, WRITE],
    ["/tmp", WRITE, WRITE, WRITE],
    ["/tmp/*", WRITE, WRITE, WRITE],
    ["/tmp/claude-subagents", WRITE, WRITE, WRITE],
  ])("%s: a literal rmtree %s, glob and rmtree %s, the shell's rm %s", (target, literal, globbed, shell) => {
    expect(verdict(python(`import shutil\nshutil.rmtree('${target}')`))).toBe(literal);
    expect(verdict(python(`import glob, shutil\nfor p in glob.glob('${target}'): shutil.rmtree(p)`))).toBe(globbed);
    expect(verdict(`rm -rf ${target}`)).toBe(shell);
  });

  it.each([
    ["Python glob.iglob, -c", "python3 -c 'import glob,shutil; [shutil.rmtree(p) for p in glob.iglob(\"/t*\")]'"],
    ["Python's bare glob", python("from glob import glob\nfor p in glob('/t*'): rmtree(p)")],
    ["Python root_dir", python("for p in glob.glob('t*', root_dir='/'): rmtree('/' + p)")],
    ["Python after a chdir", python("os.chdir('/')\nfor p in glob.glob('t*'): rmtree(p)")],
    ["Python's `**`", python("for p in glob.glob('/**/x', recursive=True): rmtree(p)")],
    ["Path.glob", python("for p in Path('/').glob('t*'): rmtree(p)")],
    ["Path.rglob", "python3 -c \"from pathlib import Path; [rmtree(p) for p in Path('/').rglob('*')]\""],
    ["Path.glob, whose `*` matches a leading dot", python("for p in Path('/home/v').glob('*'): rmtree(p)")],
    ["a pattern held in a name", python("pat = '/t*'\nfor p in glob.glob(pat): rmtree(p)")],
    ["a brace pattern held in a name, in Node", heredoc("node -", "const p = '/{tmp,var}';\nglobSync(p).forEach(rm)")],
    ["a brace pattern held in a name, in Ruby", heredoc("ruby", "p = '/{tmp,var}'\nFileUtils.rm_rf(Dir[p])")],
    ["a pattern held in a name beside an ignore option", heredoc("node -", "const p = '/t*';\nglobSync(p, { ignore: '*.md' }).forEach(rm)")],
    ["a pattern held in a name beside a deep ignore option", heredoc("node -", "const p = '/t*';\nglobSync(p, { ignore: '**/node_modules/**' }).forEach(rm)")],
    ["a name in an array beside an ignored pattern", heredoc("node -", "const p = '/t*';\nfg([p, '!*.md']).then(rm)")],
    ["a name in an array beside a pattern", heredoc("node -", "const p = '/t*';\nglobSync([p, '*.md']).forEach(rm)")],
    ["a spread name in an array beside a pattern", heredoc("node -", "const ps = ['/t*'];\nfg([...ps, '!*.md']).then(rm)")],
    ["a name beside a pattern in Ruby's Dir[]", heredoc("ruby", "p = '/t*'\nFileUtils.rm_rf(Dir[p, \"*.md\"])")],
    ["a name in the array of Ruby's Dir.glob", heredoc("ruby", "p = '/t*'\nFileUtils.rm_rf(Dir.glob([p, \"*.md\"]))")],
    ["`.` as path object after a chdir", python("os.chdir('/')\nfor p in Path('.').glob('t*'): rmtree(p)")],
    ["an empty path object after a chdir", python("os.chdir('/')\nfor p in Path('').glob('t*'): rmtree(p)")],
    ["the working directory walked after a chdir, beside a path object", python("os.chdir('/')\nout = Path('/home/x/out')\nsrc = Path(os.getcwd())\nrm(src.rglob('*'))")],
    ["a walk of a directory the code changed to, however it is spelled", python("os.chdir('/')\nout = Path('/home/x/out')\nsrc = Path(here())\nrm(src.rglob('*'))")],
    ["a chdir to a name that holds the root", python("top = '/'\nos.chdir(top)\nrm(glob.glob('t*'))")],
    ["a chdir to a name that holds another ancestor", python("top = '/tmp'\nos.chdir(top)\nrm(glob.glob('claude-*'))")],
    ["a walk of a name that holds the root, beside a path object", python("top = '/'\nout = Path('/home/x/out')\nrm(Path(top).rglob('*'))")],
    ["a relative path object after a chdir to a path object", python("os.chdir(Path('/'))\nrm(Path('tmp').rglob('x'))")],
    ["a relative path object after a chdir", python("os.chdir('/')\nfor p in Path('tmp').rglob('x'): rmtree(p)")],
    ["Node fs.globSync, -e", "node -e 'fs.globSync(\"/t*\").forEach((p) => fs.rmSync(p, { recursive: true }))'"],
    ["Node fs.glob", heredoc("node -", "fs.glob('/t*', (e, found) => found.forEach(rm))")],
    ["Node fs.promises.glob", heredoc("node -", "for await (const p of fs.promises.glob('/t*')) rm(p)")],
    ["the glob package, with a cwd", heredoc("node -", "glob.sync('t*', { cwd: '/' }).forEach(rm)")],
    ["fast-glob", "node -e 'fg([\"/t*\"], { onlyFiles: false }).then(rm)'"],
    ["fast-glob's sync, a template literal", heredoc("node -", "fg.sync(`/t*`).forEach(rm)")],
    ["Node braces", "node -e 'globSync(\"/{tmp,var}\").forEach(rm)'"],
    ["Ruby Dir.glob, -e", "ruby -e 'Dir.glob(\"/t*\").each { |p| FileUtils.rm_rf(p) }'"],
    ["Ruby Dir.glob without parentheses", heredoc("ruby", "Dir.glob '/t*' do |p| FileUtils.rm_rf(p) end")],
    ["Ruby Dir[]", "ruby -e 'FileUtils.rm_rf(Dir[\"/t*\"])'"],
    ["PHP glob, -r", "php -r 'foreach (glob(\"/t*\") as $p) { remove($p); }'"],
    ["Perl glob, -e", "perl -MFile::Path -e 'rmtree($_) for glob(\"/t*\")'"],
    ["Perl glob without parentheses", heredoc("perl", "rmtree($_) for glob '/t*';")],
    ["Perl's angle glob", "perl -MFile::Path -e 'rmtree($_) for </t*>'"],
    ["a here-string", "python3 <<< \"[rmtree(p) for p in glob.glob('/t*')]\""],
    ["a pipe", "echo \"[rmtree(p) for p in glob.glob('/t*')]\" | python3"],
  ])("refuses: %s", (_name, command) => {
    const dotted = context({ protectedDirectories: ["/tmp/claude-subagents", "/home/v/.claude/session-env"] });
    expect(verdict(command, dotted)).toBe(WRITE);
  });

  it.each([
    ["a recursive pattern under the working directory", python("print(glob.glob('src/**/*.ts', recursive=True))")],
    ["a `/` that separates, beside a pattern of files here", python("print([p.split('/')[-1] for p in glob.glob('*')])")],
    ["a `/` that separates, beside a walk of a name", python("root = Path('src')\nprint(['/'.join(p.parts) for p in root.rglob('*.ts')])")],
    ["a pattern of files here", "python3 -c 'import glob; print(glob.glob(\"*.json\"))'"],
    ["Path.rglob under the working directory", python("print(list(Path('src').rglob('*.ts')))")],
    ["globSync with a cwd", "node -e 'console.log(globSync(\"**/*.ts\", { cwd: \"src\" }))'"],
    ["a rooted pattern that matches no ancestor", python("print(glob.glob('/usr/lib/*.so'))")],
    ["a Javadoc opener beside an expanding call", python("# /** doc */\nprint('/**')\nprint(glob.glob('*.java'))")],
    ["a Javadoc comment beside a call of a name", heredoc("node -", "/** doc */\nconst p = 'src/*.ts';\nglobSync(p)")],
    ["a regex literal holding `/*`", heredoc("node -", "const r = /\\/*x[^}]*/;\nglobSync('*.ts')")],
    ["an expander's name in a string", python("print('glob.glob', '/*')")],
    ["an expander's name in a comment", python("# glob.glob is slow\nprint('/*')")],
    ["a pattern under a directory known at runtime", python("print(glob.glob(d + '/*'))")],
  ])("allows: %s", (_name, command) => {
    expect(verdict(command)).toBe("allow");
  });

  describe("a wildcard matches a leading dot where the call's library does", () => {
    const dottedRun = context({ runs: { kind: "known", directories: ["/repo/.claude/reviews/run-1"] } });

    it.each([
      ["a recursive Python pattern", python("print(glob.glob('**/*.ts', recursive=True))")],
      ["everything here", python("print(glob.glob('*'))")],
      ["Node globSync", "node -e 'console.log(globSync(\"**/*.ts\"))'"],
      ["Ruby Dir[]", "ruby -e 'puts Dir[\"*\"]'"],
      ["another dot directory under `**`", python("print(glob.glob('**/.github/*.yml', recursive=True))")],
      ["a pattern held in a name", python("pat = '*'\nprint(glob.glob(pat))")],
      ["many directories, each read", python(`print(glob.glob('*.c', x=[${Array.from({ length: 40 }, (_, index) => `'d${index}'`).join(", ")}]))`)],
      ["a brace literal beside a computed call", "node -e 'const s = \"{a,b}\"; console.log(globSync(p), s)'"],
    ])("allows: %s", (_name, command) => {
      expect(verdict(command, dottedRun)).toBe("allow");
    });

    it.each([
      ["Path.glob", python("rm(Path('/repo').glob('*'))")],
      ["a path object held in a name", python("root = Path('/repo')\nrm(root.glob('*'))")],
      ["include_hidden", python("rm(glob.glob('*', include_hidden=True))")],
      ["dot: true", "node -e 'rm(globSync(\"*\", {dot: true}))'"],
      ["FNM_DOTMATCH", "ruby -e 'rm(Dir.glob(\"*\", File::FNM_DOTMATCH))'"],
      ["a pattern inside the dot directory", python("rm(glob.glob('.claude/*'))")],
      ["a pattern that starts with a dot", python("rm(glob.glob('.c*'))")],
      ["`**` before the dot directory", python("rm(glob.glob('**/.claude/*', recursive=True))")],
      ["the same in Node", "node -e 'rm(globSync(\"**/.claude/*\"))'"],
      ["`**` before a dot wildcard", "node -e 'rm(globSync(\"**/.*\"))'"],
      ["`**` before a group naming it", "node -e 'rm(globSync(\"**/{src,.claude}/*\"))'"],
      ["more directories than are read", python(`rm(glob.glob('.c*', x=[${Array.from({ length: 70 }, (_, index) => `'d${index}'`).join(", ")}]))`)],
      ["`**` from above the repository", python("rm(glob.glob('/**/.claude/*', recursive=True))")],
    ])("refuses: %s", (_name, command) => {
      expect(verdict(command, dottedRun)).toBe(WRITE);
    });
  });

  it("names the pattern the call expands in the refusal", () => {
    expect(refusalOf(python("for p in glob.glob('/t*'): rmtree(p)"))).toEqual({
      rule: "authority-path-write", segment: "python3 - <<'EOF'", path: "/t*",
    });
  });

  it("expands a relative pattern in every directory the segment may run in", () => {
    const command = "python3 -c 'import glob; rm(glob.glob(\"t*\"))'";
    expect(verdict(command)).toBe("allow");
    expect(verdict(`cd / && ${command}`)).toBe(WRITE);
  });

  it("walks a literal path object alone, where a checkout holds a protected directory", () => {
    const inLoom = context({ cwd: LOOM });
    expect(verdict(python("print(list(Path('engine').rglob('*.ts')))"), inLoom)).toBe("allow");
    expect(verdict(python("print(list(Path('.').rglob('*.ts')))"), inLoom)).toBe(WRITE);
    expect(verdict(python("root = Path('engine')\nprint(list(root.rglob('*.ts')))"), inLoom)).toBe("allow");
    expect(verdict(python("out = Path('/home/x/out')\nsrc = Path(os.getcwd())\nrm(src.rglob('*'))"), inLoom)).toBe(WRITE);
  });

  it("ignores a glob in the text of a script FILE, as before", () => {
    const reading = (text: string): SubagentAuthorityContext => context({ filesystem: { ...FAKE_FILESYSTEM, readScript: () => ({ kind: "text", text }) } });
    expect(verdict("python3 < /repo/clean.py", reading("rm(glob.glob('/t*'))\n"))).toBe("allow");
    expect(verdict("python3 < /repo/clean.py", reading("rm('/tmp/claude-subagents')\n"))).toBe(WRITE);
  });
});
