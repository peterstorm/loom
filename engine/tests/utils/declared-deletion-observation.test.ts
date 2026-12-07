/**
 * Which Declared Deletions are gone (loom#340, ADR-0134): observed with
 * lstat under the one absence rule, failing closed on any other refusal.
 */
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { observeDeclaredDeletions } from "../../src/utils/declared-deletion-observation";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

const temporary: string[] = [];

afterEach(() => {
  for (const directory of temporary.splice(0)) {
    chmodSync(directory, 0o700);
    rmSync(directory, { recursive: true, force: true });
  }
});

/** A repository root holding `src/kept.test.ts`; `src/gone.test.ts` is absent. */
function repository(): string {
  const root = canonicalTempDir("loom-declared-deletion-");
  temporary.push(root);
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/kept.test.ts"), "it('runs', () => {});\n");
  return root;
}

describe("observeDeclaredDeletions", () => {
  it("observes nothing when nothing is declared", () => {
    expect(observeDeclaredDeletions("/nonexistent-root", [])).toEqual({ ok: true, absent: [] });
  });

  it("reads a declared path that is gone as absent, and one still on disk as present, in declaration order", () => {
    const root = repository();
    expect(observeDeclaredDeletions(root, ["src/gone.test.ts", "src/kept.test.ts", "src/also-gone.ts"]))
      .toEqual({ ok: true, absent: ["src/gone.test.ts", "src/also-gone.ts"] });
  });

  it("reads a path under a file (ENOTDIR) as absent", () => {
    const root = repository();
    expect(observeDeclaredDeletions(root, ["src/kept.test.ts/inner.test.ts"])).toEqual({ ok: true, absent: ["src/kept.test.ts/inner.test.ts"] });
  });

  it("reads a dangling symlink at a declared path as present: the link is still a tracked file", () => {
    const root = repository();
    symlinkSync(join(root, "src/nowhere.ts"), join(root, "src/link.test.ts"));
    expect(observeDeclaredDeletions(root, ["src/link.test.ts"])).toEqual({ ok: true, absent: [] });
  });

  it.skipIf(process.getuid?.() === 0)("fails closed when a declared path cannot be observed, naming it", () => {
    const root = repository();
    const locked = join(root, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      const observed = observeDeclaredDeletions(root, ["src/gone.test.ts", "locked/old.test.ts"]);
      expect(observed).toMatchObject({ ok: false, error: expect.stringContaining("Declared Deletion locked/old.test.ts could not be observed") });
      expect(observed.ok ? "" : observed.error).toContain("EACCES");
    } finally {
      chmodSync(locked, 0o700);
    }
  });
});
