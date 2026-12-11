import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import {
  parseWaveArg,
  resolveLintTargets,
  aggregateResults,
  lintFiles,
  runFullTierWaveLint,
  lintSelectedWave,
  restoredPathsNote,
  waveLintPaths,
  observeLintRuleDigests,
  lintRuntimeSkewNote,
  type FileLintResult,
} from "../../../src/handlers/helpers/lint-wave-gate";
import type { Task, TaskCommonMetadata } from "../../../src/types";
import { satisfiedProof, taskFixture } from "../../fixtures/task-lifecycle";
import { committedRepository, git, gitResult } from "../../fixtures/git-repository";
import { sha256Bytes } from "../../../src/core/digest";
import type { LintResult } from "../../../src/linter/types";
import { formatOutput } from "../../../src/linter/formatter";
import type { ResolvedBaseDirectory } from "../../../src/utils/no-follow-fs";

// --- Test helpers ---

const baseTask: Task = {
  id: "T1",
  description: "test task",
  agent: "code-implementer-agent",
  wave: 1,
  status: "implemented",
  proof: satisfiedProof([]),
  depends_on: [],
};

function makeTask(overrides: Partial<TaskCommonMetadata> = {}): Task {
  return taskFixture({ ...baseTask, ...overrides });
}

function makeFileLintResult(file: string, result: LintResult): FileLintResult {
  return { file, result, output: formatOutput(result, file) };
}

// --- parseWaveArg ---

describe("parseWaveArg", () => {
  it("returns null when no --wave arg present", () => {
    expect(parseWaveArg([])).toBeNull();
    expect(parseWaveArg(["--other", "val"])).toBeNull();
  });

  it("parses --wave N correctly", () => {
    expect(parseWaveArg(["--wave", "3"])).toBe(3);
    expect(parseWaveArg(["--other", "x", "--wave", "5"])).toBe(5);
  });

  it("returns null when --wave has no value", () => {
    expect(parseWaveArg(["--wave"])).toBeNull();
  });

  it("throws for non-numeric --wave value", () => {
    expect(() => parseWaveArg(["--wave", "abc"])).toThrow("Invalid --wave value");
  });

  it("throws for negative --wave value", () => {
    expect(() => parseWaveArg(["--wave", "-1"])).toThrow("Invalid --wave value");
  });

  it("throws for fractional --wave value", () => {
    expect(() => parseWaveArg(["--wave", "3.5"])).toThrow("Invalid --wave value");
  });

  it("throws for zero --wave value", () => {
    expect(() => parseWaveArg(["--wave", "0"])).toThrow("Invalid --wave value");
  });

  it("returns valid positive integer", () => {
    expect(parseWaveArg(["--wave", "2"])).toBe(2);
  });
});

// --- repository-confined lint targets ---

