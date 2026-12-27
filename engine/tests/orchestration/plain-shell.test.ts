/** `hooks/scripts/plain-shell.sh` in a real terminal, as an implementing `agy` gives each command (ADR-0186). */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

const PLAIN = fileURLToPath(new URL("../../../hooks/scripts/plain-shell.sh", import.meta.url));
const dir = canonicalTempDir("loom-plain-shell-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Runs `command` in bash in a terminal made by util-linux's script. The command travels in a variable, so that no quoting changes it. */
function inTerminal(command: string, env: Readonly<Record<string, string>> = {}): { output: string; status: number | null } {
  const { stdout, status } = spawnSync("script", ["-qec", 'exec bash -c "$THE_COMMAND"', "/dev/null"], {
    encoding: "utf8", timeout: 20_000, input: "",
    env: { PATH: process.env.PATH, SHELL: "/bin/sh", BASH_ENV: PLAIN, THE_COMMAND: command, ...env },
  });
  return { output: stdout.replace(/\r+\n/g, "\n"), status };
}
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const hasTerminals = process.platform === "linux" && spawnSync("script", ["--version"]).status === 0;

describe.skipIf(!hasTerminals)("the shell of an agy's command", () => {
  it("has no terminal and nothing to read, and passes on the output and the exit", () => {
    expect(inTerminal("[ -t 1 ] || echo no terminal; [ -t 0 ] || echo no keys; cat; echo problem >&2; exit 7")).toEqual({ output: "no terminal\nno keys\nproblem\n", status: 7 });
  });

  it("fails at once where a program asks for a password, and does not wait for one", () => {
    expect(inTerminal("read -r secret < /dev/tty || echo asked in vain").output).toMatch(/asked in vain\n$/);
  });

  it("lets the command hear signals as it would in Pi", () => {
    expect(inTerminal("trap 'echo heard' INT; kill -INT $$; echo done").output).toBe("heard\ndone\n");
    expect(inTerminal("kill -TERM $$").status).toBe(143);
  });

  it("reports the command's own end also when that ended the watcher", () => {
    expect(inTerminal("pkill -P $PPID -f 'read -r [g]roup' && echo ended it; sleep 0.2; exit 7")).toEqual({ output: "ended it\n", status: 7 });
  });

  it.each(["SIGKILL", "SIGTERM", "SIGHUP"] as const)("ends the command with all it started when the shell agy knows of gets %s", async (signal) => {
    rmSync(join(dir, "pids"), { force: true });
    const pids = join(dir, "pids");
    const running = spawn("script", ["-qec", 'exec bash -c "$THE_COMMAND"', "/dev/null"], {
      stdio: "ignore", env: { PATH: process.env.PATH, SHELL: "/bin/sh", BASH_ENV: PLAIN, THE_COMMAND: `sleep 60 & echo $! $$ $PPID > '${pids}'; wait` },
    });
    const read = (): readonly number[] => existsSync(pids) ? readFileSync(pids, "utf8").trim().split(" ").map(Number) : [];
    const until = async (holds: () => boolean): Promise<void> => { for (let turn = 0; turn < 200 && !holds(); turn += 1) await new Promise((next) => setTimeout(next, 25)); };
    await until(() => read().length === 3);
    const [sleeping, command, outer] = read();
    process.kill(outer!, signal);
    await until(() => ![sleeping!, command!].some(isAlive));
    expect([sleeping!, command!].map(isAlive)).toEqual([false, false]);
    running.kill();
  });

  it("leaves alone what a command that ended by itself left running, as Pi does", async () => {
    const left = Number(inTerminal("sleep 5 > /dev/null 2>&1 & echo $!").output);
    await new Promise((next) => setTimeout(next, 300));
    expect(isAlive(left)).toBe(true);
    process.kill(left);
  });

  it("would have had one without the script", () => {
    expect(inTerminal("[ -t 1 ] && echo a terminal", { BASH_ENV: "" })).toEqual({ output: "a terminal\n", status: 0 });
  });

  it("passes on every line of a long output", () => {
    const { output } = inTerminal("seq 1 20000");
    expect(output.trimEnd().split("\n")).toHaveLength(20_000);
  });

  it("does not wait for what the command leaves running", () => {
    const began = Date.now();
    expect(inTerminal("sleep 15 & echo done")).toMatchObject({ output: "done\n", status: 0 });
    expect(Date.now() - began).toBeLessThan(10_000);
  });

  it("leaves a terminal alone that the command makes for itself", () => {
    expect(inTerminal("script -qec 'exec bash -c \"[ -t 1 ] && echo its own\"' /dev/null").output).toBe("its own\n");
  });

  it("reads the user's own file too, once, in the shell that runs the command", () => {
    writeFileSync(join(dir, "own env.sh"), "echo mine\n");
    expect(inTerminal("echo done", { HOME: dir, LOOM_PLAIN_OUTER_BASH_ENV: "$HOME/own env.sh" }).output).toBe("mine\ndone\n");
  });
});
