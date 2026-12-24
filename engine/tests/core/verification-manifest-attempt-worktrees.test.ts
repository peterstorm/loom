/**
 * ADR-0167's operator switch: the optional `attemptWorktrees` key of a schema-2
 * verification manifest, through every form the manifest takes, and what
 * population seals in its place. A stored manifest without it reads as off and
 * keeps the digest it always had.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ATTEMPT_WORKTREES_USES, OWN_WORKTREES, renderWorktreesDefault } from "../../src/core/attempt-worktrees-setting";
import type { ReviewPath } from "../../src/core/review-packet";
import {
  attemptWorktreesSetting,
  defaultVerificationManifest,
  freezeVerificationManifest,
  isolatesAttempts,
  isolatingAttemptsByDefault,
  parseFrozenVerificationManifest,
  parseVerificationManifest,
} from "../../src/core/verification-manifest";

const OFF = { use: "off", ignoredFiles: [] };
const DIGEST_MISMATCH = "frozenVerificationManifest.manifestDigest does not match its canonical authority";

const operatorManifest = (declared: Record<string, unknown>): Record<string, unknown> =>
  ({ schemaVersion: 2, kind: "loom-verification-manifest", checks: [], ...declared });

function frozenForm(declared: Record<string, unknown>) {
  const frozen = freezeVerificationManifest(new TextEncoder().encode(JSON.stringify(operatorManifest(declared))));
  if (!frozen.ok) throw new Error(frozen.error.errors.join("; "));
  return frozen.value;
}

/** The frozen form of an operator manifest, as a TaskGraph stores it. */
const storedForm = (declared: Record<string, unknown>): Record<string, unknown> => ({ ...JSON.parse(JSON.stringify(frozenForm(declared))) });

function reread(stored: Record<string, unknown>): unknown {
  const parsed = parseFrozenVerificationManifest(stored);
  return parsed.ok ? attemptWorktreesSetting(parsed.value) : parsed.error.errors;
}

const refusals = (attemptWorktrees: unknown): readonly string[] => {
  const parsed = parseVerificationManifest(operatorManifest({ attemptWorktrees }));
  return parsed.ok ? [] : parsed.error.errors;
};

const setting = fc.record({
  use: fc.constantFrom(...ATTEMPT_WORKTREES_USES),
  ignoredFiles: fc.uniqueArray(fc.constantFrom("gen", "gen/api.ts", ".env", ".claude/settings.local.json", ".loom/tool.json", "a/state"), { maxLength: 4 }),
});

