import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGY_GENERATED_MARKER, verifyAgyAgentDigest } from "../../../src/core/agy-plugin";
import agyInstallHandler, { installAgyPlugin, uninstallAgyPlugin } from "../../../src/handlers/helpers/agy-install";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../../..");

describe("helper agy-install / uninstall", () => {
  let root: string;

  beforeEach(() => {
    root = canonicalTempDir("loom-agy-install-");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("installs the complete Loom plugin atomically, supports idempotent reinstall, and uninstalls cleanly", () => {
    const target = join(root, ".agents", "plugins", "loom");
    const first = installAgyPlugin({ packageRoot: PACKAGE_ROOT, targetDir: target, includeGitignore: true });
    expect(first).toEqual({ kind: "passthrough" });

    expect(existsSync(join(target, "plugin.json"))).toBe(true);
    expect(existsSync(join(target, "assets", "logo.svg"))).toBe(true);
    expect(existsSync(join(target, "hooks.json"))).toBe(true);
    expect(existsSync(join(target, "mcp_config.json"))).toBe(false);
    expect(existsSync(join(target, ".gitignore"))).toBe(true);
    expect(existsSync(join(target, AGY_GENERATED_MARKER))).toBe(true);
    expect(existsSync(join(target, "skills", "wave-gate", "references", "full-runbook.md"))).toBe(true);

    const reviewer = readFileSync(join(target, "agents", "code-reviewer.md"), "utf8");
    expect(verifyAgyAgentDigest(reviewer)).toBe(true);
    expect(reviewer).not.toMatch(/^model:/m);

    // Reinstall succeeds over a generated plugin directory.
    const second = installAgyPlugin({ packageRoot: PACKAGE_ROOT, targetDir: target, includeGitignore: false });
    expect(second).toEqual({ kind: "passthrough" });
    expect(existsSync(join(target, ".gitignore"))).toBe(false);

    // Uninstall removes it cleanly.
    const removed = uninstallAgyPlugin(target);
    expect(removed).toEqual({ kind: "passthrough" });
    expect(existsSync(target)).toBe(false);

    // Uninstalling an absent directory is a no-op passthrough.
    expect(uninstallAgyPlugin(target)).toEqual({ kind: "passthrough" });
  });

  it("refuses to overwrite or uninstall a directory lacking .loom-generated", () => {
    const target = join(root, "hand-authored");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "plugin.json"), "{}", "utf8");

    const installed = installAgyPlugin({ packageRoot: PACKAGE_ROOT, targetDir: target, includeGitignore: false });
    expect(installed).toMatchObject({ kind: "error", message: expect.stringContaining(AGY_GENERATED_MARKER) });

    const removed = uninstallAgyPlugin(target);
    expect(removed).toMatchObject({ kind: "error", message: expect.stringContaining(AGY_GENERATED_MARKER) });
    expect(existsSync(join(target, "plugin.json"))).toBe(true);
  });

  it("refuses both live symlinks and dangling symlinks", () => {
    const real = join(root, "real-dir");
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, AGY_GENERATED_MARKER), "{}", "utf8");

    const liveLink = join(root, "live-link");
    symlinkSync(real, liveLink);
    expect(installAgyPlugin({ packageRoot: PACKAGE_ROOT, targetDir: liveLink, includeGitignore: false }))
      .toMatchObject({ kind: "error", message: expect.stringContaining("symlink") });
    expect(uninstallAgyPlugin(liveLink))
      .toMatchObject({ kind: "error", message: expect.stringContaining("symlink") });

    const danglingLink = join(root, "dangling-link");
    symlinkSync(join(root, "does-not-exist"), danglingLink);
    expect(installAgyPlugin({ packageRoot: PACKAGE_ROOT, targetDir: danglingLink, includeGitignore: false }))
      .toMatchObject({ kind: "error", message: expect.stringContaining("symlink") });
    expect(uninstallAgyPlugin(danglingLink))
      .toMatchObject({ kind: "error", message: expect.stringContaining("symlink") });
  });

  it("refuses symlinked parent ancestors and symlinked .loom-generated markers", () => {
    const outside = join(root, "outside");
    mkdirSync(outside, { recursive: true });
    const linkedPlugins = join(root, ".agents", "plugins");
    mkdirSync(join(root, ".agents"), { recursive: true });
    symlinkSync(outside, linkedPlugins);
    expect(installAgyPlugin({ packageRoot: PACKAGE_ROOT, targetDir: join(linkedPlugins, "loom"), includeGitignore: true }))
      .toMatchObject({ kind: "error", message: expect.stringContaining("symlink") });
    expect(installAgyPlugin({ packageRoot: PACKAGE_ROOT, targetDir: join(root, "outside", "loom"), anchorRoot: join(root, "anchor"), includeGitignore: false }))
      .toMatchObject({ kind: "error", message: expect.stringContaining("outside anchor") });

    const dir = join(root, "spoofed");
    mkdirSync(dir, { recursive: true });
    const fakeMarker = join(root, "marker.json");
    writeFileSync(fakeMarker, JSON.stringify({ schemaVersion: 1, generator: "loom" }), "utf8");
    symlinkSync(fakeMarker, join(dir, AGY_GENERATED_MARKER));
    expect(installAgyPlugin({ packageRoot: PACKAGE_ROOT, targetDir: dir, includeGitignore: false }))
      .toMatchObject({ kind: "error", message: expect.stringContaining(AGY_GENERATED_MARKER) });
    expect(uninstallAgyPlugin(dir))
      .toMatchObject({ kind: "error", message: expect.stringContaining(AGY_GENERATED_MARKER) });
  });

  it("validates CLI flags strictly: refuses --workspace without value, unknown flags, and --global + --workspace together", async () => {
    expect(await agyInstallHandler("", ["--workspace", "--uninstall"]))
      .toMatchObject({ kind: "error", message: expect.stringContaining("--workspace") });
    expect(await agyInstallHandler("", ["--workspace"]))
      .toMatchObject({ kind: "error", message: expect.stringContaining("--workspace") });
    expect(await agyInstallHandler("", ["--bogus"]))
      .toMatchObject({ kind: "error", message: expect.stringContaining("Unknown argument(s): --bogus") });
    expect(await agyInstallHandler("", ["--global", "--workspace", root]))
      .toMatchObject({ kind: "error", message: expect.stringContaining("not both") });
  });
});
