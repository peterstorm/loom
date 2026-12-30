import { afterEach, describe, expect, it } from "vitest";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import writeVerificationManifest from "../../src/handlers/helpers/write-verification-manifest";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { taskFixture } from "../fixtures/task-lifecycle";
import type { TaskGraph } from "../../src/types";
import { preI6DefaultVerificationManifest } from "../../src/core/verification-manifest";

const originalCwd = process.cwd();
const directories: string[] = [];

afterEach(() => {
  process.chdir(originalCwd);
  delete process.env.LOOM_STATE_PATH;
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  directories.length = 0;
});

function project(): { readonly root: string; readonly statePath: string } {
  const root = canonicalTempDir("loom-write-verification-manifest-");
  directories.push(root);
  const statePath = join(root, ".claude", "state", "active_task_graph.json");
  mkdirSync(dirname(statePath), { recursive: true });
  const graph: TaskGraph = {
    current_phase: "execute",
    verification_manifest: preI6DefaultVerificationManifest(),
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: null,
    plan_file: null,
    tasks: [],
    wave_gates: {},
  };
  writeFileSync(statePath, JSON.stringify(graph));
  process.env.LOOM_STATE_PATH = statePath;
  process.chdir(root);
  return { root, statePath };
}

function source(id = "project:test"): string {
  return JSON.stringify({
    schemaVersion: 1,
    kind: "loom-verification-manifest",
    checks: [{
      id,
      scope: "wave",
      executable: "bun",
      args: ["test"],
      cwd: ".",
      timeoutMs: 60_000,
      report: { kind: "not-required" },
    }],
  });
}

function manifestPath(root: string): string {
  return join(root, ".loom", "verification-manifest.json");
}

function installedCheckIds(root: string): readonly string[] {
  const installed = JSON.parse(readFileSync(manifestPath(root), "utf-8")) as {
    readonly checks: readonly { readonly id: string }[];
  };
  return installed.checks.map((check) => check.id);
}

