import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { observeSpecIndex, projectSpecBytes } from "../../src/orchestration/spec-index-observation";
import { specIndexDigest, specIndexPath, specIndexUnavailableMessage } from "../../src/core/requirement-coverage";
import type { ResolvedBaseDirectory } from "../../src/utils/no-follow-fs";
import { canonicalTempDir, fakeResolvedBase } from "../fixtures/canonical-temp-dir";

const cleanup: string[] = [];
afterEach(() => { for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true }); });

const dir = (): ResolvedBaseDirectory => {
  const path = canonicalTempDir("loom-spec-index-");
  cleanup.push(path);
  return path;
};

/** A project no spec named by its absolute path is looked for in. */
const NOWHERE = { root: fakeResolvedBase("/nowhere") };

const canonical = `# Feature: Observed

## User Scenarios

### US1: [P1] Observe

**Acceptance Scenarios:**
- AS-001: Given a spec, When it is observed, Then it projects

## Functional Requirements

- FR-001: System MUST project observed bytes

## Out of Scope

- OOS-001: Symbol-level source indexing

## Appendix: Glossary

| Term | Definition |
|------|------------|
| Spec Index | A deterministic projection of specification entries |
`;

describe("observeSpecIndex", () => {
  it("indexes a canonical specification and names the digest of the bytes it parsed", () => {
    const root = dir();
    const path = join(root, "spec.md");
    writeFileSync(path, canonical, "utf8");
    const observed = observeSpecIndex(path, NOWHERE);
    expect(observed.kind).toBe("indexed");
    expect(specIndexPath(observed)).toBe(path);
    // The digest must be of the parsed bytes, so the gate can prove the pairing.
    expect(specIndexDigest(observed)).toBe(createHash("sha256").update(canonical).digest("hex"));
  });

  it("reads a relative spec in the graph's project, and keeps the recorded spelling as its identity", () => {
    const root = dir();
    writeFileSync(join(root, "spec.md"), canonical, "utf8");
    expect(observeSpecIndex("spec.md", { root })).toMatchObject({ kind: "indexed", path: "spec.md" });
    expect(observeSpecIndex("gone.md", { root })).toMatchObject({
      kind: "unavailable", reason: { kind: "unreadable", path: "gone.md", reason: expect.stringContaining(join(root, "gone.md")) },
    });
  });

  it("takes no root nobody resolved, so a process's directory cannot stand in for the project", () => {
    // @ts-expect-error a bare directory string is no project root
    expect(observeSpecIndex(null, { root: process.cwd() })).toMatchObject({ kind: "unavailable" });
  });

  it("distinguishes an unreadable spec from one that does not parse, and from none at all", () => {
    // Collapsing these into one reason left an operator unable to tell "the
    // file is missing" from "this project has no canonical specification".
    const root = dir();
    const missing = observeSpecIndex(join(root, "absent.md"), NOWHERE);
    expect(missing).toMatchObject({ kind: "unavailable", reason: { kind: "unreadable" } });
    expect(specIndexUnavailableMessage(
      missing.kind === "unavailable" ? missing.reason : { kind: "no-spec-file" },
    )).toContain("could not be read");

    const bad = join(root, "bad.md");
    writeFileSync(bad, "# not a specification", "utf8");
    const unparsed = observeSpecIndex(bad, NOWHERE);
    expect(unparsed).toMatchObject({
      kind: "unavailable",
      reason: {
        kind: "unparsed",
        path: bad,
        contentDigest: createHash("sha256").update("# not a specification").digest("hex"),
      },
    });

    expect(observeSpecIndex(null, NOWHERE)).toMatchObject({
      kind: "unavailable",
      reason: { kind: "no-spec-file" },
    });
  });

  it("never throws, whatever the path names", () => {
    const root = dir();
    const directory = join(root, "nested");
    mkdirSync(directory);
    // A directory read fails with EISDIR rather than ENOENT; the decompose-time
    // observer degrades on both, because a missing spec is not a decompose failure.
    expect(() => observeSpecIndex(directory, NOWHERE)).not.toThrow();
    expect(observeSpecIndex(directory, NOWHERE).kind).toBe("unavailable");
  });
});

describe("projectSpecBytes", () => {
  it("is the one projection both observers share, digest bound to the parsed bytes", () => {
    const projected = projectSpecBytes("spec.md", Buffer.from(canonical, "utf8"));
    expect(projected).toMatchObject({ kind: "indexed", path: "spec.md" });
    expect(specIndexDigest(projected)).toBe(createHash("sha256").update(canonical).digest("hex"));
  });

  it("reports invalid UTF-8 with the path and digest of its exact bytes", () => {
    const bytes = Buffer.from([0xc3, 0x28]);
    const projected = projectSpecBytes("spec.md", bytes);
    expect(projected).toMatchObject({
      kind: "unavailable",
      reason: {
        kind: "invalid-encoding",
        path: "spec.md",
        contentDigest: createHash("sha256").update(bytes).digest("hex"),
      },
    });
    expect(specIndexDigest(projected)).toBe(createHash("sha256").update(bytes).digest("hex"));
  });

  it("reports a non-canonical document with the path and digest of its exact bytes", () => {
    const bytes = Buffer.from("# nope", "utf8");
    const projected = projectSpecBytes("spec.md", bytes);
    expect(projected).toMatchObject({
      kind: "unavailable",
      reason: {
        kind: "unparsed",
        path: "spec.md",
        contentDigest: createHash("sha256").update(bytes).digest("hex"),
      },
    });
    expect(specIndexDigest(projected)).toBe(createHash("sha256").update(bytes).digest("hex"));
  });
});
