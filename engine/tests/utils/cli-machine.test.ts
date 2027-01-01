import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, mkdirSync, openSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_AGY_CONFIG_BYTES } from "../../src/core/agy-global-mcp";
import { observeCliMachine } from "../../src/utils/cli-machine";
import { programPath } from "../../src/utils/cli-login";
import { createAgyTestEnv } from "../fixtures/agy-test-env";

const { cleanup, setEnv, tempDir } = createAgyTestEnv();
afterEach(() => cleanup());

const customizationsIn = (home: string) => observeCliMachine({ HOME: home }).agyCustomizations;
const found = (...entries: string[]) => ({ ok: true, value: entries });
const MCP_WITH_SERVER = JSON.stringify({ mcpServers: { sentinel: { command: "node", args: ["server.mjs"] } } });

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
    writeFileSync(join(home, ".gemini"), "");
    expect(customizationsIn(home)).toEqual({ ok: false, error: expect.stringContaining("ENOTDIR") });
    rmSync(join(home, ".gemini"));
    expect(customizationsIn(home)).toEqual(found());
  });

  it("looks in the user's home folder when HOME is empty or not set, never in the folder it runs in", () => {
    const home = tempDir();
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "mcp_config.json"), MCP_WITH_SERVER);
    setEnv("HOME", home);
    for (const env of [{ HOME: "" }, {}]) {
      expect(observeCliMachine(env).agyCustomizations).toEqual(found(".gemini/config/mcp_config.json"));
    }
  });

  it("allows every isolated global surface when no MCP server is configured (ADR-0232)", () => {
    const home = tempDir();
    mkdirSync(join(home, ".gemini", "config", "plugins", "cortex", "skills", "recall"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "plugins", "cortex", "plugin.json"), '{"name":"cortex"}');
    writeFileSync(join(home, ".gemini", "config", "plugins", "cortex", "hooks.json"), '{"hooks":{}}');
    writeFileSync(join(home, ".gemini", "config", "plugins", "cortex", "skills", "recall", "SKILL.md"), "skill");
    writeFileSync(join(home, ".gemini", "config", "plugins", "README.md"), "non-dir file is skipped");
    mkdirSync(join(home, ".gemini", "config", "plugins", "loom"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "plugins", "loom", "plugin.json"), '{"name":"loom"}');
    writeFileSync(join(home, ".gemini", "config", "plugins", "loom", "mcp_config.json"), '{"mcpServers":{}}');
    writeFileSync(join(home, ".gemini", "config", "hooks.json"), '{"hooks":{}}');
    writeFileSync(join(home, ".gemini", "config", "mcp_config.json"), "{}");
    writeFileSync(join(home, ".gemini", "config", "plugins.json"), "{}");
    mkdirSync(join(home, ".gemini", "config", "rules"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "rules", "r.md"), "rule");
    mkdirSync(join(home, ".gemini", "config", "skills", "s"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "skills", "s", "SKILL.md"), "skill");
    mkdirSync(join(home, ".gemini", "config", "agents"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "agents", "a.md"), "agent");
    mkdirSync(join(home, ".gemini", "config", "workflows"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "workflows", "w.md"), "workflow");
    writeFileSync(join(home, ".gemini", "AGENTS.md"), "global prompt");
    writeFileSync(join(home, ".gemini", "GEMINI.md"), "global prompt");
    mkdirSync(join(home, ".agents", "skills", "s"), { recursive: true });
    mkdirSync(join(home, ".gemini", "skills", "s"), { recursive: true });
    mkdirSync(join(home, ".gemini", "antigravity-cli", "skills", "s"), { recursive: true });
    expect(customizationsIn(home)).toEqual(found());

    // Empty mcp_config.json and empty plugins.json are also clean.
    writeFileSync(join(home, ".gemini", "config", "mcp_config.json"), "");
    writeFileSync(join(home, ".gemini", "config", "plugins.json"), "");
    expect(customizationsIn(home)).toEqual(found());
  });

  it("refuses non-empty global mcp_config.json and global plugin mcp_config.json, even when excluded in plugins.json", () => {
    const home = tempDir();
    mkdirSync(join(home, ".gemini", "config", "plugins", "with-mcp"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "mcp_config.json"), MCP_WITH_SERVER);
    writeFileSync(join(home, ".gemini", "config", "plugins", "with-mcp", "mcp_config.json"), MCP_WITH_SERVER);
    writeFileSync(join(home, ".gemini", "config", "plugins.json"), JSON.stringify({
      exclude: ["with-mcp"],
      entries: [{ path: "~/.gemini/config/plugins", exclude: ["with-mcp"] }],
    }));
    // Cross-check deduplication: .gemini/config/plugins/with-mcp/mcp_config.json is reported once.
    expect(customizationsIn(home)).toEqual(found(
      ".gemini/config/mcp_config.json",
      ".gemini/config/plugins/with-mcp/mcp_config.json",
    ));
  });

  it("fails closed on symlinks (including dangling) and non-file configs across plugins, manifests, and include_only subpaths", () => {
    const symlinkPluginsDir = tempDir();
    mkdirSync(join(symlinkPluginsDir, ".gemini", "config"), { recursive: true });
    symlinkSync(tempDir(), join(symlinkPluginsDir, ".gemini", "config", "plugins"));
    expect(customizationsIn(symlinkPluginsDir)).toEqual(found(".gemini/config/plugins"));

    const symlinkPluginEntry = tempDir();
    mkdirSync(join(symlinkPluginEntry, ".gemini", "config", "plugins"), { recursive: true });
    symlinkSync(join(tempDir(), "does-not-exist"), join(symlinkPluginEntry, ".gemini", "config", "plugins", "dangling"));
    expect(customizationsIn(symlinkPluginEntry)).toEqual(found(".gemini/config/plugins/dangling"));

    const symlinkMcp = tempDir();
    mkdirSync(join(symlinkMcp, ".gemini", "config"), { recursive: true });
    const target = join(tempDir(), "mcp.json");
    writeFileSync(target, "{}");
    symlinkSync(target, join(symlinkMcp, ".gemini", "config", "mcp_config.json"));
    expect(customizationsIn(symlinkMcp)).toEqual(found(".gemini/config/mcp_config.json"));

    const dirAsFiles = tempDir();
    mkdirSync(join(dirAsFiles, ".gemini", "config", "mcp_config.json"), { recursive: true });
    mkdirSync(join(dirAsFiles, ".gemini", "config", "plugins.json"), { recursive: true });
    expect(customizationsIn(dirAsFiles)).toEqual(found(
      ".gemini/config/mcp_config.json",
      ".gemini/config/plugins.json",
    ));

    if (process.platform !== "win32") {
      const fifoHome = tempDir();
      mkdirSync(join(fifoHome, ".gemini", "config"), { recursive: true });
      execFileSync("mkfifo", [join(fifoHome, ".gemini", "config", "mcp_config.json")]);
      expect(customizationsIn(fifoHome)).toEqual(found(".gemini/config/mcp_config.json"));
    }

    const symlinkManifest = tempDir();
    mkdirSync(join(symlinkManifest, ".gemini", "config"), { recursive: true });
    symlinkSync(target, join(symlinkManifest, ".gemini", "config", "plugins.json"));
    expect(customizationsIn(symlinkManifest)).toEqual(found(".gemini/config/plugins.json"));

    const symlinkInherited = tempDir();
    mkdirSync(join(symlinkInherited, ".gemini", "config"), { recursive: true });
    symlinkSync(target, join(symlinkInherited, "linked-inherit.json"));
    writeFileSync(join(symlinkInherited, ".gemini", "config", "plugins.json"), JSON.stringify({
      inherits: [{ path: "~/linked-inherit.json" }],
    }));
    expect(customizationsIn(symlinkInherited)).toEqual(found("linked-inherit.json"));

    const symlinkSubpathLeaf = tempDir();
    mkdirSync(join(symlinkSubpathLeaf, ".gemini", "config"), { recursive: true });
    mkdirSync(join(symlinkSubpathLeaf, "shared", "nested"), { recursive: true });
    symlinkSync(tempDir(), join(symlinkSubpathLeaf, "shared", "nested", "deep-plugin"));
    writeFileSync(join(symlinkSubpathLeaf, ".gemini", "config", "plugins.json"), JSON.stringify({
      entries: [{ path: "~/shared", include_only: ["nested/deep-plugin"] }],
    }));
    expect(customizationsIn(symlinkSubpathLeaf)).toEqual(found("shared/nested/deep-plugin"));

    const symlinkSubpathMid = tempDir();
    mkdirSync(join(symlinkSubpathMid, ".gemini", "config"), { recursive: true });
    mkdirSync(join(symlinkSubpathMid, "shared", "nested"), { recursive: true });
    symlinkSync(tempDir(), join(symlinkSubpathMid, "shared", "nested", "mid"));
    writeFileSync(join(symlinkSubpathMid, ".gemini", "config", "plugins.json"), JSON.stringify({
      entries: [{ path: "~/shared", include_only: ["nested/mid/deep-plugin"] }],
    }));
    expect(customizationsIn(symlinkSubpathMid)).toEqual(found("shared/nested/mid"));
  });

  it("inspects direct single-plugin entries, ./ normalized include_only, ~// paths, external absolute labels, and ..foo labels", () => {
    const home = tempDir();
    const externalDir = tempDir();
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    mkdirSync(join(home, "single-plugin"), { recursive: true });
    writeFileSync(join(home, "single-plugin", "mcp_config.json"), MCP_WITH_SERVER);
    mkdirSync(join(home, "..dotdot-plugins", "p"), { recursive: true });
    writeFileSync(join(home, "..dotdot-plugins", "p", "mcp_config.json"), MCP_WITH_SERVER);
    mkdirSync(join(home, "nested-root", "a", "b"), { recursive: true });
    writeFileSync(join(home, "nested-root", "a", "b", "mcp_config.json"), MCP_WITH_SERVER);
    mkdirSync(join(externalDir, "ext-mcp"), { recursive: true });
    writeFileSync(join(externalDir, "ext-mcp", "mcp_config.json"), MCP_WITH_SERVER);
    writeFileSync(join(home, ".gemini", "config", "plugins.json"), JSON.stringify({
      entries: [
        { path: "~//single-plugin" },
        { path: "~/..dotdot-plugins" },
        { path: "~/nested-root", include_only: ["./a/./b"] },
        { path: externalDir },
      ],
    }));
    expect(customizationsIn(home)).toEqual(found(
      "single-plugin/mcp_config.json",
      "..dotdot-plugins/p/mcp_config.json",
      "nested-root/a/b/mcp_config.json",
      join(externalDir, "ext-mcp", "mcp_config.json"),
    ));

    // Bare "~" entry inspects direct ~/mcp_config.json as well.
    const tildeHome = tempDir();
    mkdirSync(join(tildeHome, ".gemini", "config"), { recursive: true });
    writeFileSync(join(tildeHome, "mcp_config.json"), MCP_WITH_SERVER);
    writeFileSync(join(tildeHome, ".gemini", "config", "plugins.json"), JSON.stringify({
      entries: [{ path: "~" }],
    }));
    expect(customizationsIn(tildeHome)).toEqual(found("mcp_config.json"));
  });

  it("propagates and deduplicates findings from diamond-inherited manifests", () => {
    const home = tempDir();
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    mkdirSync(join(home, "inherited-plugins", "with-mcp"), { recursive: true });
    const leaf = join(home, "leaf.json");
    const left = join(home, "left.json");
    const right = join(home, "right.json");
    writeFileSync(leaf, JSON.stringify({ entries: [{ path: "~/inherited-plugins" }] }));
    writeFileSync(left, JSON.stringify({ inherits: [{ path: leaf }] }));
    writeFileSync(right, JSON.stringify({ inherits: [{ path: leaf }] }));
    writeFileSync(join(home, ".gemini", "config", "plugins.json"), JSON.stringify({
      inherits: [{ path: left }, { path: right }],
    }));
    expect(customizationsIn(home)).toEqual(found());

    // MCP server reachable ONLY through leaf.json via both left and right is reported once.
    writeFileSync(join(home, "inherited-plugins", "with-mcp", "mcp_config.json"), MCP_WITH_SERVER);
    expect(customizationsIn(home)).toEqual(found("inherited-plugins/with-mcp/mcp_config.json"));
  });

  it("enforces manifest inheritance depth (16) and total fan-out budget (64)", () => {
    const depthHome = tempDir();
    mkdirSync(join(depthHome, ".gemini", "config"), { recursive: true });
    for (let i = 16; i >= 1; i--) {
      const next = i < 16 ? [{ path: `~/m${i + 1}.json` }] : [];
      writeFileSync(join(depthHome, `m${i}.json`), JSON.stringify({ inherits: next }));
    }
    writeFileSync(join(depthHome, ".gemini", "config", "plugins.json"), JSON.stringify({
      inherits: [{ path: "~/m1.json" }],
    }));
    expect(customizationsIn(depthHome)).toEqual(found());

    writeFileSync(join(depthHome, "m16.json"), JSON.stringify({ inherits: [{ path: "~/m17.json" }] }));
    writeFileSync(join(depthHome, "m17.json"), "{}");
    expect(customizationsIn(depthHome)).toEqual({
      ok: false,
      error: expect.stringContaining("maximum manifest inheritance depth (16)"),
    });

    const wideHome = tempDir();
    mkdirSync(join(wideHome, ".gemini", "config"), { recursive: true });
    const leaves: Array<{ path: string }> = [];
    for (let i = 1; i <= 63; i++) {
      writeFileSync(join(wideHome, `leaf-${i}.json`), "{}");
      leaves.push({ path: `~/leaf-${i}.json` });
    }
    writeFileSync(join(wideHome, ".gemini", "config", "plugins.json"), JSON.stringify({ inherits: leaves }));
    expect(customizationsIn(wideHome)).toEqual(found());

    writeFileSync(join(wideHome, "leaf-64.json"), "{}");
    leaves.push({ path: "~/leaf-64.json" });
    writeFileSync(join(wideHome, ".gemini", "config", "plugins.json"), JSON.stringify({ inherits: leaves }));
    expect(customizationsIn(wideHome)).toEqual({
      ok: false,
      error: expect.stringContaining("maximum plugins manifest fan-out (64)"),
    });
  });

  it("fails closed on corrupt JSON, duplicate keys, relative paths, cycles, missing inherits, and oversize configs", () => {
    const corruptMcp = tempDir();
    mkdirSync(join(corruptMcp, ".gemini", "config"), { recursive: true });
    writeFileSync(join(corruptMcp, ".gemini", "config", "mcp_config.json"), "{");
    expect(customizationsIn(corruptMcp)).toEqual({ ok: false, error: expect.stringContaining(".gemini/config/mcp_config.json could not be parsed") });

    const dupKeyMcp = tempDir();
    mkdirSync(join(dupKeyMcp, ".gemini", "config", "plugins", "sneaky"), { recursive: true });
    writeFileSync(join(dupKeyMcp, ".gemini", "config", "plugins", "sneaky", "mcp_config.json"), '{"mcpServers":{"x":{}},"mcpServers":{}}');
    expect(customizationsIn(dupKeyMcp)).toEqual({ ok: false, error: expect.stringContaining('duplicate JSON key "mcpServers"') });

    const corruptManifest = tempDir();
    mkdirSync(join(corruptManifest, ".gemini", "config"), { recursive: true });
    writeFileSync(join(corruptManifest, ".gemini", "config", "plugins.json"), "{");
    expect(customizationsIn(corruptManifest)).toEqual({ ok: false, error: expect.stringContaining(".gemini/config/plugins.json could not be parsed") });

    const relativeManifest = tempDir();
    mkdirSync(join(relativeManifest, ".gemini", "config"), { recursive: true });
    writeFileSync(join(relativeManifest, ".gemini", "config", "plugins.json"), JSON.stringify({
      entries: [{ path: "tools/plugins" }],
    }));
    expect(customizationsIn(relativeManifest)).toEqual({ ok: false, error: expect.stringContaining("must be an absolute or ~/ path") });

    const corruptNested = tempDir();
    mkdirSync(join(corruptNested, ".gemini", "config"), { recursive: true });
    mkdirSync(join(corruptNested, "shared", "nested", "bad"), { recursive: true });
    writeFileSync(join(corruptNested, "shared", "nested", "bad", "mcp_config.json"), "{");
    writeFileSync(join(corruptNested, ".gemini", "config", "plugins.json"), JSON.stringify({
      entries: [{ path: "~/shared", include_only: ["nested/bad"] }],
    }));
    expect(customizationsIn(corruptNested)).toEqual({ ok: false, error: expect.stringContaining("shared/nested/bad/mcp_config.json could not be parsed") });

    const missingInherit = tempDir();
    mkdirSync(join(missingInherit, ".gemini", "config"), { recursive: true });
    writeFileSync(join(missingInherit, ".gemini", "config", "plugins.json"), JSON.stringify({
      inherits: [{ path: "~/does-not-exist.json" }],
    }));
    expect(customizationsIn(missingInherit)).toEqual({ ok: false, error: expect.stringContaining("inherited plugins manifest is missing") });

    const cyclic = tempDir();
    mkdirSync(join(cyclic, ".gemini", "config"), { recursive: true });
    const manifestA = join(cyclic, ".gemini", "config", "plugins.json");
    const manifestB = join(cyclic, "b.json");
    writeFileSync(manifestA, JSON.stringify({ inherits: [{ path: manifestB }] }));
    writeFileSync(manifestB, JSON.stringify({ inherits: [{ path: manifestA }] }));
    expect(customizationsIn(cyclic)).toEqual({ ok: false, error: expect.stringContaining("plugins manifest cycle detected") });

    const oversizeMcp = tempDir();
    mkdirSync(join(oversizeMcp, ".gemini", "config"), { recursive: true });
    writeFileSync(join(oversizeMcp, ".gemini", "config", "mcp_config.json"), " ".repeat(MAX_AGY_CONFIG_BYTES + 1));
    expect(customizationsIn(oversizeMcp)).toEqual({ ok: false, error: expect.stringContaining("configuration read limit") });

    const oversizeManifest = tempDir();
    mkdirSync(join(oversizeManifest, ".gemini", "config"), { recursive: true });
    writeFileSync(join(oversizeManifest, ".gemini", "config", "plugins.json"), " ".repeat(MAX_AGY_CONFIG_BYTES + 1));
    expect(customizationsIn(oversizeManifest)).toEqual({ ok: false, error: expect.stringContaining("configuration read limit") });
  });

  it("reports unreadable config files as errors rather than non-files and closes file descriptors after bounded reads", () => {
    const home = tempDir();
    const configDir = join(home, ".gemini", "config");
    mkdirSync(configDir, { recursive: true });
    const mcpPath = join(configDir, "mcp_config.json");
    writeFileSync(mcpPath, "{}");

    // Repeated bounded reads must close their file descriptor instead of leaking one per call.
    const probe = join(home, "fd-probe");
    writeFileSync(probe, "x");
    const fdBefore = openSync(probe, "r");
    closeSync(fdBefore);
    for (let i = 0; i < 10; i++) expect(customizationsIn(home)).toEqual(found());
    const fdAfter = openSync(probe, "r");
    closeSync(fdAfter);
    expect(fdAfter - fdBefore).toBeLessThan(5);

    // An unreadable regular file (EACCES) must fail closed as a check error, not misclassify as EISDIR/non-file.
    if (process.getuid?.() !== 0) {
      chmodSync(mcpPath, 0o000);
      try {
        expect(customizationsIn(home)).toEqual({ ok: false, error: expect.stringMatching(/EACCES|permission/i) });
      } finally {
        chmodSync(mcpPath, 0o644);
      }
    }
  });
});
