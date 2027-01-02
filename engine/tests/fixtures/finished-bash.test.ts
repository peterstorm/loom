import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { finished } from "./finished-bash";
import { MODERN_BASH } from "./modern-bash";

describe.skipIf(MODERN_BASH === null)("a line that bash ran to its end", () => {
  const bash = MODERN_BASH ?? "bash";
  let directory = "";
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), "loom-finished-"));
    writeFileSync(join(directory, "text"), "a\n", { mode: 0o644 });
  });
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  it("is answered by what it prints, whatever it exits with", () => {
    expect(finished(bash, "echo a; echo b >&2", "")).toBe("a\n");
    expect(finished(bash, "echo a; exit 1", "")).toBe("a\n");
    expect(finished(bash, "exit 125", "")).toBe("");
  });

  it("gets the input and the directory", () => {
    expect(finished(bash, "cat", "a\nb\n")).toBe("a\nb\n");
    expect(finished(bash, "cat text", "", directory)).toBe("a\n");
  });

  it.each([
    ["names a program that is missing (127)", "echo a; loom-no-such-program"],
    ["names a file that is not executable (126)", "echo a; ./text"],
  ])("is no answer where it %s", (_why, line) => {
    expect(() => finished(bash, line, "", directory)).toThrow();
  });

  it.skipIf(process.platform === "win32")("is no answer where it was stopped", () => {
    expect(() => finished(bash, "echo a; kill -KILL $$", "")).toThrow();
  });

  it("is no answer where bash never began", () => {
    expect(() => finished(join(directory, "no-such-bash"), "echo a", "")).toThrow();
  });
});
