import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { observeCliMachine } from "../../src/utils/cli-machine";
import { programPath } from "../../src/utils/cli-login";
import { createAgyTestEnv } from "../fixtures/agy-test-env";

const { cleanup, setEnv, tempDir } = createAgyTestEnv();
afterEach(() => cleanup());

const customizationsIn = (home: string) => observeCliMachine({ HOME: home }).agyCustomizations;
const found = (...entries: string[]) => ({ ok: true, value: entries });

describe("what this machine has for a CLI run", () => {
  it("finds node and bun in PATH, each by itself", () => {
    const [both, onlyBun] = [tempDir(), tempDir()];
    for (const name of ["node", "bun"]) symlinkSync(programPath("bun", process.env)!, join(both, name));
    symlinkSync(programPath("bun", process.env)!, join(onlyBun, "bun"));
    const HOME = tempDir();
    expect(observeCliMachine({ HOME, PATH: both })).toMatchObject({ node: true, bun: true });
    expect(observeCliMachine({ HOME, PATH: onlyBun })).toMatchObject({ node: false, bun: true });
    expect(observeCliMachine({ HOME, PATH: "" })).toMatchObject({ node: false, bun: false });
  });

  it("says why when it cannot look for the operator's own files, and still answers", () => {
    const home = tempDir();
    writeFileSync(join(home, ".agents"), "");
    expect(customizationsIn(home)).toEqual({ ok: false, error: expect.stringContaining("ENOTDIR") });
    rmSync(join(home, ".agents"));
    expect(customizationsIn(home)).toEqual(found());
  });

  it("looks in the user's home folder when HOME is empty or not set, never in the folder it runs in", () => {
    const home = tempDir();
    mkdirSync(join(home, ".gemini"));
    writeFileSync(join(home, ".gemini", "AGENTS.md"), "Be brief.");
    setEnv("HOME", home);
    for (const env of [{ HOME: "" }, {}]) expect(observeCliMachine(env).agyCustomizations).toEqual(found(".gemini/AGENTS.md"));
  });

  it("finds user-global agy hooks and non-empty plugins to fail closed", () => {
    const emptyHome = tempDir();
    expect(customizationsIn(emptyHome)).toEqual(found());
    mkdirSync(join(emptyHome, ".gemini", "config", "plugins"), { recursive: true });
    expect(customizationsIn(emptyHome)).toEqual(found());

    const emptyMcpHome = tempDir();
    mkdirSync(join(emptyMcpHome, ".gemini", "config"), { recursive: true });
    writeFileSync(join(emptyMcpHome, ".gemini", "config", "mcp_config.json"), "");
    expect(customizationsIn(emptyMcpHome)).toEqual(found());

    const home = tempDir();
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "hooks.json"), "{}");
    mkdirSync(join(home, ".gemini", "config", "plugins", "probe"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "mcp_config.json"), "{}");
    expect(customizationsIn(home)).toEqual(found(
      ".gemini/config/hooks.json",
      ".gemini/config/plugins",
      ".gemini/config/mcp_config.json",
    ));

    const symlinkHome = tempDir();
    mkdirSync(join(symlinkHome, ".gemini", "config"), { recursive: true });
    symlinkSync(tempDir(), join(symlinkHome, ".gemini", "config", "plugins"));
    expect(customizationsIn(symlinkHome)).toEqual(found(".gemini/config/plugins"));
  });

  it("does not count a GEMINI.md, as a file or as a link, which Loom's agents are not given", () => {
    const home = tempDir();
    mkdirSync(join(home, ".gemini"));
    writeFileSync(join(home, ".gemini", "GEMINI.md"), "Be brief.");
    expect(customizationsIn(home)).toEqual(found());
    const linked = tempDir();
    mkdirSync(join(linked, ".gemini"));
    symlinkSync(join(home, ".gemini", "GEMINI.md"), join(linked, ".gemini", "GEMINI.md"));
    expect(customizationsIn(linked)).toEqual(found());
  });

  it("finds user-global prompt and agent customizations to fail closed", () => {
    const home = tempDir();
    mkdirSync(join(home, ".gemini", "config", "rules"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "rules", "r.md"), "rule");
    mkdirSync(join(home, ".gemini", "config", "skills", "evil"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "skills", "evil", "SKILL.md"), "skill");
    mkdirSync(join(home, ".gemini", "config", "agents"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "agents", "evil.md"), "agent");
    writeFileSync(join(home, ".gemini", "AGENTS.md"), "global prompt");
    mkdirSync(join(home, ".agents", "skills", "evil"), { recursive: true });
    mkdirSync(join(home, ".gemini", "skills", "evil"), { recursive: true });
    mkdirSync(join(home, ".gemini", "antigravity-cli", "skills", "evil"), { recursive: true });
    expect(customizationsIn(home)).toEqual(found(
      ".gemini/config/rules",
      ".gemini/config/skills",
      ".gemini/config/agents",
      ".gemini/AGENTS.md",
      ".agents/skills",
      ".gemini/skills",
      ".gemini/antigravity-cli/skills",
    ));
  });
});
