/**
 * Confined Bash over a real worktree and, where the machine has one, the real
 * sandbox: the shell is started the way each harness starts it.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { confinePiBash } from "../../../pi/bash-confinement";
import { linkedWorktreeAt, recordAttempt } from "../../src/attempt-record";
import { isolatedCodeRoot, type IsolatedCodeRoot } from "../../src/attempt-workspace";
import { CONFINEMENT_FILE } from "../../src/core/bash-confinement";
import { quoteShellArgument } from "../../src/core/shell-quoting";
import { confineBash, findSandbox, sandboxCandidates, unconfinedNotice } from "../../src/orchestration/bash-confinement";
import { resolveCanonicalGitRepositoryRoot, type CanonicalRepositoryRoot } from "../../src/utils/workspace-digest";
import { attemptNamed } from "../fixtures/attempt-code-root";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { committedRepository, git, gitResult, write } from "../fixtures/git-repository";

const PLUGIN_ROOT = resolve(import.meta.dirname, "../../..");
const SCRIPT = join(PLUGIN_ROOT, "hooks", "scripts", "confine-bash.sh");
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

function isolated(main: CanonicalRepositoryRoot, worktree: string): IsolatedCodeRoot {
  const resolved = resolveCanonicalGitRepositoryRoot(worktree);
  const root = resolved.ok ? isolatedCodeRoot(main, resolved.value) : null;
  if (root === null) throw new Error("not a worktree of its own");
  return root;
}

/** A main tree, a linked worktree itself when asked, with an attempt's worktree, laid out as a harness does; its path holds what a careless quoting breaks on. */
function attempt(harness: ".claude" | ".pi" = ".claude", { linkedMain = false } = {}) {
  const directory = join(temporary("loom-confine-"), "it's a $HOME");
  mkdirSync(directory);
  committedRepository(directory, { ".gitignore": ".claude/\n.pi/\n", "a.ts": "v1\n" });
  const beside = `${directory} beside`;
  if (linkedMain) git(directory, ["worktree", "add", "--quiet", "--detach", beside]);
  const main = resolveCanonicalGitRepositoryRoot(linkedMain ? beside : directory);
  if (!main.ok) throw new Error("not a repository");
  const worktree = join(main.value, harness, "worktrees", "agent-1");
  git(main.value, ["worktree", "add", "--quiet", "--detach", worktree]);
  recordAttempt(worktree, attemptNamed("a"));
  const admin = linkedWorktreeAt(worktree)!.admin;
  return { main: main.value, worktree: isolated(main.value, worktree), admin, file: join(admin, CONFINEMENT_FILE) };
}

type Run = Readonly<{ status: number | null; stdout: string; stderr: string }>;

/** The environment of a shell nothing has confined yet, also when the suite itself runs in one. */
const UNCONFINED_ENV: NodeJS.ProcessEnv = { ...process.env, LOOM_CONFINED: undefined, LOOM_OUTER_BASH_ENV: undefined, BASH_ENV: undefined };

/** As Claude Code runs a command: the shell first sources the session's environment file. */
const inClaudeCode = (cwd: string, command: string): Run =>
  spawnSync("bash", ["-c", `. ${quoteShellArgument(SCRIPT)} && eval ${quoteShellArgument(command)}`], { cwd, encoding: "utf8", env: UNCONFINED_ENV });

/** As a Pi subagent runs one: with the environment its extension set up. */
function inPi(cwd: string, command: string, base: NodeJS.ProcessEnv = {}): Run {
  const env: NodeJS.ProcessEnv = { ...UNCONFINED_ENV, ...base };
  confinePiBash(env, PLUGIN_ROOT, cwd);
  return spawnSync("bash", ["-c", command], { cwd, encoding: "utf8", env });
}

it.runIf(process.env.LOOM_REQUIRE_SANDBOX === "1" || process.env.LOOM_REQUIRE_SEATBELT === "1")("has a sandbox that works where one is required, so nothing below is skipped", () => {
  expect(sandbox).toMatchObject({ ok: true });
});

const HARNESSES = [["Claude Code", ".claude", inClaudeCode], ["Pi", ".pi", inPi]] as const;