describe("attemptWorktrees through the manifest's forms", () => {
  it("property: a declared setting is frozen, stored and read back as itself, and the digest tells any two apart", () => {
    fc.assert(fc.property(setting, setting, (left, right) => {
      const [a, b] = [storedForm({ attemptWorktrees: left }), storedForm({ attemptWorktrees: right })];
      expect(reread(a)).toEqual(left);
      expect(a.manifestDigest === b.manifestDigest).toBe(JSON.stringify(left) === JSON.stringify(right));
    }));
  });

  it("isolates attempts only when it is on", () => {
    const frozen = (use: string) => {
      const parsed = parseFrozenVerificationManifest(storedForm({ attemptWorktrees: { use, ignoredFiles: [] } }));
      if (!parsed.ok) throw new Error(parsed.error.errors.join("; "));
      return parsed.value;
    };
    expect([isolatesAttempts(frozen("on")), isolatesAttempts(frozen("off")), isolatesAttempts(undefined)]).toEqual([true, false, false]);
  });

  it("undeclared, it reads as off and no form carries it", () => {
    expect("attemptWorktrees" in storedForm({})).toBe(false);
    expect(reread(storedForm({}))).toEqual(OFF);
    expect(attemptWorktreesSetting(undefined)).toEqual(OFF);
    expect(attemptWorktreesSetting(defaultVerificationManifest())).toEqual(OFF);
  });

  it("refuses a stored setting that was changed, dropped or added, on the engine default too", () => {
    const stored = storedForm({ attemptWorktrees: { use: "off", ignoredFiles: ["gen"] } });
    const { attemptWorktrees: _declared, ...dropped } = stored;
    expect(reread({ ...stored, attemptWorktrees: { use: "on", ignoredFiles: ["gen"] } })).toEqual([DIGEST_MISMATCH]);
    expect(reread({ ...stored, attemptWorktrees: OFF })).toEqual([DIGEST_MISMATCH]);
    expect(reread(dropped)).toEqual([DIGEST_MISMATCH]);
    expect(reread({ ...storedForm({}), attemptWorktrees: OFF })).toEqual([DIGEST_MISMATCH]);
    expect(reread({ ...stored, attemptWorktrees: "on" })).toEqual([expect.stringContaining("frozenVerificationManifest.attemptWorktrees")]);
    expect(reread({ ...JSON.parse(JSON.stringify(defaultVerificationManifest())), attemptWorktrees: OWN_WORKTREES })).toEqual([DIGEST_MISMATCH]);
  });

  it.each([OFF, { use: "on", ignoredFiles: ["gen"] }])("refuses %j under the engine default, where nobody could have declared it", (attemptWorktrees) => {
    expect(reread({ ...JSON.parse(JSON.stringify(defaultVerificationManifest())), attemptWorktrees }))
      .toEqual(["frozenVerificationManifest engine-default source cannot carry a declared attemptWorktrees setting"]);
  });

  it("population's default is stored and read back beside everything else the manifest says, under either source", () => {
    const runner = { executable: "vitest", args: ["run", "{files}"], cwd: ".", timeoutMs: 1000 };
    const report = (name: string) => ({ kind: "required-file", path: `.loom/completion-reports/${name}.xml` });
    const everything = frozenForm({
      checks: [{ id: "project:test", scope: "wave", executable: "bun", args: ["test"], cwd: ".", timeoutMs: 1000, report: { kind: "not-required" } }],
      acceptanceRunner: { ...runner, report: report("acceptance") }, affectedRunner: { ...runner, report: report("affected") },
      testFileSuffixes: [".spec.js"], testSupportRoots: ["tests/support"], distillPass: "off", taskMutationCheck: "off",
    });
    for (const undeclared of [everything, frozenForm({}), defaultVerificationManifest()]) {
      const sealed = isolatingAttemptsByDefault(undeclared);
      expect(isolatesAttempts(sealed)).toBe(true);
      expect({ ...sealed, manifestDigest: null }).toEqual({ ...undeclared, manifestDigest: null, attemptWorktrees: OWN_WORKTREES });
      expect(sealed.manifestDigest).not.toBe(undeclared.manifestDigest);
      expect(parseFrozenVerificationManifest(JSON.parse(JSON.stringify(sealed)))).toEqual({ ok: true, value: sealed });
    }
  });

  it("population's default never replaces what the operator declared", () => {
    for (const attemptWorktrees of [OFF, { use: "on", ignoredFiles: ["gen"] }]) {
      const declared = frozenForm({ attemptWorktrees });
      expect(isolatingAttemptsByDefault(declared)).toBe(declared);
    }
  });

  it("refuses a setting of another shape, naming every field that is wrong", () => {
    expect(refusals("on")).toHaveLength(1);
    expect(refusals({ use: "on" })).toEqual([expect.stringContaining("ignoredFiles")]);
    expect(refusals({ use: "auto", ignoredFiles: "gen" })).toEqual([
      'verificationManifest.attemptWorktrees.use must be one of "on", "off"',
      "verificationManifest.attemptWorktrees.ignoredFiles must be an array of repository-relative paths",
    ]);
    expect(parseVerificationManifest({ ...operatorManifest({ attemptWorktrees: OFF }), schemaVersion: 1 }).ok).toBe(false);
  });

  it.each(["/etc/passwd", "../sibling", "gen/", "", 3])("refuses the path %j", (path) => {
    expect(refusals({ use: "on", ignoredFiles: ["ok.env", path] })).toEqual([expect.stringContaining("ignoredFiles[1]")]);
  });

  it.each([
    ".git", ".git/config", "vendor/lib/.git", "node_modules", "pkg/node_modules/x", ".claude", ".pi", ".loom", ".claude/state", ".pi/reviews/x",
    ".claude/worktrees", ".claude/worktrees/agent-1", ".loom/completion-reports",
  ])("refuses %s, which is never the project's own content", (path) => {
    expect(refusals({ use: "on", ignoredFiles: [path] })).toEqual([expect.stringContaining("which an attempt's worktree never copies")]);
  });

  it("refuses a path named twice", () => {
    expect(refusals({ use: "on", ignoredFiles: ["gen", "gen"] })).toEqual(["verificationManifest.attemptWorktrees.ignoredFiles repeats paths: gen"]);
  });
});

describe("renderWorktreesDefault", () => {
  const paths = (...names: string[]) => names as ReviewPath[];

  it("says why attempts share the main tree", () => {
    expect(renderWorktreesDefault({ use: "off", reason: "no commit" })).toBe("Task attempts share the main tree: no commit.");
  });

  it("names the ignored files a worktree lacks, and none that it gets or may never have", () => {
    const said = renderWorktreesDefault({ use: "on", ignored: paths(".env", "node_modules", ".claude", "dist") });
    expect(said).toContain("does not hold what Git ignores, here: .env, dist. ");
    expect(said).toContain('"attemptWorktrees": {"use": "on", "ignoredFiles": ["…"]}');
    expect(renderWorktreesDefault({ use: "on", ignored: paths("node_modules") })).toBe("Each Task attempt works in a Git worktree of its own (ADR-0167).");
  });

  it("says so when what Git ignores is not known", () => {
    const said = renderWorktreesDefault({ use: "on", ignored: null });
    expect(said).toContain("which Loom could not list here. If a Task needs");
  });

  it("counts what is too many to name, and names twelve without counting", () => {
    const said = renderWorktreesDefault({ use: "on", ignored: paths(...Array.from({ length: 15 }, (_, index) => `d${index}`)) });
    expect(said).toContain("d11, 3 more. ");
    expect(said).not.toContain("d12");
    expect(renderWorktreesDefault({ use: "on", ignored: paths(...Array.from({ length: 12 }, (_, index) => `d${index}`)) })).toContain("d10, d11. ");
  });
});