describe("write-verification-manifest", () => {
  it("validates and installs canonical operator authority before task population", async () => {
    const { root } = project();

    expect((await writeVerificationManifest(source(), [])).kind).toBe("passthrough");

    expect(installedCheckIds(root)).toEqual(["project:test"]);
    expect((await writeVerificationManifest(source(), [])).kind).toBe("passthrough");
  });

  it("fails closed on invalid input without creating authority", async () => {
    const { root } = project();

    const result = await writeVerificationManifest("{not-json", []);

    expect(result.kind).toBe("error");
    expect(() => readFileSync(join(root, ".loom", "verification-manifest.json"))).toThrow();
  });

  it("refuses to overwrite different installed authority and names --replace", async () => {
    const { root } = project();
    expect((await writeVerificationManifest(source(), [])).kind).toBe("passthrough");
    const before = readFileSync(manifestPath(root), "utf-8");

    const result = await writeVerificationManifest(source("project:typecheck"), []);

    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toContain("refusing overwrite");
      expect(result.message).toContain("--replace");
    }
    expect(readFileSync(manifestPath(root), "utf-8")).toBe(before);
  });

  it("treats an installed manifest that differs only in formatting as the same authority", async () => {
    const { root } = project();
    mkdirSync(join(root, ".loom"));
    const handWritten = JSON.stringify(JSON.parse(source()), null, 7);
    writeFileSync(manifestPath(root), handWritten);

    expect((await writeVerificationManifest(source(), [])).kind).toBe("passthrough");
    expect(readFileSync(manifestPath(root), "utf-8")).toBe(handWritten);
  });

  it("replaces different authority with --replace before task population, leaving no staged file", async () => {
    const { root } = project();
    expect((await writeVerificationManifest(source(), [])).kind).toBe("passthrough");

    const result = await writeVerificationManifest(source("project:typecheck"), ["--replace"]);

    expect(result.kind).toBe("passthrough");
    expect(installedCheckIds(root)).toEqual(["project:typecheck"]);
    expect(readdirSync(join(root, ".loom"))).toEqual(["verification-manifest.json"]);
  });

  it("replaces an invalid installed manifest only with --replace", async () => {
    const { root } = project();
    mkdirSync(join(root, ".loom"));
    writeFileSync(manifestPath(root), "{broken");

    const refused = await writeVerificationManifest(source(), []);
    expect(refused.kind).toBe("error");
    if (refused.kind === "error") expect(refused.message).toContain("not a valid verification manifest");
    expect(readFileSync(manifestPath(root), "utf-8")).toBe("{broken");

    expect((await writeVerificationManifest(source(), ["--replace"])).kind).toBe("passthrough");
    expect(installedCheckIds(root)).toEqual(["project:test"]);
  });

  it("refuses unknown arguments without touching the manifest", async () => {
    const { root } = project();

    const result = await writeVerificationManifest(source(), ["--replce"]);

    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toContain("unexpected arguments");
    expect(() => readFileSync(manifestPath(root))).toThrow();
  });

  it("refuses to replace through a symlinked manifest file", async () => {
    const { root } = project();
    mkdirSync(join(root, ".loom"));
    const outside = join(root, "outside.json");
    writeFileSync(outside, source());
    symlinkSync(outside, manifestPath(root));

    const result = await writeVerificationManifest(source("project:typecheck"), ["--replace"]);

    expect(result.kind).toBe("error");
    expect(readFileSync(outside, "utf-8")).toBe(source());
  });

  it("refuses mutation after task population, with or without --replace", async () => {
    const { statePath } = project();
    const graph = JSON.parse(readFileSync(statePath, "utf-8")) as TaskGraph;
    writeFileSync(statePath, JSON.stringify({
      ...graph,
      tasks: [taskFixture({
        id: "T1",
        description: "implement",
        agent: "code-implementer-agent",
        wave: 1,
        status: "pending",
        depends_on: [],
      })],
    }));

    for (const args of [[], ["--replace"]]) {
      const result = await writeVerificationManifest(source(), args);

      expect(result.kind).toBe("error");
      if (result.kind === "error") expect(result.message).toContain("already frozen");
    }
  });

  describe("without a TaskGraph (ADR-0224)", () => {
    /** A repository only reviewed: `LOOM_STATE_PATH` names a graph that does not exist. */
    function reviewedOnly(): string {
      const { root, statePath } = project();
      rmSync(statePath);
      execFileSync("git", ["init", "-q"], { cwd: root });
      return root;
    }

    it("installs at the root of the Git repository the command runs in", async () => {
      const root = reviewedOnly();
      mkdirSync(join(root, "packages", "one"), { recursive: true });
      process.chdir(join(root, "packages", "one"));

      expect((await writeVerificationManifest(source(), [])).kind).toBe("passthrough");
      expect(installedCheckIds(root)).toEqual(["project:test"]);
    });

    it("still replaces different authority only with --replace", async () => {
      const root = reviewedOnly();
      await writeVerificationManifest(source(), []);

      expect(await writeVerificationManifest(source("project:other"), [])).toMatchObject({ kind: "error" });
      expect(installedCheckIds(root)).toEqual(["project:test"]);
      expect((await writeVerificationManifest(source("project:other"), ["--replace"])).kind).toBe("passthrough");
      expect(installedCheckIds(root)).toEqual(["project:other"]);
    });

    it("refuses outside a Git repository", async () => {
      const { root, statePath } = project();
      rmSync(statePath);

      expect(await writeVerificationManifest(source(), [])).toMatchObject({ kind: "error", message: expect.stringContaining("no TaskGraph governs this directory") });
      expect(() => readFileSync(manifestPath(root))).toThrow();
    });

    it("does not take a TaskGraph it cannot read for none", async () => {
      const { root, statePath } = project();
      execFileSync("git", ["init", "-q"], { cwd: root });
      writeFileSync(statePath, "{broken");

      expect(await writeVerificationManifest(source(), [])).toMatchObject({ kind: "error", message: expect.stringContaining(`Cannot read task graph at ${statePath}: Corrupt state file`) });
      expect(() => readFileSync(manifestPath(root))).toThrow();
    });
  });

  describe("report paths", () => {
    const report = ".loom/completion-reports/unit.junit.xml";
    const reportingSource = JSON.stringify({
      schemaVersion: 1,
      kind: "loom-verification-manifest",
      checks: [{
        id: "project:unit",
        scope: "wave",
        executable: "bun",
        args: ["test", "--reporter=junit", `--reporter-outfile=${report}`],
        cwd: ".",
        timeoutMs: 60_000,
        report: { kind: "required-file", path: report },
      }],
    });

    function gitProject(ignoreRules: string | null): string {
      const { root } = project();
      execFileSync("git", ["init", "-q"], { cwd: root });
      if (ignoreRules !== null) writeFileSync(join(root, ".gitignore"), ignoreRules);
      return root;
    }

    it("installs when every report path is Git-ignored", async () => {
      const root = gitProject(".loom/completion-reports/\n");

      expect((await writeVerificationManifest(reportingSource, [])).kind).toBe("passthrough");
      expect(installedCheckIds(root)).toEqual(["project:unit"]);
    });

    it("refuses, naming the path and the rule, when a report path is not Git-ignored", async () => {
      const root = gitProject(null);

      const result = await writeVerificationManifest(reportingSource, []);

      expect(result.kind).toBe("error");
      if (result.kind === "error") {
        expect(result.message).toContain(report);
        expect(result.message).toContain("`.loom/completion-reports/`");
      }
      expect(() => readFileSync(manifestPath(root))).toThrow();
    });

    it("names only the report paths the project does not ignore", async () => {
      const other = ".loom/completion-reports/other.junit.xml";
      const root = gitProject(`${report}\n`);
      const mixed = JSON.parse(reportingSource) as { checks: Array<Record<string, unknown>> };
      mixed.checks.push({
        ...mixed.checks[0],
        id: "project:other",
        args: ["test", "--reporter=junit", `--reporter-outfile=${other}`],
        report: { kind: "required-file", path: other },
      });

      const result = await writeVerificationManifest(JSON.stringify(mixed), []);

      expect(result.kind).toBe("error");
      if (result.kind === "error") {
        expect(result.message).toContain(`Not ignored: ${other}.`);
        expect(result.message).not.toContain(`${report},`);
      }
      expect(() => readFileSync(manifestPath(root))).toThrow();
    });

    it("refuses when Git answers but could not read a rule file", async () => {
      const root = gitProject(null);
      writeFileSync(join(root, "rules"), "");
      // Git does not follow a linked .gitignore: it says so on stderr, and still exits 0.
      symlinkSync("rules", join(root, ".gitignore"));
      writeFileSync(join(root, ".git", "info", "exclude"), ".loom/completion-reports/\n");

      const result = await writeVerificationManifest(reportingSource, []);

      expect(result).toMatchObject({ kind: "error", message: expect.stringMatching(/cannot tell whether report path.*\.gitignore/s) });
      expect(() => readFileSync(manifestPath(root))).toThrow();
    });

    it("refuses when it cannot tell, outside a Git repository", async () => {
      const { root } = project();

      const result = await writeVerificationManifest(reportingSource, []);

      expect(result.kind).toBe("error");
      if (result.kind === "error") expect(result.message).toContain("cannot tell whether report path");
      expect(() => readFileSync(manifestPath(root))).toThrow();
    });
  });

  it("refuses a symlinked manifest directory", async () => {
    const { root } = project();
    const outside = join(root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(root, ".loom"));

    const result = await writeVerificationManifest(source(), []);

    expect(result.kind).toBe("error");
    expect(() => readFileSync(join(outside, "verification-manifest.json"))).toThrow();
  });
});