describe("resolveLintTargets", () => {
  it("canonicalizes absolute in-repo paths and skips deleted files", () => {
    const root = canonicalTempDir("loom-lint-targets-");
    try {
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "src", "a.ts"), "export {};\n");
      expect(resolveLintTargets(root, [join(root, "src", "a.ts"), "./src/a.ts", "src/deleted.ts"]))
        .toEqual([join(root, "src", "a.ts")]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("re-spells an absolute target named through a symlink to the root onto the root (ADR-0116)", () => {
    // The root is resolved physically; a declared file may still spell the
    // repository through a symlink (macOS `/var/…`, a symlinked `~/dev`).
    const root = canonicalTempDir("loom-lint-respell-");
    const aliasParent = canonicalTempDir("loom-lint-respell-alias-");
    try {
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "src", "a.ts"), "export {};\n");
      symlinkSync(root, join(aliasParent, "repo"));
      expect(resolveLintTargets(root, [join(aliasParent, "repo", "src", "a.ts")])).toEqual([join(root, "src", "a.ts")]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(aliasParent, { recursive: true, force: true });
    }
  });

  it("re-spells a declared directory named through a symlink to the root before listing its leaves", () => {
    const root = canonicalTempDir("loom-lint-respell-directory-");
    const aliasParent = canonicalTempDir("loom-lint-respell-directory-alias-");
    try {
      mkdirSync(join(root, "calibration", "pilot"), { recursive: true });
      writeFileSync(join(root, "calibration", "pilot", "a.ts"), "export {};\n");
      writeFileSync(join(root, "calibration", "pilot", "b.ts"), "export {};\n");
      symlinkSync(root, join(aliasParent, "repo"));
      const listed: Array<readonly [string, string]> = [];
      const recordingLeaves = (base: string, directory: string): readonly string[] => {
        listed.push([base, directory]);
        return ["calibration/pilot/a.ts", "calibration/pilot/b.ts"];
      };

      expect(resolveLintTargets(root, [join(aliasParent, "repo", "calibration", "pilot")], recordingLeaves)).toEqual([
        join(root, "calibration", "pilot", "a.ts"),
        join(root, "calibration", "pilot", "b.ts"),
      ]);
      expect(listed).toEqual([[root, "calibration/pilot"]]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(aliasParent, { recursive: true, force: true });
    }
  });

  it("rejects external and symlink-traversing transcript paths before lint reads", () => {
    const root = canonicalTempDir("loom-lint-root-");
    const outside = canonicalTempDir("loom-lint-outside-");
    try {
      writeFileSync(join(outside, "secret.ts"), "secret\n");
      symlinkSync(outside, join(root, "linked"));
      expect(() => resolveLintTargets(root, [join(outside, "secret.ts")]))
        .toThrow("must identify a file inside the repository");
      expect(() => resolveLintTargets(root, ["linked/secret.ts"]))
        .toThrow("must not traverse a symlink");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("lints nothing for a written path that is itself a symlink, and never follows it (ADR-0141)", () => {
    const root = canonicalTempDir("loom-lint-root-");
    const outside = canonicalTempDir("loom-lint-outside-");
    try {
      writeFileSync(join(outside, "secret.ts"), "secret\n");
      writeFileSync(join(root, "kept.ts"), "export const kept = 1;\n");
      symlinkSync(join(outside, "secret.ts"), join(root, "external.ts"));
      symlinkSync("kept.ts", join(root, "alias.ts"));
      expect(resolveLintTargets(root, ["external.ts", "alias.ts", "kept.ts"])).toEqual([join(root, "kept.ts")]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("lints a directory artifact as its Git-visible regular files", () => {
    // Production regression: a Wave whose Task declared a directory artifact
    // blocked the completion suite with "lint target must be a regular file".
    const root = canonicalTempDir("loom-lint-directory-");
    try {
      git(root, ["init", "--quiet"]);
      mkdirSync(join(root, "calibration", "pilot", "cache"), { recursive: true });
      writeFileSync(join(root, ".gitignore"), "calibration/pilot/cache/\n");
      writeFileSync(join(root, "calibration", "pilot", "tracked.ts"), "export {};\n");
      git(root, ["add", "."]);
      git(root, ["-c", "user.name=Loom Test", "-c", "user.email=loom@example.test", "commit", "--quiet", "-m", "seed"]);
      writeFileSync(join(root, "calibration", "pilot", "untracked.ts"), "export {};\n");
      writeFileSync(join(root, "calibration", "pilot", "cache", "ignored.ts"), "export {};\n");
      symlinkSync("tracked.ts", join(root, "calibration", "pilot", "alias.ts"));

      expect(resolveLintTargets(root, ["calibration/pilot", "calibration/pilot/tracked.ts"])).toEqual([
        join(root, "calibration", "pilot", "tracked.ts"),
        join(root, "calibration", "pilot", "untracked.ts"),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails closed when a directory artifact's files cannot be listed", () => {
    const root = canonicalTempDir("loom-lint-listing-");
    try {
      mkdirSync(join(root, "calibration"));
      expect(() => resolveLintTargets(root, ["calibration"], () => {
        throw new Error("git index unreadable");
      })).toThrow("git index unreadable");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// --- lintFiles ---

describe("lintFiles", () => {
  it("returns empty array for empty input", () => {
    const results = lintFiles([], "/rules", null);
    expect(results).toEqual([]);
  });

  it("calls lintFn with full tier for each file", () => {
    const calls: Array<{ file: string; tier: string; defaultDir: string; projectDir: string | null }> = [];
    const mockLintFn = (file: string, tier: "full", defaultDir: string, projectDir: string | null): LintResult => {
      calls.push({ file, tier, defaultDir, projectDir });
      return { kind: "pass" };
    };

    lintFiles(["a.ts", "b.ts"], "/default-rules", "/project-rules", mockLintFn);

    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({ file: "a.ts", tier: "full", defaultDir: "/default-rules", projectDir: "/project-rules" });
    expect(calls[1]).toEqual({ file: "b.ts", tier: "full", defaultDir: "/default-rules", projectDir: "/project-rules" });
  });

  it("returns FileLintResult with correct structure", () => {
    const mockLintFn = (): LintResult => ({ kind: "pass" });
    const results = lintFiles(["a.ts"], "/rules", null, mockLintFn);

    expect(results).toHaveLength(1);
    expect(results[0].file).toBe("a.ts");
    expect(results[0].result).toEqual({ kind: "pass" });
    expect(results[0].output).toEqual({ status: "pass", file: "a.ts" });
  });

  it("collects violation results correctly", () => {
    const mockLintFn = (): LintResult => ({
      kind: "violations",
      violations: [{ rule: "no-console", file: "a.ts", line: 5, text: "console.log(x)", fixHint: "Remove console" }],
    });
    const results = lintFiles(["a.ts"], "/rules", null, mockLintFn);

    expect(results[0].result.kind).toBe("violations");
    expect(results[0].output.status).toBe("fail");
  });

  it("collects error results correctly", () => {
    const mockLintFn = (): LintResult => ({ kind: "error", message: "Rule load failed" });
    const results = lintFiles(["a.ts"], "/rules", null, mockLintFn);

    expect(results[0].result.kind).toBe("error");
    expect(results[0].output.status).toBe("error");
  });
});

// --- aggregateResults ---

describe("aggregateResults", () => {
  it("returns allow for empty results", () => {
    expect(aggregateResults([])).toEqual({ kind: "allow" });
  });

  it("returns allow when all files pass", () => {
    const results: FileLintResult[] = [
      makeFileLintResult("a.ts", { kind: "pass" }),
      makeFileLintResult("b.ts", { kind: "pass" }),
    ];
    expect(aggregateResults(results)).toEqual({ kind: "allow" });
  });

  it("returns block when any file has violations", () => {
    const results: FileLintResult[] = [
      makeFileLintResult("a.ts", { kind: "pass" }),
      makeFileLintResult("b.ts", {
        kind: "violations",
        violations: [{ rule: "no-console", file: "b.ts", line: 1, text: "console.log()", fixHint: "Remove" }],
      }),
    ];
    const result = aggregateResults(results);
    expect(result.kind).toBe("block");
    if (result.kind === "block") {
      expect(result.message).toContain("WAVE-GATE LINT");
      expect(result.message).toContain("1 file(s) failed");
      expect(result.message).toContain("no-console");
      expect(result.message).toContain("b.ts");
    }
  });

  it("returns block when any file has an error", () => {
    const results: FileLintResult[] = [
      makeFileLintResult("a.ts", { kind: "pass" }),
      makeFileLintResult("c.ts", { kind: "error", message: "Failed to read rules" }),
    ];
    const result = aggregateResults(results);
    expect(result.kind).toBe("block");
    if (result.kind === "block") {
      expect(result.message).toContain("WAVE-GATE LINT");
      expect(result.message).toContain("1 file(s) failed");
      expect(result.message).toContain("Failed to read rules");
    }
  });

  it("aggregates multiple failures", () => {
    const results: FileLintResult[] = [
      makeFileLintResult("a.ts", {
        kind: "violations",
        violations: [{ rule: "no-todo", file: "a.ts", line: 3, text: "// TODO", fixHint: "Fix it" }],
      }),
      makeFileLintResult("b.ts", { kind: "error", message: "Boom" }),
      makeFileLintResult("c.ts", { kind: "pass" }),
    ];
    const result = aggregateResults(results);
    expect(result.kind).toBe("block");
    if (result.kind === "block") {
      expect(result.message).toContain("2 file(s) failed");
      expect(result.message).toContain("a.ts");
      expect(result.message).toContain("b.ts");
      expect(result.message).not.toContain("c.ts");
    }
  });

  it("includes violation details in block message", () => {
    const results: FileLintResult[] = [
      makeFileLintResult("src/index.ts", {
        kind: "violations",
        violations: [
          { rule: "no-console", file: "src/index.ts", line: 10, text: "console.log('debug')", fixHint: "Use logger instead" },
          { rule: "no-any", file: "src/index.ts", line: 20, text: "const x = untypedValue", fixHint: "Use explicit type" },
        ],
      }),
    ];
    const result = aggregateResults(results);
    expect(result.kind).toBe("block");
    if (result.kind === "block") {
      expect(result.message).toContain("no-console");
      expect(result.message).toContain("line 10");
      expect(result.message).toContain("no-any");
      expect(result.message).toContain("line 20");
      expect(result.message).toContain("Use logger instead");
    }
  });
});

// --- batch lint path (production: rules loaded once) ---

describe("lintFiles batch path", () => {
  it("assembles each FileLintResult from the batch result, in input order", () => {
    const root = canonicalTempDir("loom-lint-batch-");
    try {
      const rules = join(root, "rules");
      mkdirSync(rules);
      writeFileSync(join(root, "b.ts"), "export {};\n");
      writeFileSync(join(root, "a.ts"), "export {};\n");
      const files = [join(root, "b.ts"), join(root, "a.ts")];
      const results = lintFiles(files, rules, null);
      expect(results.map(({ file }) => file)).toEqual(files);
      for (const { file, result, output } of results) {
        expect(output).toEqual(formatOutput(result, file));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// --- engine-error block (fail closed) ---

describe("runFullTierWaveLint", () => {
  it("allows a Wave that modified nothing", () => {
    expect(runFullTierWaveLint([makeTask()])).toEqual({ kind: "allow" });
  });

  it("converts a target-resolution failure into the WAVE-GATE LINT ENGINE ERROR block", () => {
    const outside = canonicalTempDir("loom-lint-engine-error-");
    try {
      writeFileSync(join(outside, "secret.ts"), "export {};\n");
      const result = runFullTierWaveLint([makeTask({ files_modified: [join(outside, "secret.ts")] })]);
      expect(result.kind).toBe("block");
      if (result.kind === "block") {
        expect(result.message).toMatch(/^🚫 WAVE-GATE LINT ENGINE ERROR: .*must identify a file inside the repository/);
      }
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

// --- lint runtime skew (issue #57 D6) ---

/** Write `files` (root-relative path → contents) under a fresh temp root. */
function ruleTree(prefix: string, files: Readonly<Record<string, string>>): string {
  const root = canonicalTempDir(prefix);
  for (const [relative, contents] of Object.entries(files)) {
    const absolute = join(root, relative);
    mkdirSync(join(absolute, ".."), { recursive: true });
    writeFileSync(absolute, contents);
  }
  return root;
}

const LOOM_RULES = {
  "lint-rules/no-console-log.json": '{"name":"no-console-log"}',
  "engine/src/linter/index.ts": "export {};\n",
  "engine/src/linter/programmatic/no-cross-boundary-imports.ts": "export const allow = [];\n",
} as const;

describe("observeLintRuleDigests", () => {
  it("is null for a repository that carries no programmatic linter", () => {
    const root = ruleTree("loom-skew-none-", { "lint-rules/no-console-log.json": "{}", "src/a.ts": "export {};\n" });
    try {
      expect(observeLintRuleDigests(root)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("digests exactly the rule files the linter loads: top-level declarative .json and nested programmatic .ts", () => {
    const root = ruleTree("loom-skew-tree-", {
      ...LOOM_RULES,
      "engine/src/linter/README.md": "docs",
      "lint-rules/notes.txt": "x",
      // The loader reads lint-rules/ one level deep and reserves config.json.
      "lint-rules/nested/extra.json": "{}",
      "lint-rules/config.json": "{}",
    });
    try {
      // A symlinked rule is loaded through its target, so it is rule code too.
      symlinkSync(join(root, "engine/src/linter/index.ts"), join(root, "engine/src/linter/linked.ts"));
      symlinkSync(join(root, "lint-rules/no-console-log.json"), join(root, "lint-rules/aliased.json"));
      const digests = observeLintRuleDigests(root);
      expect([...(digests?.keys() ?? [])].sort()).toEqual([
        ...Object.keys(LOOM_RULES), "engine/src/linter/linked.ts", "lint-rules/aliased.json",
      ].sort());
      expect(digests?.get("engine/src/linter/linked.ts")).toBe(digests?.get("engine/src/linter/index.ts"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("treats a missing lint-rules directory beside a present linter as no declarative rules", () => {
    const root = ruleTree("loom-skew-no-declarative-", { "engine/src/linter/index.ts": "export {};\n" });
    try {
      expect([...(observeLintRuleDigests(root)?.keys() ?? [])]).toEqual(["engine/src/linter/index.ts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("lintRuntimeSkewNote", () => {
  it("says nothing when the branch carries the runtime's exact rules, or no rules at all", () => {
    const runtime = ruleTree("loom-skew-runtime-", LOOM_RULES);
    const same = ruleTree("loom-skew-same-", LOOM_RULES);
    const project = ruleTree("loom-skew-project-", { "src/a.ts": "export {};\n" });
    try {
      expect(lintRuntimeSkewNote(same, runtime)).toBeNull();
      expect(lintRuntimeSkewNote(project, runtime)).toBeNull();
    } finally {
      for (const root of [runtime, same, project]) rmSync(root, { recursive: true, force: true });
    }
  });

  it("names the rule file a branch changed, and the runtime the lint actually ran", () => {
    const runtime = ruleTree("loom-skew-runtime-", LOOM_RULES);
    const branch = ruleTree("loom-skew-branch-", {
      ...LOOM_RULES,
      "engine/src/linter/programmatic/no-cross-boundary-imports.ts": "export const allow = ['node:crypto'];\n",
    });
    try {
      const note = lintRuntimeSkewNote(branch, runtime);
      expect(note).toContain(`loaded runtime's lint rules (${runtime})`);
      expect(note).toContain("engine/src/linter/programmatic/no-cross-boundary-imports.ts");
      expect(note).not.toContain("lint-rules/no-console-log.json");
    } finally {
      for (const root of [runtime, branch]) rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports, rather than hides, a runtime it cannot compare", () => {
    const runtime = ruleTree("loom-skew-broken-runtime-", { "lint-rules/no-console-log.json": "{}" });
    const branch = ruleTree("loom-skew-branch-", LOOM_RULES);
    try {
      expect(lintRuntimeSkewNote(branch, runtime)).toBe(
        `Lint runtime skew could not be checked: the loaded runtime at ${runtime} carries no engine/src/linter.`,
      );
    } finally {
      for (const root of [runtime, branch]) rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("runFullTierWaveLint under runtime skew", () => {
  it("leads a rule refusal with the skew note when the Loom checkout's rules differ from the runtime's", () => {
    const runtime = ruleTree("loom-skew-runtime-", LOOM_RULES);
    const branch = ruleTree("loom-skew-gated-", {
      "engine/src/linter/index.ts": "export const changed = true;\n",
      "src/noisy.ts": "export function noisy(): void {\n  console.log(\"debug\");\n}\n",
    });
    const previous = process.cwd();
    try {
      git(branch, ["init", "-q"]);
      process.chdir(branch);
      const result = runFullTierWaveLint([makeTask({ files_modified: ["src/noisy.ts"] })], runtime);
      expect(result.kind).toBe("block");
      if (result.kind !== "block") return;
      expect(result.message).toContain("no-console-log");
      expect(result.message).toContain("runtime skew, not a code defect");
      expect(result.message).toContain("engine/src/linter/index.ts");
    } finally {
      process.chdir(previous);
      for (const root of [runtime, branch]) rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves a refusal of a project that is not a Loom checkout exactly as the rules wrote it", () => {
    const branch = ruleTree("loom-skew-project-", {
      "src/noisy.ts": "export function noisy(): void {\n  console.log(\"debug\");\n}\n",
    });
    const previous = process.cwd();
    try {
      git(branch, ["init", "-q"]);
      process.chdir(branch);
      const result = runFullTierWaveLint([makeTask({ files_modified: ["src/noisy.ts"] })]);
      expect(result.kind).toBe("block");
      if (result.kind === "block") expect(result.message).not.toContain("⚠");
    } finally {
      process.chdir(previous);
      rmSync(branch, { recursive: true, force: true });
    }
  });
});

// Resolved from this file, not the runner's cwd, so the suite passes from any launch directory.
const ENGINE_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const CLI_PATH = join(ENGINE_ROOT, "src", "cli.ts");

describe("lint-wave-gate handler", () => {
  const cli = (statePath: string) =>
    spawnSync("bun", [CLI_PATH, "helper", "lint-wave-gate"], {
      cwd: ENGINE_ROOT,
      encoding: "utf-8",
      env: { ...process.env, LOOM_STATE_PATH: statePath, PI_CODING_AGENT: "" },
    });

  it("fails closed with the engine-error block when the task graph cannot be loaded", () => {
    const dir = canonicalTempDir("loom-lint-handler-");
    try {
      const statePath = join(dir, "active_task_graph.json");
      writeFileSync(statePath, '{"current_phase":');
      const run = cli(statePath);
      expect(run.status).toBe(2);
      expect(run.stdout + run.stderr)
        .toContain(`🚫 WAVE-GATE LINT ENGINE ERROR: Corrupt state file (invalid JSON): ${statePath}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports an absent task graph without the engine-error prefix", () => {
    const dir = canonicalTempDir("loom-lint-handler-");
    try {
      const statePath = join(dir, "absent.json");
      const run = cli(statePath);
      expect(run.status).toBe(2);
      expect(run.stdout + run.stderr).toContain(`🚫 WAVE-GATE LINT: Cannot read task graph at ${statePath}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- Wave lint scope: a write the Wave restored to its baseline is not linted ---

const NOISY = "export function noisy(): void {\n  console.log(\"debug\");\n}\n";
const CLEAN = "export const clean = 1;\n";

/** A committed fixture repository and its HEAD: the Tasks' population `start_sha`. */
function populatedRepository(prefix: string, files: Readonly<Record<string, string>>): { root: ResolvedBaseDirectory; startSha: string } {
  const root = canonicalTempDir(prefix);
  committedRepository(root, files, "population");
  return { root, startSha: gitResult(root, ["rev-parse", "HEAD"]).stdout.trim() };
}

function inRepository<T>(root: string, body: () => T): T {
  const previous = process.cwd();
  process.chdir(root);
  try {
    return body();
  } finally {
    process.chdir(previous);
  }
}

/** A `declared-artifact` snapshot of literal file contents: its raw bytes' digest. */
const snapshotOf = (contents: string) => ({ kind: "sha256" as const, digest: sha256Bytes(Buffer.from(contents)) });

/** A report sink that keeps every note, for asserting what an operator sees. */
function recordedReport(): { lines: string[]; report: (line: string) => void } {
  const lines: string[] = [];
  return { lines, report: (line) => { lines.push(line); } };
}

describe("waveLintPaths", () => {
  it("drops a file an earlier attempt edited and the Task restored to its start_sha, then rescoped off", () => {
    // Production regression (alert-bridge T65): files_modified is cumulative
    // across attempts, so a restored, rescoped file stayed in the full-tier
    // lint scope and its pre-existing violations blocked the Wave Gate.
    const { root, startSha } = populatedRepository("loom-wave-scope-restored-", {
      "src/Restored.ts": NOISY,
      "src/edited.ts": CLEAN,
    });
    try {
      writeFileSync(join(root, "src", "edited.ts"), "export const clean = 2;\n");
      const task = makeTask({ start_sha: startSha, file_list: ["src/edited.ts"], files_modified: ["src/Restored.ts", "src/edited.ts"] });
      expect(waveLintPaths(root, [task])).toEqual({ linted: ["src/edited.ts"], dropped: ["src/Restored.ts"] });
      expect(inRepository(root, () => runFullTierWaveLint([task], undefined, () => {}))).toEqual({ kind: "allow" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("still lints a changed file whole-file, pre-existing violations included", () => {
    const { root, startSha } = populatedRepository("loom-wave-scope-changed-", { "src/noisy.ts": NOISY });
    try {
      writeFileSync(join(root, "src", "noisy.ts"), `${NOISY}export const touched = true;\n`);
      const task = makeTask({ start_sha: startSha, files_modified: ["src/noisy.ts"] });
      expect(waveLintPaths(root, [task])).toEqual({ linted: ["src/noisy.ts"], dropped: [] });
      const result = inRepository(root, () => runFullTierWaveLint([task]));
      expect(result.kind).toBe("block");
      if (result.kind === "block") expect(result.message).toContain("no-console-log");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lints a file the Wave created: absent at start_sha", () => {
    const { root, startSha } = populatedRepository("loom-wave-scope-new-", { "src/seed.ts": CLEAN });
    try {
      writeFileSync(join(root, "src", "created.ts"), NOISY);
      const task = makeTask({ start_sha: startSha, files_modified: [join(root, "src", "created.ts")] });
      expect(waveLintPaths(root, [task]).linted).toEqual(["src/created.ts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("drops a restored file the Task lists by its absolute in-repository path", () => {
    const { root, startSha } = populatedRepository("loom-wave-scope-absolute-", { "src/Restored.ts": NOISY });
    try {
      const task = makeTask({ start_sha: startSha, files_modified: [join(root, "src", "Restored.ts")] });
      expect(waveLintPaths(root, [task])).toEqual({ linted: [], dropped: ["src/Restored.ts"] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("judges a path a Task lists twice (absolute and relative) as one write", () => {
    const { root, startSha } = populatedRepository("loom-wave-scope-twice-", { "src/a.ts": CLEAN });
    try {
      const task = makeTask({ start_sha: startSha, files_modified: [join(root, "src", "a.ts"), "src/a.ts"] });
      expect(waveLintPaths(root, [task])).toEqual({ linted: [], dropped: ["src/a.ts"] });
      writeFileSync(join(root, "src", "a.ts"), "export const clean = 2;\n");
      expect(waveLintPaths(root, [task])).toEqual({ linted: ["src/a.ts"], dropped: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lints a Task's writes when it recorded no baseline at all", () => {
    const { root } = populatedRepository("loom-wave-scope-unbaselined-", { "src/noisy.ts": NOISY });
    try {
      expect(waveLintPaths(root, [makeTask({ files_modified: ["src/noisy.ts"] })]).linted).toEqual(["src/noisy.ts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("treats an empty start_sha as no start_sha: an unbaselined write lints, without reading a revision", () => {
    const { root } = populatedRepository("loom-wave-scope-empty-sha-", { "src/noisy.ts": NOISY });
    try {
      const unbaselined = makeTask({ start_sha: "", files_modified: ["src/noisy.ts"] });
      expect(waveLintPaths(root, [unbaselined])).toEqual({ linted: ["src/noisy.ts"], dropped: [] });
      const populated = makeTask({
        start_sha: "",
        file_list: ["src/noisy.ts"],
        artifact_baseline: [{ artifact: "src/noisy.ts", snapshot: snapshotOf(NOISY) }],
        files_modified: ["src/noisy.ts"],
      });
      expect(waveLintPaths(root, [populated])).toEqual({ linted: [], dropped: ["src/noisy.ts"] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("drops a file whose bytes equal the artifact_baseline entry of a Task with no start_sha", () => {
    const { root } = populatedRepository("loom-wave-scope-population-only-", { "src/a.ts": CLEAN });
    try {
      const task = makeTask({
        file_list: ["src/a.ts"],
        artifact_baseline: [{ artifact: "src/a.ts", snapshot: snapshotOf(CLEAN) }],
        files_modified: ["src/a.ts"],
      });
      expect(waveLintPaths(root, [task])).toEqual({ linted: [], dropped: ["src/a.ts"] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lints a file equal to its artifact_baseline entry but not to its start_sha bytes", () => {
    // The Task's population snapshot already held the worktree edit, so it
    // matches; the edit is still a change since start_sha, and that counts.
    const { root, startSha } = populatedRepository("loom-wave-scope-start-differs-", { "src/a.ts": CLEAN });
    try {
      const edited = "export const clean = 2;\n";
      writeFileSync(join(root, "src", "a.ts"), edited);
      const task = makeTask({
        start_sha: startSha,
        file_list: ["src/a.ts"],
        artifact_baseline: [{ artifact: "src/a.ts", snapshot: snapshotOf(edited) }],
        files_modified: ["src/a.ts"],
      });
      expect(waveLintPaths(root, [task])).toEqual({ linted: ["src/a.ts"], dropped: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lints a file equal to start_sha but not to the artifact_baseline the Task captured before it ran", () => {
    // The worktree held an uncommitted change at population; the Task reverted
    // it to HEAD. That revert is a change this Wave made.
    const { root, startSha } = populatedRepository("loom-wave-scope-snapshot-", { "src/a.ts": CLEAN });
    try {
      const preWave = { artifact: "src/a.ts", snapshot: { kind: "sha256" as const, digest: "f".repeat(64) } };
      const task = makeTask({ start_sha: startSha, file_list: ["src/a.ts"], artifact_baseline: [preWave], files_modified: ["src/a.ts"] });
      expect(waveLintPaths(root, [task]).linted).toEqual(["src/a.ts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails closed, naming the Task, when its artifact_baseline does not parse under its scheme", () => {
    const { root } = populatedRepository("loom-wave-scope-bad-baseline-", { "src/a.ts": CLEAN });
    try {
      const malformed = { artifact: "src/a.ts", snapshot: { kind: "sha256" as const, digest: "not-a-digest" } };
      const task = makeTask({ id: "T7", file_list: ["src/a.ts"], artifact_baseline: [malformed], files_modified: ["src/a.ts"] });
      expect(() => waveLintPaths(root, [task])).toThrow(/Task T7 artifact_baseline\[0\]\.snapshot/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lints a path several Tasks wrote when any one of them cannot prove it unchanged", () => {
    const { root, startSha } = populatedRepository("loom-wave-scope-shared-", { "src/shared.ts": NOISY });
    try {
      const restored = makeTask({ id: "T1", start_sha: startSha, files_modified: ["src/shared.ts"] });
      const unbaselined = makeTask({ id: "T2", files_modified: ["src/shared.ts"] });
      expect(waveLintPaths(root, [restored])).toEqual({ linted: [], dropped: ["src/shared.ts"] });
      expect(waveLintPaths(root, [restored, unbaselined])).toEqual({ linted: ["src/shared.ts"], dropped: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("compares a directory artifact by its tree: restored drops it, a changed leaf lints it", () => {
    const { root, startSha } = populatedRepository("loom-wave-scope-directory-", {
      "calibration/pilot/a.ts": CLEAN,
      "calibration/pilot/b.ts": NOISY,
    });
    try {
      const task = makeTask({ start_sha: startSha, files_modified: ["calibration/pilot"] });
      expect(waveLintPaths(root, [task]).linted).toEqual([]);
      writeFileSync(join(root, "calibration", "pilot", "a.ts"), "export const clean = 2;\n");
      expect(waveLintPaths(root, [task]).linted).toEqual(["calibration/pilot"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a deleted file in scope for the lint shell to skip", () => {
    const { root, startSha } = populatedRepository("loom-wave-scope-deleted-", { "src/gone.ts": NOISY });
    try {
      rmSync(join(root, "src", "gone.ts"));
      const task = makeTask({ start_sha: startSha, files_modified: ["src/gone.ts"] });
      expect(waveLintPaths(root, [task]).linted).toEqual(["src/gone.ts"]);
      expect(inRepository(root, () => runFullTierWaveLint([task]))).toEqual({ kind: "allow" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails closed, naming the Task, when its start_sha cannot be read", () => {
    const { root } = populatedRepository("loom-wave-scope-bad-sha-", { "src/a.ts": CLEAN });
    try {
      const task = makeTask({ id: "T9", start_sha: "0".repeat(40), files_modified: ["src/a.ts"] });
      expect(() => waveLintPaths(root, [task])).toThrow(/T9.*start_sha/);
      const result = inRepository(root, () => runFullTierWaveLint([task]));
      expect(result.kind).toBe("block");
      if (result.kind === "block") expect(result.message).toMatch(/^🚫 WAVE-GATE LINT ENGINE ERROR: .*T9/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("restoredPathsNote", () => {
  it("names every skipped path, and is null when none was skipped", () => {
    expect(restoredPathsNote("wave 3", [])).toBeNull();
    expect(restoredPathsNote("wave 3", ["src/a.ts", "src/b.ts"]))
      .toBe("lint-wave-gate: wave 3 — skipped 2 path(s) restored to their baseline: src/a.ts, src/b.ts\n");
  });
});

describe("skipped paths are reported, never silent", () => {
  it("runFullTierWaveLint reports the paths it dropped and keeps its HookResult contract", () => {
    const { root, startSha } = populatedRepository("loom-wave-scope-report-", { "src/Restored.ts": NOISY, "src/edited.ts": CLEAN });
    try {
      writeFileSync(join(root, "src", "edited.ts"), "export const clean = 2;\n");
      const task = makeTask({ wave: 4, start_sha: startSha, files_modified: ["src/Restored.ts", "src/edited.ts"] });
      const { lines, report } = recordedReport();
      expect(inRepository(root, () => runFullTierWaveLint([task], undefined, report))).toEqual({ kind: "allow" });
      expect(lines).toEqual(["lint-wave-gate: wave 4 — skipped 1 path(s) restored to their baseline: src/Restored.ts\n"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("runFullTierWaveLint reports nothing when it dropped nothing", () => {
    const { lines, report } = recordedReport();
    expect(runFullTierWaveLint([makeTask()], undefined, report)).toEqual({ kind: "allow" });
    expect(lines).toEqual([]);
  });
});

describe("lintSelectedWave", () => {
  it("says it linted nothing when every written path was restored, never that it ran or passed", () => {
    const { root, startSha } = populatedRepository("loom-wave-select-restored-", { "src/Restored.ts": NOISY });
    try {
      const task = makeTask({ start_sha: startSha, files_modified: ["src/Restored.ts"] });
      const { lines, report } = recordedReport();
      expect(inRepository(root, () => lintSelectedWave(2, [task], report))).toEqual({ kind: "allow" });
      expect(lines).toEqual([
        "lint-wave-gate: wave 2 — skipped 1 path(s) restored to their baseline: src/Restored.ts\n",
        "lint-wave-gate: wave 2 — no files to lint: every written path is restored to its baseline or no longer exists.\n",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("says no modified files when the Wave wrote nothing", () => {
    const { lines, report } = recordedReport();
    expect(lintSelectedWave(1, [makeTask()], report)).toEqual({ kind: "allow" });
    expect(lines).toEqual(["lint-wave-gate: wave 1 — no modified files to lint.\n"]);
  });

  it("reports the skipped paths, then runs and passes over the changed ones", () => {
    const { root, startSha } = populatedRepository("loom-wave-select-mixed-", { "src/Restored.ts": NOISY, "src/edited.ts": CLEAN });
    try {
      writeFileSync(join(root, "src", "edited.ts"), "export const clean = 2;\n");
      const task = makeTask({ start_sha: startSha, files_modified: ["src/Restored.ts", "src/edited.ts"] });
      const { lines, report } = recordedReport();
      expect(inRepository(root, () => lintSelectedWave(5, [task], report))).toEqual({ kind: "allow" });
      expect(lines).toEqual([
        "lint-wave-gate: wave 5 — skipped 1 path(s) restored to their baseline: src/Restored.ts\n",
        "lint-wave-gate: wave 5 — running full-tier lint over 1 file(s)...\n",
        "lint-wave-gate: wave 5 passed full-tier lint.\n",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("returns the lint refusal without claiming a pass", () => {
    const { root, startSha } = populatedRepository("loom-wave-select-refused-", { "src/noisy.ts": CLEAN });
    try {
      writeFileSync(join(root, "src", "noisy.ts"), NOISY);
      const task = makeTask({ start_sha: startSha, files_modified: ["src/noisy.ts"] });
      const { lines, report } = recordedReport();
      const result = inRepository(root, () => lintSelectedWave(1, [task], report));
      expect(result.kind).toBe("block");
      expect(lines).toEqual(["lint-wave-gate: wave 1 — running full-tier lint over 1 file(s)...\n"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
