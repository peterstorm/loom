import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { waveFrozenSource } from "../../../src/core/wave-frozen-source";
import { observeReviewedWorkspace } from "../../../src/handlers/helpers/reviewed-workspace";
import { taskFixture } from "../../fixtures/task-lifecycle";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import type { ResolvedBaseDirectory } from "../../../src/utils/no-follow-fs";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function repository(): ResolvedBaseDirectory {
  const root = canonicalTempDir("loom-reviewed-workspace-");
  roots.push(root);
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  mkdirSync(join(root, "calibration", "run"), { recursive: true });
  writeFileSync(join(root, ".gitignore"), "*.log\n");
  writeFileSync(join(root, "calibration", "run", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "calibration", "run", "removed.ts"), "export const r = 1;\n");
  writeFileSync(join(root, "src.ts"), "export const s = 1;\n");
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["-c", "user.name=Loom Test", "-c", "user.email=loom@example.test", "commit", "--quiet", "-m", "seed"], { cwd: root });
  return root;
}

const task = (fileList: string[]) => taskFixture({
  id: "T13", description: "observe", agent: "code-implementer-agent", wave: 1,
  status: "implemented", depends_on: [], file_list: fileList,
});

describe("observeReviewedWorkspace", () => {
  it("freezes a declared directory as its Git-visible leaf files", () => {
    // Production regression: the Wave Gate threw "reviewed artifact must be a
    // regular file" while building review requests for a directory artifact.
    const root = repository();
    const [before] = observeReviewedWorkspace([task(["calibration/run", "src.ts"])], root);
    expect(before?.scope).toEqual(["calibration/run", "src.ts"]);

    writeFileSync(join(root, "calibration", "run", "new.ts"), "export const n = 1;\n");
    writeFileSync(join(root, "calibration", "run", "debug.log"), "ignored\n");
    unlinkSync(join(root, "calibration", "run", "removed.ts"));
    symlinkSync("a.ts", join(root, "calibration", "run", "link.ts"));
    const [after] = observeReviewedWorkspace([task(["calibration/run", "src.ts"])], root);
    expect(after?.headSha).not.toBe(before?.headSha);
    const files = waveFrozenSource(after!).files;
    expect(files.map(({ path, kind }) => [path, kind])).toEqual([
      ["calibration/run/a.ts", "text"],
      ["calibration/run/link.ts", "text"],
      ["calibration/run/new.ts", "text"],
      ["calibration/run/removed.ts", "absent"],
      ["src.ts", "text"],
    ]);
    expect(files[1]).toMatchObject({ content: "a.ts" });
  });

  it("treats a declared directory with no Git-visible leaf as absent", () => {
    const root = repository();
    mkdirSync(join(root, "empty"));
    writeFileSync(join(root, "empty", "only.log"), "ignored\n");
    const [observed] = observeReviewedWorkspace([task(["empty"])], root);
    expect(observed?.artifacts).toEqual([{ path: "empty", contentBase64: null }]);
  });

  it("observes a declared path that is itself a symlink as its target text, never followed (ADR-0141)", () => {
    const root = repository();
    const outside = canonicalTempDir("loom-reviewed-workspace-target-");
    roots.push(outside);
    writeFileSync(join(outside, "secret.ts"), "export const secret = 1;\n");
    symlinkSync("src.ts", join(root, "alias.ts"));
    symlinkSync(join(outside, "secret.ts"), join(root, "external.ts"));
    symlinkSync("missing.ts", join(root, "dangling.ts"));
    const [observed] = observeReviewedWorkspace([task(["alias.ts", "dangling.ts", "external.ts"])], root);
    expect(waveFrozenSource(observed!).files.map(({ path, kind, ...rest }) => [path, kind, "content" in rest ? rest.content : null]))
      .toEqual([
        ["alias.ts", "text", "src.ts"],
        ["dangling.ts", "text", "missing.ts"],
        ["external.ts", "text", join(outside, "secret.ts")],
      ]);

    // Retargeting and deleting the link both move the reviewed identity.
    unlinkSync(join(root, "alias.ts"));
    symlinkSync("calibration/run/a.ts", join(root, "alias.ts"));
    const [retargeted] = observeReviewedWorkspace([task(["alias.ts", "dangling.ts", "external.ts"])], root);
    expect(retargeted?.headSha).not.toBe(observed?.headSha);
    unlinkSync(join(root, "alias.ts"));
    const [deleted] = observeReviewedWorkspace([task(["alias.ts", "dangling.ts", "external.ts"])], root);
    expect(deleted?.artifacts[0]).toEqual({ path: "alias.ts", contentBase64: null });
  });

  it("still refuses a declared path below a symlinked directory", () => {
    const root = repository();
    symlinkSync("calibration", join(root, "linked"), "dir");
    expect(() => observeReviewedWorkspace([task(["linked/run/a.ts"])], root)).toThrow("must not traverse a symlink");
  });

  it("reads a declared file named through a symlink to the repository as the repository's own (ADR-0116)", () => {
    const root = repository();
    const outside = canonicalTempDir("loom-reviewed-workspace-alias-");
    roots.push(outside);
    const alias = join(outside, "checkout");
    symlinkSync(root, alias);
    const [observed] = observeReviewedWorkspace([task([join(alias, "src.ts"), join(alias, "calibration", "run")])], root);
    expect(observed?.scope).toEqual(["calibration/run", "src.ts"]);
    const files = waveFrozenSource(observed!).files;
    expect(files.map(({ path, kind }) => [path, kind])).toEqual([
      ["calibration/run/a.ts", "text"],
      ["calibration/run/removed.ts", "text"],
      ["src.ts", "text"],
    ]);
    expect(files[2]).toMatchObject({ content: "export const s = 1;\n" });
  });
});
