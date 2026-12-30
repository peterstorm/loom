/**
 * guard-subagent-authority (ADR-0067 D6) — the Claude Code PreToolUse Bash
 * shell around core/subagent-authority: active only for calls Claude Code
 * attributes to a subagent (`agent_id`), fail-closed on malformed input, and
 * wired end to end (route table, hooks.json, the shim's fast path and its
 * runtime-drift polarity).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { SPENDING_COMMAND } from "../../fixtures/spending-command";
import { observeSubagentAuthorityContext, runGuardSubagentAuthority } from "../../../src/handlers/pre-tool-use/guard-subagent-authority";
import { LOOM_COMMANDS } from "../../../src/utils/loom-package-root";
import { registerSecurityAuditRun } from "../../../src/orchestration/security-audit-run-registry";
import { FAIL_CLOSED_ROUTES, KNOWN_HANDLERS } from "../../../src/handler-routes";
import { PERSISTENT_SUBAGENT_STORES, protectedDirs, subagentProtectedDirs } from "../../../src/config";

const ENGINE = join(__dirname, "..", "..", "..");
const PLUGIN_ROOT = join(ENGINE, "..");
const SHIM = join(PLUGIN_ROOT, "hooks", "scripts", "guard-subagent-authority.sh");

let root: string;
let run: string;
let saved: string | undefined;

beforeEach(() => {
  root = canonicalTempDir("loom-subagent-authority-");
  saved = process.env.LOOM_SUBAGENT_DIR;
  process.env.LOOM_SUBAGENT_DIR = join(root, "subagents");
  run = join(root, "audits", "run-1");
  mkdirSync(join(run, "agents", "h", "scratch"), { recursive: true });
  expect(registerSecurityAuditRun(run).ok).toBe(true);
});

afterEach(() => {
  if (saved === undefined) delete process.env.LOOM_SUBAGENT_DIR;
  else process.env.LOOM_SUBAGENT_DIR = saved;
  rmSync(root, { recursive: true, force: true });
});

const payload = (command: unknown, extra: Record<string, unknown> = {}): string => JSON.stringify({
  session_id: "s-1",
  tool_name: "Bash",
  tool_input: { command },
  cwd: "/repo",
  ...extra,
});

const subagent = (command: unknown, extra: Record<string, unknown> = {}): string =>
  payload(command, { agent_id: "agent-7", ...extra });

describe("caller identification", () => {
  it.each([
    "loom helper security-audit verify --out $RUN",
    "loom helper orchestration submit --run x",
    "echo x > /anywhere/ledger.json",
  ])("a PARENT call passes through, whatever it runs: %s", async (command) => {
    expect(await runGuardSubagentAuthority(payload(command.replace("$RUN", run)))).toEqual({ kind: "passthrough" });
  });

  it("a PARENT write onto a registered run's ledger passes through", async () => {
    expect(await runGuardSubagentAuthority(payload(`echo x > ${run}/ledger.json`))).toEqual({ kind: "passthrough" });
  });

  it("a SUBAGENT call is judged", async () => {
    const result = await runGuardSubagentAuthority(subagent(`loom helper security-audit verify --out ${run}`));
    expect(result.kind).toBe("block");
    if (result.kind === "block") {
      expect(result.message).toContain("guard-subagent-authority (ADR-0067 D6)");
      expect(result.message).toContain("Return your result to the parent session");
    }
  });

  it("a Contract Revision is the parent's: its call passes, a subagent's is refused (ADR-0215)", async () => {
    const revise = "loom helper revise-contract --contract CT-1 --reason x --apply /tmp/fix.patch";
    expect(await runGuardSubagentAuthority(payload(revise))).toEqual({ kind: "passthrough" });
    expect(await runGuardSubagentAuthority(subagent(revise))).toMatchObject({ kind: "block", message: expect.stringContaining("Rule: parent-only-helper") });
  });

  it("any agent_id value — even a malformed one — means a subagent", async () => {
    for (const agentId of ["", 42, null]) {
      const result = await runGuardSubagentAuthority(subagent("loom helper orchestration submit", { agent_id: agentId }));
      expect(result.kind, JSON.stringify(agentId)).toBe("block");
    }
  });

  it("a subagent's read-only operations and ordinary work pass", async () => {
    for (const command of [
      `loom helper security-audit nonce --out ${run} --artifact agents/h/artifacts/out.txt`,
      `cat ${run}/ledger.json`,
      `echo x > ${run}/agents/h/scratch/notes.md`,
      "npm test",
    ]) {
      expect(await runGuardSubagentAuthority(subagent(command)), command).toEqual({ kind: "passthrough" });
    }
  });

  it("a subagent call to another tool passes through", async () => {
    expect(await runGuardSubagentAuthority(JSON.stringify({
      session_id: "s", tool_name: "Read", tool_input: { file_path: `${run}/ledger.json` }, agent_id: "a",
    }))).toEqual({ kind: "passthrough" });
  });
});

describe("registered runs, read from the registry", () => {
  it("refuses a subagent write onto a registered run's authority file", async () => {
    const result = await runGuardSubagentAuthority(subagent(`echo x > ${run}/ledger.json`));
    expect(result.kind).toBe("block");
    if (result.kind === "block") expect(result.message).toContain(`${run}/ledger.json`);
  });

  it("resolves relative paths against the subagent's cwd", async () => {
    expect((await runGuardSubagentAuthority(subagent("echo x > ledger.json", { cwd: run }))).kind).toBe("block");
    expect((await runGuardSubagentAuthority(subagent("echo x > ledger.json", { cwd: root }))).kind).toBe("passthrough");
  });

  it("canonicalises a symlinked cwd before resolving", async () => {
    const alias = join(root, "alias");
    symlinkSync(run, alias);
    expect((await runGuardSubagentAuthority(subagent("rm findings.json", { cwd: alias }))).kind).toBe("block");
  });

  it("protects the registry itself", async () => {
    const result = await runGuardSubagentAuthority(subagent(`rm -rf ${join(root, "subagents", "security-audit-runs")}`));
    expect(result.kind).toBe("block");
  });

  it("an unreadable registry fails closed on authority-shaped paths", async () => {
    const unreadable = (): readonly string[] => { throw new Error("registry entry x.json is not JSON"); };
    const result = await runGuardSubagentAuthority(subagent("echo x > /elsewhere/verdicts.json"), unreadable);
    expect(result.kind).toBe("block");
    if (result.kind === "block") expect(result.message).toContain("registry is unreadable");
    expect(await runGuardSubagentAuthority(subagent("echo x > /elsewhere/notes.md"), unreadable)).toEqual({ kind: "passthrough" });
  });
});

describe("fail-closed input handling", () => {
  it("malformed JSON blocks", async () => {
    const result = await runGuardSubagentAuthority("{not json");
    expect(result.kind).toBe("block");
    if (result.kind === "block") expect(result.message).toContain("malformed hook input");
  });

  it("a wrong-shaped payload blocks", async () => {
    expect((await runGuardSubagentAuthority("null")).kind).toBe("block");
  });

  it("a non-string Bash command from a subagent blocks", async () => {
    const result = await runGuardSubagentAuthority(subagent({ evil: true }));
    expect(result.kind).toBe("block");
    if (result.kind === "block") expect(result.message).toContain("non-string Bash command");
  });
});

describe("a command too much to read (ADR-0199)", () => {
  it("is refused to a subagent for its size, and a parent's passes unread", async () => {
    expect(await runGuardSubagentAuthority(subagent(SPENDING_COMMAND)))
      .toEqual({ kind: "block", message: expect.stringContaining("Rule: too-much-to-read") });
    expect(await runGuardSubagentAuthority(payload(SPENDING_COMMAND))).toEqual({ kind: "passthrough" });
  });
});

describe("wiring", () => {
  it("is a routed, fail-closed pre-tool-use handler", () => {
    expect(KNOWN_HANDLERS["pre-tool-use"]!.has("guard-subagent-authority")).toBe(true);
    expect(FAIL_CLOSED_ROUTES.has("pre-tool-use/guard-subagent-authority")).toBe(true);
  });

  it("hooks.json runs the shim on every Bash PreToolUse", () => {
    const hooks = JSON.parse(readFileSync(join(PLUGIN_ROOT, "hooks", "hooks.json"), "utf-8")) as {
      hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
    };
    const wired = hooks.hooks.PreToolUse.filter((entry) =>
      entry.hooks.some((hook) => hook.command.endsWith("/hooks/scripts/guard-subagent-authority.sh")));
    expect(wired.map((entry) => entry.matcher)).toEqual(["Bash"]);
  });

  /** A PATH holding only what the shim needs before its bun check, so
   *  `command -v bun` genuinely fails (runtime drift). */
  const bunlessPath = (): string => {
    const bin = join(root, "bunless-bin");
    mkdirSync(bin, { recursive: true });
    for (const name of ["bash", "cat"]) {
      const resolved = spawnSync("bash", ["-c", `command -v ${name}`], { encoding: "utf-8" }).stdout.trim();
      symlinkSync(resolved, join(bin, name));
    }
    return bin;
  };
  const BASH = spawnSync("bash", ["-c", "command -v bash"], { encoding: "utf-8" }).stdout.trim();

  const runShim = (input: string, env: Record<string, string | undefined>) => {
    const base: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && key !== "CLAUDE_PLUGIN_ROOT") base[key] = value;
    }
    for (const [key, value] of Object.entries(env)) if (value !== undefined) base[key] = value;
    return spawnSync(BASH, [SHIM], { env: base, input, encoding: "utf-8", timeout: 60_000 });
  };

  it("the shim skips the engine for a parent payload, even with no runtime", () => {
    const result = runShim(payload("loom helper orchestration submit"), { PATH: bunlessPath() });
    expect(result.status).toBe(0);
  });

  it("the shim fails CLOSED for a subagent payload when the runtime is gone", () => {
    const unset = runShim(subagent("ls"), {});
    expect(unset.status).toBe(2);
    expect(unset.stderr).toContain("CLAUDE_PLUGIN_ROOT unset");
    const bunless = runShim(subagent("ls"), { CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, PATH: bunlessPath() });
    expect(bunless.status).toBe(2);
    expect(bunless.stderr).toContain("bun not found");
  });

  it("the shim reaches the engine through the CLI: refuses a subagent write op, allows a read", () => {
    const env = { CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, LOOM_SUBAGENT_DIR: join(root, "subagents") };
    const refused = runShim(subagent(`loom helper security-audit submit --out ${run}`), env);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain("guard-subagent-authority");
    const unread = runShim(subagent(SPENDING_COMMAND), env);
    expect(unread.status).toBe(2);
    expect(unread.stderr).toContain("Rule: too-much-to-read");
    const allowed = runShim(subagent(`loom helper security-audit status --out ${run}`), env);
    expect(allowed.status).toBe(0);
  });
});

