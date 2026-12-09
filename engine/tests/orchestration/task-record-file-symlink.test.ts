/**
 * The Task-level checks' file observation (`observeDeclaredFiles`) and the
 * record digest over it (`taskRecordDigest`) for a declared path that is
 * itself a symlink (ADR-0141): the link is read as its target text and never
 * followed, and its digest entry can never equal a file's.
 */
import fc from "fast-check";
import { chmodSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { taskRecordDigest } from "../../src/core/task-record";
import { observeDeclaredFiles } from "../../src/orchestration/task-record-file";
import type { CanonicalRepositoryRoot } from "../../src/utils/workspace-digest";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

function directory(prefix: string): string {
  const path = canonicalTempDir(prefix);
  roots.push(path);
  return path;
}

describe("observeDeclaredFiles over a leaf symlink", () => {
  it("reads a link as its target text, never the bytes it points at, even outside the repository", () => {
    const root = directory("loom-task-record-root-") as CanonicalRepositoryRoot;
    const outside = directory("loom-task-record-outside-");
    writeFileSync(join(outside, "sealed.txt"), "secret\n");
    chmodSync(join(outside, "sealed.txt"), 0o000);
    mkdirSync(join(outside, "skill"));
    mkdirSync(join(root, "skills"));
    symlinkSync(join(outside, "sealed.txt"), join(root, "skills", "sealed"));
    symlinkSync(join(outside, "skill"), join(root, "skills", "coach"));
    symlinkSync("gone", join(root, "skills", "dangling"));
    writeFileSync(join(root, "plain.ts"), "export {};\n");

    const observed = observeDeclaredFiles(root, ["skills/sealed", "skills/coach", "skills/dangling", "plain.ts", "absent.ts"]);

    expect(observed).toEqual({
      ok: true,
      value: [
        { path: "skills/sealed", symlinkTarget: encode(join(outside, "sealed.txt")) },
        { path: "skills/coach", symlinkTarget: encode(join(outside, "skill")) },
        { path: "skills/dangling", symlinkTarget: encode("gone") },
        { path: "plain.ts", bytes: encode("export {};\n") },
        { path: "absent.ts", bytes: null },
      ],
    });
    chmodSync(join(outside, "sealed.txt"), 0o600);
  });

  it("moves the record digest when the link is retargeted or deleted", () => {
    const root = directory("loom-task-record-moves-") as CanonicalRepositoryRoot;
    symlinkSync("a", join(root, "link"));
    const digestNow = () => {
      const observed = observeDeclaredFiles(root, ["link"]);
      if (!observed.ok) throw new Error(observed.error);
      return taskRecordDigest("label", [], observed.value);
    };
    const linked = digestNow();
    unlinkSync(join(root, "link"));
    symlinkSync("b", join(root, "link"));
    const retargeted = digestNow();
    unlinkSync(join(root, "link"));
    const deleted = digestNow();
    expect(new Set([linked, retargeted, deleted]).size).toBe(3);
  });
});

describe("taskRecordDigest", () => {
  it("property: a symlink never digests like a file holding its target text, nor like an absence", () => {
    fc.assert(fc.property(fc.uint8Array({ maxLength: 32 }), (target) => {
      const link = taskRecordDigest("label", [], [{ path: "p", symlinkTarget: target }]);
      expect(link).not.toBe(taskRecordDigest("label", [], [{ path: "p", bytes: target }]));
      expect(link).not.toBe(taskRecordDigest("label", [], [{ path: "p", bytes: null }]));
    }));
  });
});