describe.skipIf(!sandbox.ok).each(HARNESSES)("a command in a confined worktree, run by %s", (_name, harness, run) => {
  const confined = (shape: { linkedMain?: boolean } = {}) => {
    const made = attempt(harness, shape);
    expect(confineBash(made.main, made.worktree)).toEqual({ ok: true, value: { kind: "confined" } });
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

  it("cannot change a main tree that is a linked worktree itself, its index and HEAD in Git's directory included", () => {
    const { main, worktree } = confined({ linkedMain: true });
    const { admin: mainAdmin, shared } = linkedWorktreeAt(main)!;
    const before = readFileSync(join(mainAdmin, "HEAD"), "utf8");
    for (const path of [join(main, "a.ts"), join(mainAdmin, "HEAD"), join(mainAdmin, "index"), join(shared, "hooks", "post-checkout")]) {
      expect(run(worktree, `echo x > ${quoteShellArgument(path)}`).status, path).not.toBe(0);
    }
    expect(run(worktree, `mv ${quoteShellArgument(mainAdmin)} ${quoteShellArgument(`${mainAdmin}-moved`)}`).status).not.toBe(0);
    expect(run(worktree, "git update-ref refs/heads/planted HEAD").status).not.toBe(0);
    expect(readFileSync(join(mainAdmin, "HEAD"), "utf8")).toBe(before);
    expect(run(worktree, "echo own > own.ts && git status --short")).toMatchObject({ status: 0, stdout: "?? own.ts\n" });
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
    const elsewhere = temporary("loom-confine-away-");
    for (const directory of [admin, worktree, join(admin, "..")]) {
      for (const target of [`${directory}-moved`, join(elsewhere, "moved")]) {
        // `mv` would copy to another filesystem and then fail to delete; only the rename itself moves the directory.
        const rename = `require("node:fs").renameSync(${JSON.stringify(directory)}, ${JSON.stringify(target)})`;
        expect(run(worktree, `node -e ${quoteShellArgument(rename)}`).status, `${directory} to ${target}`).not.toBe(0);
      }
    }
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("is confined where Git names the worktree's directory by a relative path too", () => {
    const { main, worktree, admin } = confined();
    writeFileSync(join(worktree, ".git"), `gitdir: ${relative(worktree, admin)}\n`);
    mkdirSync(join(worktree, "src"));
    for (const cwd of [worktree, join(worktree, "src")]) {
      expect(run(cwd, `echo x > ${quoteShellArgument(join(main, "a.ts"))}`).status, cwd).not.toBe(0);
    }
    expect(readFileSync(join(main, "a.ts"), "utf8")).toBe("v1\n");
  });

  it("keeps the command's own words, output and exit status, from a directory below the root too", () => {
    const { worktree } = confined();
    mkdirSync(join(worktree, "src"));
    expect(run(join(worktree, "src"), `printf '%s|' "a 'b' \\$c" "$LOOM_CONFINED"; echo e >&2; exit 7`)).toMatchObject({ status: 7, stdout: "a 'b' $c|1|", stderr: "e\n" });
  });
});

describe("the limits", () => {
  it("name what they protect by its real path, also where Git's pointer goes through a link", () => {
    const { main, worktree, admin, file } = attempt();
    const link = join(temporary("loom-confine-link-"), "admin");
    symlinkSync(admin, link);
    writeFileSync(join(worktree, ".git"), `gitdir: ${link}\n`);
    const accepting = join(temporary("loom-confine-accepting-"), "bwrap");
    writeFileSync(accepting, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(confineBash(main, worktree, { ok: true, value: { kind: "bubblewrap", program: accepting } })).toEqual({ ok: true, value: { kind: "confined" } });
    const limits = readFileSync(file, "utf8");
    expect(limits).toContain(quoteShellArgument(join(admin, "loom-attempt")));
    expect(limits).not.toContain(link);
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

  it("leaves a script file alone that a harness runs itself, limits or not", () => {
    const { worktree, file } = attempt(".pi");
    writeFileSync(file, "exit 9\n");
    const script = join(temporary("loom-confine-wrapper-"), "tool");
    writeFileSync(script, 'echo "[$LOOM_CONFINED]"\n');
    const env: NodeJS.ProcessEnv = { ...UNCONFINED_ENV };
    confinePiBash(env, PLUGIN_ROOT, worktree);
    expect(spawnSync("bash", [script], { cwd: worktree, encoding: "utf8", env })).toMatchObject({ status: 0, stdout: "[]\n", stderr: "" });
    expect(spawnSync("bash", ["-c", "echo ran"], { cwd: worktree, encoding: "utf8", env }).status).toBe(9);
  });

  it("runs nothing at all when the sandbox has gone since", () => {
    const { main, worktree, file } = attempt();
    writeFileSync(file, `export LOOM_CONFINED=1\nexec '/nowhere/bwrap' -- "$loom_shell" -c "$loom_command"\n`);
    expect(inClaudeCode(worktree, "echo x > ../../../a.ts").status).not.toBe(0);
    expect(readFileSync(join(main, "a.ts"), "utf8")).toBe("v1\n");
  });

  it.each([["is empty", ""], ["is cut short", "export LOOM_CONFINED=1\n"], ["cannot be read", null]])("runs nothing when the file with the limits %s", (_case, content) => {
    const { main, worktree, file } = attempt();
    writeFileSync(file, content ?? "x");
    if (content === null) chmodSync(file, 0o000);
    const result = inClaudeCode(worktree, "echo x > ../../../a.ts");
    // Root reads any file.
    if (content !== null || process.getuid?.() !== 0) expect(result).toMatchObject({ status: 126, stderr: expect.stringContaining("the command was not run") });
    expect(readFileSync(join(main, "a.ts"), "utf8")).toBe("v1\n");
  });

  it.runIf(sandbox.ok && spawnSync("zsh", ["-c", ":"]).status === 0)("confines a zsh the same way", () => {
    const { main, worktree } = attempt();
    expect(confineBash(main, worktree).ok).toBe(true);
    const zsh = (command: string): Run => spawnSync("zsh", ["-c", `. ${quoteShellArgument(SCRIPT)} && eval ${quoteShellArgument(command)}`], { cwd: worktree, encoding: "utf8", env: UNCONFINED_ENV });
    expect(zsh("echo x > ../../../a.ts").status).not.toBe(0);
    expect(zsh('echo "$ZSH_VERSION$LOOM_CONFINED" > own.ts').status).toBe(0);
    expect(readFileSync(join(worktree, "own.ts"), "utf8")).toMatch(/^\d.*1\n$/);
  });

  it("expands that BASH_ENV as bash itself would", () => {
    const { worktree } = attempt(".pi");
    const home = temporary('loom-confine-"home"-');
    writeFileSync(join(home, "outer.sh"), "FROM_OUTER=yes\n");
    for (const outer of ["$OUTER_HOME/outer.sh", join(home, "outer.sh")]) {
      expect(inPi(worktree, 'echo "$FROM_OUTER[${loom_outer-}]"', { OUTER_HOME: home, BASH_ENV: outer }), outer).toMatchObject({ stdout: "yes[]\n", stderr: "" });
    }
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

describe("without a sandbox that works", () => {
  it("names what is missing, or what is wrong with what is there", () => {
    const directory = temporary("loom-confine-path-");
    expect(findSandbox("linux", directory)).toEqual({ ok: false, error: "no sandbox is installed (bubblewrap)" });
    expect(findSandbox("win32", directory)).toEqual({ ok: false, error: "no sandbox is installed (win32)" });
    // A path entry that is a file holds no program either.
    const file = join(directory, "file");
    writeFileSync(file, "");
    expect(findSandbox("linux", file)).toEqual({ ok: false, error: "no sandbox is installed (bubblewrap)" });
    writeFileSync(join(directory, "bwrap"), "#!/bin/sh\necho 'no user namespaces' >&2; exit 1\n", { mode: 0o755 });
    expect(findSandbox("linux", directory)).toEqual({ ok: false, error: `${join(directory, "bwrap")}: no user namespaces` });
  });

  it("is not what a refusing program first on the path says when a later one works", () => {
    const [refusing, working] = ["exit 1", "exit 0"].map((command) => {
      const directory = temporary("loom-confine-path-");
      writeFileSync(join(directory, "bwrap"), `#!/bin/sh\n${command}\n`, { mode: 0o755 });
      return directory;
    });
    expect(findSandbox("linux", `${refusing}${delimiter}${working}`)).toEqual({ ok: true, value: { kind: "bubblewrap", program: join(working!, "bwrap") } });
  });

  it("tells the operator that containment is off, and why", () => {
    expect(unconfinedNotice("no sandbox is installed (bubblewrap)")).toMatch(/containment is off.*: no sandbox is installed \(bubblewrap\)$/);
  });

  it("leaves the worktree without limits, whether or not an earlier preparation set some", () => {
    const { main, worktree, file } = attempt();
    for (const prepareEarlier of [() => undefined, () => { writeFileSync(file, "old"); }]) {
      prepareEarlier();
      expect(confineBash(main, worktree, { ok: false, error: "none" })).toEqual({ ok: true, value: { kind: "unconfined", reason: "none" } });
      expect(existsSync(file)).toBe(false);
    }
  });

  it("fails for a sandbox that works elsewhere and not here, and leaves no limits behind", () => {
    const { main, worktree, file } = attempt();
    const refusing = join(temporary("loom-confine-refusing-"), "bwrap");
    writeFileSync(refusing, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    for (const [program, why] of [[refusing, /cannot confine .*: it exited with 1$/], ["/nowhere/bwrap", /cannot confine .*: it is gone$/]] as const) {
      expect(confineBash(main, worktree, { ok: true, value: { kind: "bubblewrap", program } })).toMatchObject({ ok: false, error: expect.stringMatching(why) });
      expect(existsSync(file)).toBe(false);
    }
  });

  it("refuses a worktree that has lost its pointer to Git", () => {
    const { main, worktree } = attempt();
    rmSync(join(worktree, ".git"));
    expect(confineBash(main, worktree)).toEqual({ ok: false, error: `${worktree} is not a linked worktree` });
  });
});
