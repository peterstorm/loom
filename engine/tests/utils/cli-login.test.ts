import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cliProgram, isCliSignedIn, programPath } from "../../src/utils/cli-login";
import { hasSavedLogin } from "../../src/utils/backend-observation";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

const AGY_TOKEN = ".gemini/antigravity-cli/antigravity-oauth-token-unified";
let home: string;
let env: Record<string, string>;

const write = (path: string, content: string): string => {
  const full = join(home, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
};
const install = (program: string): void => chmodSync(write(`bin/${program}`, "#!/bin/sh\n"), 0o755);

beforeEach(() => {
  home = canonicalTempDir("loom-cli-login-");
  env = { HOME: home, PATH: `:${join(home, "nowhere")}:${join(home, "bin")}` };
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("whether a CLI backend can be used", () => {
  it("needs both the program and its login", () => {
    expect(isCliSignedIn("agy", env)).toBe(false);
    write(AGY_TOKEN, "token");
    expect(isCliSignedIn("agy", env)).toBe(false);
    install("agy");
    expect(isCliSignedIn("agy", env)).toBe(true);
    write(AGY_TOKEN, "");
    expect(isCliSignedIn("agy", env)).toBe(false);
  });

  it("reads claude's account from its settings, in the folder it was told to use", () => {
    install("claude");
    for (const settings of ["{", "[]", '{"oauthAccount":null}', "{}"]) {
      write(".claude.json", settings);
      expect(isCliSignedIn("claude", env)).toBe(false);
    }
    write(".claude.json", '{"oauthAccount":{"accountUuid":"x"}}');
    expect(isCliSignedIn("claude", env)).toBe(true);
    expect(isCliSignedIn("claude", { ...env, CLAUDE_CONFIG_DIR: join(home, "other") })).toBe(false);
  });

  it("does not take a file that cannot be run, or a folder, for the program", () => {
    write(AGY_TOKEN, "token");
    write("bin/agy", "");
    expect(isCliSignedIn("agy", env)).toBe(false);
    expect(isCliSignedIn("agy", { ...env, AGY_BIN: join(home, "bin") })).toBe(false);
  });

  it("never finds a program through a relative folder in PATH, which would be the repository's own", () => {
    install("agy");
    expect(programPath("agy", env)).toBe(join(home, "bin", "agy"));
    const relativeBin = relative(process.cwd(), join(home, "bin"));
    expect(programPath("agy", { PATH: `:.:${relativeBin}` })).toBeNull();
    expect(programPath("agy", {})).toBeNull();
  });

  it("uses the program a variable names", () => {
    write(AGY_TOKEN, "token");
    install("my-agy");
    expect(cliProgram("agy", { AGY_BIN: "" })).toBe("agy");
    expect(cliProgram("agy", { ...env, AGY_BIN: "my-agy" })).toBe(join(home, "bin", "my-agy"));
    expect(isCliSignedIn("agy", { ...env, AGY_BIN: join(home, "bin", "my-agy") })).toBe(true);
  });

  it("is what a saved login means for such a backend, whatever Pi stores under its name", () => {
    write("auth.json", '{"claude":{"type":"api_key","key":"k"}}');
    expect(hasSavedLogin(home, "claude", env)).toBe(false);
    install("claude");
    write(".claude.json", '{"oauthAccount":{}}');
    expect(hasSavedLogin(home, "claude", env)).toBe(true);
  });
});
