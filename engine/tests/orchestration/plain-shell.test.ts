/** `hooks/scripts/plain-shell.sh` in a real terminal, as an implementing `agy` gives each command (ADR-0185). */
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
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
  return { output: stdout.replaceAll("\r\n", "\n"), status };
}
const hasTerminals = process.platform === "linux" && spawnSync("script", ["--version"]).status === 0;

describe.skipIf(!hasTerminals)("the shell of an agy's command", () => {
  it("has no terminal and nothing to read, and passes on the output and the exit", () => {
    expect(inTerminal("[ -t 1 ] || echo no terminal; [ -t 0 ] || echo no keys; cat; echo problem >&2; exit 7")).toEqual({ output: "no terminal\nno keys\nproblem\n", status: 7 });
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
