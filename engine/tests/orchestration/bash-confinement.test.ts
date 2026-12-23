/**
 * Confined Bash over a real worktree and, where the machine has one, the real
 * sandbox: the shell is started the way each harness starts it.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { confinePiBash } from "../../../pi/bash-confinement";
import { linkedWorktreeAt, recordAttempt } from "../../src/attempt-record";
import { CONFINEMENT_FILE } from "../../src/core/bash-confinement";
import { quoteShellArgument } from "../../src/core/shell-quoting";
import { confineBash, findSandbox, sandboxCandidates, unconfinedNotice } from "../../src/orchestration/bash-confinement";
import { resolveCanonicalGitRepositoryRoot } from "../../src/utils/workspace-digest";
import { attemptNamed } from "../fixtures/attempt-code-root";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { committedRepository, git, gitResult, write } from "../fixtures/git-repository";

const PLUGIN_ROOT = resolve(import.meta.dirname, "../../..");
const SCRIPT = join(PLUGIN_ROOT, "hooks", "scripts", "confine-bash.sh");
const SESSION_SCRIPT = join(PLUGIN_ROOT, "hooks", "scripts", "confine-bash-session.sh");
const sandbox = findSandbox();

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporary(prefix: string): string {
  const directory = canonicalTempDir(prefix);
  roots.push(directory);
  return directory;
}

/** A main tree with an attempt's worktree, laid out as a harness does; its path holds what a careless quoting breaks on. */
function attempt(harness: ".claude" | ".pi" = ".claude") {
  const directory = join(temporary("loom-confine-"), "it's a $HOME");
  mkdirSync(directory);
  committedRepository(directory, { ".gitignore": ".claude/\n.pi/\n", "a.ts": "v1\n" });
  const main = resolveCanonicalGitRepositoryRoot(directory);
  if (!main.ok) throw new Error("not a repository");
  const worktree = join(main.value, harness, "worktrees", "agent-1");
  git(main.value, ["worktree", "add", "--quiet", "--detach", worktree]);
  recordAttempt(worktree, attemptNamed("a"));
  const admin = linkedWorktreeAt(worktree)!.admin;
  return { main: main.value, worktree, admin, file: join(admin, CONFINEMENT_FILE) };
}

type Run = Readonly<{ status: number | null; stdout: string; stderr: string }>;

/** As Claude Code runs a command: the shell first sources the session's environment file. */
const inClaudeCode = (cwd: string, command: string): Run =>
  spawnSync("bash", ["-c", `. '${SCRIPT}' && eval '${command.replaceAll("'", "'\\''")}'`], { cwd, encoding: "utf8" });

/** As a Pi subagent runs one: with the environment its extension set up. */
function inPi(cwd: string, command: string, base: NodeJS.ProcessEnv = {}): Run {
  const env: NodeJS.ProcessEnv = { ...process.env, ...base };
  confinePiBash(env, PLUGIN_ROOT, cwd);
  return spawnSync("bash", ["-c", command], { cwd, encoding: "utf8", env });
}

const HARNESSES = [["Claude Code", ".claude", inClaudeCode], ["Pi", ".pi", inPi]] as const;

