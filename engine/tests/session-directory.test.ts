/** Which directory a Loom command enters, by how it was started (ADR-0229, ADR-0230). `engine-launch.test.ts` starts real ones. */
import { describe, expect, it } from "vitest";
import { ROOT_START } from "../src/core/bun-root-start";
import { SESSION_DIRECTORY_VARIABLE, enterSessionDirectory } from "../src/session-directory";

describe("enterSessionDirectory", () => {
  const started = (env: Record<string, string | undefined>, ...execArgv: readonly string[]) => ({ env, execArgv });
  const never = (): void => { throw new Error("entered"); };

  it("enters what a hook names, once, and stays where bun was started when nothing names a directory", () => {
    const entered: string[] = [];
    const enter = (directory: string): void => { entered.push(directory); };
    const env: Record<string, string | undefined> = { [SESSION_DIRECTORY_VARIABLE]: "/repo", PWD: "/elsewhere" };
    expect(enterSessionDirectory(started(env), enter)).toEqual({ kind: "entered", directory: "/repo" });
    expect(enterSessionDirectory(started(env), enter)).toEqual({ kind: "unnamed" });
    expect({ entered, env }).toEqual({ entered: ["/repo"], env: { PWD: "/elsewhere" } });
  });

  it("enters the shell's directory when bun was started in /, unless a hook names another", () => {
    const enter = (): void => {};
    expect(enterSessionDirectory(started({ PWD: "/repo" }, ROOT_START), enter)).toEqual({ kind: "entered", directory: "/repo" });
    expect(enterSessionDirectory(started({ PWD: "/", [SESSION_DIRECTORY_VARIABLE]: "/repo" }, ROOT_START), enter)).toEqual({ kind: "entered", directory: "/repo" });
  });

  it.each([
    ["", "the hook script found no working directory; it may have been removed"],
    [".", "it is not an absolute path"],
    ["repo", "it is not an absolute path"],
  ])("refuses %j from a hook, which would be looked up from the directory the runtime started in", (directory, cause) => {
    expect(enterSessionDirectory(started({ [SESSION_DIRECTORY_VARIABLE]: directory, PWD: "/repo" }, ROOT_START), never))
      .toEqual({ kind: "refused", directory, cause });
  });

  it.each([
    [undefined, "", `the shell exports no PWD; name the directory in ${SESSION_DIRECTORY_VARIABLE}`],
    ["repo", "repo", "it is not an absolute path"],
  ])("refuses a PWD of %j when a command was started in /", (PWD, directory, cause) => {
    expect(enterSessionDirectory(started({ PWD }, ROOT_START), never)).toEqual({ kind: "refused", directory, cause });
  });

  it("says which directory it could not enter, and why, and still takes the name out", () => {
    const env: Record<string, string | undefined> = { [SESSION_DIRECTORY_VARIABLE]: "/gone" };
    expect(enterSessionDirectory(started(env), () => { throw new Error("ENOENT"); })).toEqual({ kind: "refused", directory: "/gone", cause: "ENOENT" });
    expect(env).toEqual({});
  });
});