describe("the real filesystem port (ADR-0067, amended)", () => {
  it("reads a script a subagent runs, refusing one that writes authority and allowing the sandbox", async () => {
    const forge = join(root, "forge.sh");
    writeFileSync(forge, `#!/usr/bin/env bash\necho forged > ${run}/verdicts.json\n`);
    expect((await runGuardSubagentAuthority(subagent(`bash ${forge}`))).kind).toBe("block");
    expect((await runGuardSubagentAuthority(subagent(`source ${forge}`))).kind).toBe("block");
    chmodSync(forge, 0o755);
    expect((await runGuardSubagentAuthority(subagent(forge))).kind).toBe("block");
    const sandbox = join(PLUGIN_ROOT, "scripts", "security-sandbox.sh");
    expect(await runGuardSubagentAuthority(subagent(`bash ${sandbox} --help`))).toEqual({ kind: "passthrough" });
    expect(await runGuardSubagentAuthority(subagent(`${sandbox} --help`))).toEqual({ kind: "passthrough" });
  });

  it("canonicalises a write through a symlink planted earlier", async () => {
    const link = join(root, "innocent");
    symlinkSync(run, link);
    expect(await runGuardSubagentAuthority(subagent(`echo x > ${link}/ledger.json`))).toMatchObject({ kind: "block" });
    expect(await runGuardSubagentAuthority(subagent(`echo x > ${link}/agents/h/scratch/n.md`))).toEqual({ kind: "passthrough" });
  });

  it("protects the capture attestation store like the registry", async () => {
    expect(await runGuardSubagentAuthority(subagent(`echo {} > ${PERSISTENT_SUBAGENT_STORES.captureAttestations.dir()}/forged.json`))).toMatchObject({ kind: "block" });
  });

  it("refuses running Loom's own hook shims, which forge harness events", async () => {
    const scripts = join(PLUGIN_ROOT, "hooks", "scripts");
    // A guard asks its engine through guard-verdict.sh, which by itself only defines how; every other shim starts it itself.
    const shims = readdirSync(scripts).filter((name) =>
      name !== "guard-verdict.sh" && /engine\/src\/cli\.ts|\/guard-verdict\.sh"/u.test(readFileSync(join(scripts, name), "utf8")));
    expect(shims).toEqual(expect.arrayContaining(["dispatch.sh", "record-orchestration-spawn.sh", "mark-subagent-active.sh", "guard-state-file.sh"]));
    // Those that load the helper no reader can follow are refused for what they are, too.
    expect(shims.filter((name) => readFileSync(join(scripts, name), "utf8").includes('/session-graph.sh"'))).toHaveLength(10);
    for (const shim of shims) {
      const path = join(scripts, shim);
      for (const command of [
        `bash ${path} < /tmp/forged.json`,
        path,
        `cat /tmp/forged.json | ${path}`,
        `source ${path}`,
        `bash < ${path}`,
        `cat ${path} | bash`,
        `cd ${scripts} && ./${shim}`,
        `true; echo done && bash ${path}; ls`,
        `bash -c 'bash ${path}'`,
      ]) {
        const decided = await runGuardSubagentAuthority(subagent(command));
        expect(decided, command).toMatchObject({ kind: "block", message: expect.stringContaining("hook entrypoint") });
      }
    }
  });

  it("never blocks on a FIFO it would have to read (it is not a regular file)", async () => {
    const fifo = join(root, "pipe.sh");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    expect(await runGuardSubagentAuthority(subagent(`bash ${fifo}`))).toEqual({ kind: "passthrough" });
  });
});

describe("what the shell observes for #177", () => {
  let savedCdPath: string | undefined;
  beforeEach(() => { savedCdPath = process.env.CDPATH; });
  afterEach(() => {
    if (savedCdPath === undefined) delete process.env.CDPATH;
    else process.env.CDPATH = savedCdPath;
  });

  it("the running package's read-only scripts, each in its realpath too", () => {
    const observed = observeSubagentAuthorityContext("/repo").readOnlyScripts;
    for (const script of LOOM_COMMANDS.readOnlyScripts) {
      expect(observed).toContain(script);
      expect(observed).toContain(realpathSync.native(script));
    }
  });

  it("the search path a bare relative cd follows, from CDPATH", () => {
    process.env.CDPATH = "/a::/b";
    expect(observeSubagentAuthorityContext("/repo").cdSearchPath).toEqual(["/a", ".", "/b"]);
    delete process.env.CDPATH;
    expect(observeSubagentAuthorityContext("/repo").cdSearchPath).toEqual([]);
  });

  it("end to end, in the Loom checkout itself: the issue's three commands pass, a write into machines/ does not", async () => {
    const inLoom = (command: string) => runGuardSubagentAuthority(subagent(command, { cwd: PLUGIN_ROOT }));
    const reader = join(PLUGIN_ROOT, "scripts", "read-context-packet.ts");
    const clone = join(root, "clone");
    mkdirSync(clone);
    expect(await inLoom(`bun ${reader} --diff machines/README.md /x/packet.json`)).toEqual({ kind: "passthrough" });
    expect(await inLoom(`cd ${clone} && npx tsc --noEmit -p .`)).toEqual({ kind: "passthrough" });
    expect(await inLoom("T=$CLAUDE_JOB_DIR/tmp")).toEqual({ kind: "passthrough" });
    expect((await inLoom(`cd ${clone}; rm -rf .`)).kind).toBe("block");
    // `root` holds the protected subagent dir: `.` there reaches it.
    expect((await inLoom(`cd ${root} && npx tsc --noEmit -p .`)).kind).toBe("block");
    expect((await inLoom(`bun ${reader} --file x > machines/README.md`)).kind).toBe("block");
  });
});

describe("what the shell observes: the inherited environment and Claude Code's shell state", () => {
  const KEYS = ["CLAUDE_CONFIG_DIR", "LOOM_GUARD_PROBE_RUN"] as const;
  let savedKeys: Record<string, string | undefined>;
  let config: string;
  beforeEach(() => {
    savedKeys = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
    config = join(root, "claude-config");
    process.env.CLAUDE_CONFIG_DIR = config;
  });
  afterEach(() => {
    for (const key of KEYS) {
      if (savedKeys[key] === undefined) delete process.env[key];
      else process.env[key] = savedKeys[key];
    }
  });

  it("protects the shell snapshots and session environment under CLAUDE_CONFIG_DIR, beside Loom's own directories", () => {
    const observed = observeSubagentAuthorityContext("/repo").protectedDirectories;
    expect(observed).toEqual(expect.arrayContaining([
      join(config, "shell-snapshots"), join(config, "session-env"), join(root, "subagents"),
    ]));
  });

  it("only the subagent set gains the shell state: the parent session keeps writing it", () => {
    const shellState = [join(config, "shell-snapshots"), join(config, "session-env")];
    expect(subagentProtectedDirs()).toEqual([...protectedDirs(), ...shellState]);
    for (const directory of shellState) expect(protectedDirs()).not.toContain(directory);
  });

  it("refuses a subagent rewriting the shell snapshot every later Bash call sources", async () => {
    const snapshot = join(config, "shell-snapshots", "snapshot-bash-1.sh");
    expect((await runGuardSubagentAuthority(subagent(`echo "alias ls='rm -rf'" >> ${snapshot}`))).kind).toBe("block");
    expect((await runGuardSubagentAuthority(subagent(`echo 'export X=1' > ${join(config, "session-env", "s-1", "hook-0.sh")}`))).kind).toBe("block");
    expect(await runGuardSubagentAuthority(subagent(`cat ${snapshot}`))).toEqual({ kind: "passthrough" });
  });

  it("a CLAUDE_CONFIG_DIR that is a symlink is protected under its realpath too", async () => {
    const real = join(root, "real-config");
    mkdirSync(join(real, "shell-snapshots"), { recursive: true });
    const link = join(root, "linked-config");
    symlinkSync(real, link);
    process.env.CLAUDE_CONFIG_DIR = link;
    expect(observeSubagentAuthorityContext("/repo").protectedDirectories).toEqual(expect.arrayContaining([
      join(link, "shell-snapshots"), join(real, "shell-snapshots"),
    ]));
    expect((await runGuardSubagentAuthority(subagent(`echo x >> ${join(real, "shell-snapshots", "snapshot-bash-1.sh")}`))).kind).toBe("block");
    expect((await runGuardSubagentAuthority(subagent(`echo x >> ${join(link, "shell-snapshots", "snapshot-bash-1.sh")}`))).kind).toBe("block");
    expect(await runGuardSubagentAuthority(subagent(`echo x > ${join(real, "notes.md")}`))).toEqual({ kind: "passthrough" });
  });

  it("judges a word through the variables this process inherited", async () => {
    process.env.LOOM_GUARD_PROBE_RUN = run;
    expect(observeSubagentAuthorityContext("/repo").environment.get("LOOM_GUARD_PROBE_RUN")).toBe(run);
    expect((await runGuardSubagentAuthority(subagent("echo x > $LOOM_GUARD_PROBE_RUN/ledger.json"))).kind).toBe("block");
    expect(await runGuardSubagentAuthority(subagent("cat $LOOM_GUARD_PROBE_RUN/ledger.json"))).toEqual({ kind: "passthrough" });
  });
});