describe.skipIf(!sandbox.ok).each(HARNESSES)("a command in a confined worktree, run by %s", (_name, harness, run) => {
  const confined = () => {
    const made = attempt(harness);
    expect(confineBash(made.main, made.worktree)).toEqual({ ok: true, value: null });
    return made;
  };

  it("cannot change the main tree or the shared Git directory, however the write is spelled", () => {
    const { main, worktree } = confined();
    for (const command of ["echo x > ../../../a.ts", "node -e 'require(\"fs\").writeFileSync(\"../../../new.ts\", \"x\")'", "rm ../../../a.ts", "git update-ref refs/heads/planted HEAD", "echo x > ../../../.git/hooks/post-checkout"]) {
      expect(run(worktree, command).status, command).not.toBe(0);
    }
    expect(readFileSync(join(main, "a.ts"), "utf8")).toBe("v1\n");
    expect(existsSync(join(main, "new.ts"))).toBe(false);
    expect(existsSync(join(main, ".git", "hooks", "post-checkout"))).toBe(false);
    expect(gitResult(main, ["for-each-ref", "refs/heads/planted"]).stdout).toBe("");
  });

  it("writes its own worktree and the temporary directory, restores a file, and makes a worktree of its own", () => {
    const { worktree } = confined();
    const elsewhere = temporary("loom-confine-out-");
    write(worktree, "a.ts", "v2\n");
    expect(run(worktree, `echo own > own.ts && git status --short && git restore a.ts && cat a.ts && echo t > '${elsewhere}/t' && git worktree add --quiet --detach '${elsewhere}/copy' && git worktree remove '${elsewhere}/copy'`)).toMatchObject({ status: 0, stdout: " M a.ts\n?? own.ts\nv1\n" });
    expect(readFileSync(join(elsewhere, "t"), "utf8")).toBe("t\n");
  });

  it("cannot say its worktree is another attempt's, or lift its own limits", () => {
    const { worktree, admin, file } = confined();
    const before = readFileSync(file, "utf8");
    for (const target of [".git", join(admin, "loom-attempt"), join(admin, "gitdir"), join(admin, "commondir"), file]) {
      expect(run(worktree, `echo x > ${quoteShellArgument(target)}`).status, target).not.toBe(0);
      expect(run(worktree, `rm -f ${quoteShellArgument(target)}`).status, target).not.toBe(0);
    }
    // Moved away, either directory could be replaced by one that says something else.
    for (const directory of [admin, worktree]) {
      expect(run(worktree, `mv ${quoteShellArgument(directory)} ${quoteShellArgument(`${directory}-moved`)}`).status, directory).not.toBe(0);
    }
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("keeps the command's own words, output and exit status, from a directory below the root too", () => {
    const { worktree } = confined();
    mkdirSync(join(worktree, "src"));
    expect(run(join(worktree, "src"), `printf '%s|' "a 'b' \\$c" "$LOOM_CONFINED"; echo e >&2; exit 7`)).toMatchObject({ status: 7, stdout: "a 'b' $c|1|", stderr: "e\n" });
  });
});

describe("the script every shell sources", () => {
  it("leaves a command alone in the main tree, in a worktree without limits, and outside Git", () => {
    const { main, worktree } = attempt();
    for (const cwd of [main, worktree, temporary("loom-confine-none-")]) {
      expect(inClaudeCode(cwd, 'echo "[$LOOM_CONFINED]" && echo x > left && set | grep "^loom_"')).toMatchObject({ status: 1, stdout: "[]\n", stderr: "" });
      expect(existsSync(join(cwd, "left"))).toBe(true);
    }
  });

  it("runs nothing at all when the sandbox has gone since", () => {
    const { main, worktree, file } = attempt();
    writeFileSync(file, `export LOOM_CONFINED=1\nexec '/nowhere/bwrap' -- "$loom_shell" -c "$loom_command"\n`);
    expect(inClaudeCode(worktree, "echo x > ../../../a.ts").status).not.toBe(0);
    expect(readFileSync(join(main, "a.ts"), "utf8")).toBe("v1\n");
  });

  it("still reads the BASH_ENV a Pi subagent was started with", () => {
    const { worktree } = attempt(".pi");
    const outer = join(temporary("loom-confine-env-"), "outer.sh");
    writeFileSync(outer, "FROM_OUTER=yes\n");
    expect(inPi(worktree, 'echo "$FROM_OUTER"', { BASH_ENV: outer }).stdout).toBe("yes\n");
  });
});

describe("sandboxCandidates", () => {
  it("names each platform's sandbox, bubblewrap in every absolute directory of the path", () => {
    expect(sandboxCandidates("linux", "/a:relative::/b")).toEqual([
      { kind: "bubblewrap", program: "/a/bwrap" }, { kind: "bubblewrap", program: "/b/bwrap" }]);
    expect(sandboxCandidates("darwin", "/a")).toEqual([{ kind: "seatbelt", program: "/usr/bin/sandbox-exec" }]);
    expect(sandboxCandidates("win32", "/a")).toEqual([]);
  });
});

describe("confinePiBash", () => {
  it("changes nothing for a Pi process outside an agent's worktree, and nothing the second time", () => {
    const env: NodeJS.ProcessEnv = { BASH_ENV: "/mine" };
    confinePiBash(env, "/plugin", "/project");
    expect(env).toEqual({ BASH_ENV: "/mine" });
    for (let time = 0; time < 2; time += 1) confinePiBash(env, "/plugin", "/project/.pi/worktrees/agent-1/src");
    expect(env).toEqual({ BASH_ENV: "/plugin/hooks/scripts/confine-bash.sh", LOOM_OUTER_BASH_ENV: "/mine" });
  });
});

describe("the SessionStart script", () => {
  const start = (env: NodeJS.ProcessEnv): Run => spawnSync("bash", [SESSION_SCRIPT], { input: "{}", encoding: "utf8", env: { PATH: process.env.PATH, ...env } });

  it("adds its line to the session's environment file once, after what is there", () => {
    const file = join(temporary("loom-confine-session-"), "env.sh");
    writeFileSync(file, "export THEIRS=1\n");
    for (let time = 0; time < 2; time += 1) expect(start({ CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, CLAUDE_ENV_FILE: file })).toMatchObject({ status: 0, stdout: "", stderr: "" });
    expect(readFileSync(file, "utf8")).toBe(`export THEIRS=1\n. '${SCRIPT}'\n`);
  });

  it.each([["no environment file", { CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT }], ["no plugin root", { CLAUDE_ENV_FILE: "/nowhere" }]])("says that agents are not confined when there is %s", (_case, env) => {
    expect(start(env)).toMatchObject({ status: 0, stderr: expect.stringContaining("are not confined") });
  });
});

describe("without a sandbox that works", () => {
  it("names what is missing, or what is wrong with what is there", () => {
    const directory = temporary("loom-confine-path-");
    expect(findSandbox("linux", directory)).toEqual({ ok: false, error: "no sandbox is installed (bubblewrap)" });
    expect(findSandbox("win32", directory)).toEqual({ ok: false, error: "no sandbox is installed (win32)" });
    writeFileSync(join(directory, "bwrap"), "#!/bin/sh\necho 'no user namespaces' >&2; exit 1\n", { mode: 0o755 });
    expect(findSandbox("linux", directory)).toEqual({ ok: false, error: `${join(directory, "bwrap")}: no user namespaces` });
  });

  it("tells the operator that containment is off, and says nothing when it is on", () => {
    expect(unconfinedNotice({ ok: false, error: "no sandbox is installed (bubblewrap)" })).toContain("containment is off");
    expect(unconfinedNotice({ ok: true, value: { kind: "bubblewrap", program: "/bin/bwrap" } })).toBeNull();
  });

  it("leaves the worktree without limits, whether or not an earlier preparation set some", () => {
    const { main, worktree, file } = attempt();
    for (const prepareEarlier of [() => undefined, () => { writeFileSync(file, "old"); }]) {
      prepareEarlier();
      expect(confineBash(main, worktree, { ok: false, error: "none" })).toEqual({ ok: true, value: null });
      expect(existsSync(file)).toBe(false);
    }
  });

  it("fails for a sandbox that works elsewhere and not here, and leaves no limits behind", () => {
    const { main, worktree, file } = attempt();
    expect(confineBash(main, worktree, { ok: true, value: { kind: "bubblewrap", program: "/bin/false" } })).toMatchObject({ ok: false, error: expect.stringContaining("cannot confine") });
    expect(existsSync(file)).toBe(false);
  });

  it("refuses the main tree itself", () => {
    const { main } = attempt();
    expect(confineBash(main, main)).toMatchObject({ ok: false });
  });
});
