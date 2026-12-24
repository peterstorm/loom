/** Whether the shell Pi would run a child's Bash commands in reads the confining script (ADR-0167). */
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { bashEnvFault, childShellFault } from "../../../pi/child-shell";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { withEnvOverlaySync } from "../fixtures/env-overlay";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const temporary = (): string => {
  const directory = canonicalTempDir("loom-child-shell-");
  roots.push(directory);
  return directory;
};
const bash = spawnSync("/bin/sh", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim();

describe("bashEnvFault", () => {
  it("finds nothing wrong with bash", () => {
    expect(bashEnvFault({ shell: bash, args: ["-c"] })).toBeNull();
  });

  it("names a shell that skips BASH_ENV, bash under the name sh included", () => {
    const sh = join(temporary(), "sh");
    symlinkSync(bash, sh);
    expect(bashEnvFault({ shell: sh, args: ["-c"] })).toBe(`Pi runs Bash commands with ${sh}, which does not read BASH_ENV`);
  });

  it("says why a shell failed, instead of blaming BASH_ENV", () => {
    const [loud, silent] = ["echo no profile >&2; exit 3", "exit 3"].map((body) => {
      const shell = join(temporary(), "bash");
      writeFileSync(shell, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      return { shell, fault: bashEnvFault({ shell, args: ["-c"] }) };
    });
    expect(loud!.fault).toBe(`Pi's shell ${loud!.shell} failed on an empty command: no profile`);
    expect(silent!.fault).toBe(`Pi's shell ${silent!.shell} failed on an empty command: it exited with 3`);
  });

  it("names a shell that cannot be run", () => {
    expect(bashEnvFault({ shell: "/nowhere/bash", args: ["-c"] })).toMatch(/^Pi's shell \/nowhere\/bash cannot be run: .*ENOENT/);
  });
});

describe("childShellFault", () => {
  /** A project whose own Pi settings name `shellPath`, for a user who has `user`'s, and has decided `trusted` or nothing. */
  const inProject = (shellPath: string, { user = bash, trusted }: Readonly<{ user?: string; trusted?: boolean }> = {}): string | null => {
    const [project, agentDirectory] = [temporary(), temporary()];
    mkdirSync(join(project, ".pi"));
    writeFileSync(join(project, ".pi", "settings.json"), JSON.stringify({ shellPath }));
    writeFileSync(join(agentDirectory, "settings.json"), JSON.stringify({ shellPath: user }));
    if (trusted !== undefined) new ProjectTrustStore(agentDirectory).set(project, trusted);
    return withEnvOverlaySync({ PI_CODING_AGENT_DIR: agentDirectory }, () => childShellFault(project));
  };

  it("asks the shell the project's settings name", () => {
    const sh = join(temporary(), "sh");
    symlinkSync(bash, sh);
    expect([inProject(bash), inProject(sh)]).toEqual([null, expect.stringContaining(`${sh}, which does not read BASH_ENV`)]);
  });

  it("asks the user's own shell too, unless the project is trusted, and only that one when it is not", () => {
    const sh = join(temporary(), "sh");
    symlinkSync(bash, sh);
    const skips = expect.stringContaining(`${sh}, which does not read BASH_ENV`);
    expect(inProject(bash, { user: sh })).toEqual(skips);
    expect(inProject(bash, { user: sh, trusted: true })).toBeNull();
    expect(inProject(bash, { user: sh, trusted: false })).toEqual(skips);
    expect(inProject(sh, { trusted: false })).toBeNull();
    expect(inProject(sh, { trusted: true })).toEqual(skips);
  });

  it("says so when Pi cannot tell which shell it would use", () => {
    expect(inProject("/nowhere/bash")).toBe("Pi's shell cannot be told: Custom shell path not found: /nowhere/bash");
  });
});
