/**
 * The snapshot rule's `symlink` kind (ADR-0141): a declared path that is
 * itself a symlink snapshots as its target-text digest, a kind no file or
 * directory snapshot can equal, and the declared-artifact comparison counts
 * every move of such a link (retarget, delete, replace) as a change.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  changedDeclaredArtifacts,
  DECLARED_ARTIFACT_BASELINE,
  type ArtifactSnapshot,
} from "../../src/core/artifact-baseline";
import { parseArtifactSnapshot, snapshotEquals } from "../../src/core/artifact-snapshot";

const digest = fc.stringMatching(/^[a-f0-9]{64}$/);

const snapshot: fc.Arbitrary<ArtifactSnapshot> = fc.oneof(
  fc.constant<ArtifactSnapshot>({ kind: "missing" }),
  digest.map((value): ArtifactSnapshot => ({ kind: "sha256", digest: value })),
  digest.map((value): ArtifactSnapshot => ({ kind: "symlink", digest: value })),
);

describe("ArtifactSnapshot", () => {
  it("property: parse after serialize is the identity for every kind", () => {
    fc.assert(fc.property(snapshot, (value) => {
      expect(parseArtifactSnapshot(JSON.parse(JSON.stringify(value)), "snapshot")).toEqual({ ok: true, value });
    }));
  });

  it("property: equality is reflexive and symmetric, and never crosses kinds", () => {
    fc.assert(fc.property(snapshot, snapshot, (left, right) => {
      expect(snapshotEquals(left, left)).toBe(true);
      expect(snapshotEquals(left, right)).toBe(snapshotEquals(right, left));
      if (left.kind !== right.kind) expect(snapshotEquals(left, right)).toBe(false);
    }));
  });

  it("property: a symlink never equals a file or directory snapshot with the same digest", () => {
    fc.assert(fc.property(digest, (value) => {
      expect(snapshotEquals({ kind: "symlink", digest: value }, { kind: "sha256", digest: value })).toBe(false);
    }));
  });

  it("refuses a symlink snapshot whose digest is not 64 lowercase hex characters", () => {
    for (const raw of [{ kind: "symlink" }, { kind: "symlink", digest: "A".repeat(64) }, { kind: "symlink", digest: 7 }]) {
      expect(parseArtifactSnapshot(raw, "s").ok).toBe(false);
    }
  });
});

/** What an implementer can do to a declared path that holds a symlink. */
type LinkMove =
  | Readonly<{ kind: "keep" }>
  | Readonly<{ kind: "delete" }>
  | Readonly<{ kind: "retarget"; to: string }>
  | Readonly<{ kind: "replace-with-file"; bytes: string }>;

const move: fc.Arbitrary<LinkMove> = fc.oneof(
  fc.constant<LinkMove>({ kind: "keep" }),
  fc.constant<LinkMove>({ kind: "delete" }),
  digest.map((to): LinkMove => ({ kind: "retarget", to })),
  digest.map((bytes): LinkMove => ({ kind: "replace-with-file", bytes })),
);

const after = (before: string, applied: LinkMove): ArtifactSnapshot => {
  switch (applied.kind) {
    case "keep":
      return { kind: "symlink", digest: before };
    case "delete":
      return { kind: "missing" };
    case "retarget":
      return { kind: "symlink", digest: applied.to };
    case "replace-with-file":
      return { kind: "sha256", digest: applied.bytes };
    default: {
      const unreachable: never = applied;
      return unreachable;
    }
  }
};

/** Whether a move leaves the link exactly as it was. */
const leavesLinkAsItWas = (before: string, applied: LinkMove): boolean =>
  applied.kind === "keep" || (applied.kind === "retarget" && applied.to === before);

describe("declared-artifact-changed over a leaf symlink", () => {
  it("property: a symlink artifact is changed exactly when the link is not left as it was", () => {
    fc.assert(fc.property(
      fc.uniqueArray(fc.tuple(fc.stringMatching(/^[a-z]{1,8}$/), digest, move), { selector: ([path]) => path, minLength: 1, maxLength: 6 }),
      (links) => {
        const baseline = DECLARED_ARTIFACT_BASELINE.capture(
          links.map(([path]) => `skills/${path}`),
          (artifact) => ({ kind: "symlink", digest: links.find(([path]) => `skills/${path}` === artifact)![1] }),
          "baseline",
        );
        const current = DECLARED_ARTIFACT_BASELINE.capture(
          links.map(([path]) => `skills/${path}`),
          (artifact) => {
            const [, before, applied] = links.find(([path]) => `skills/${path}` === artifact)!;
            return after(before, applied);
          },
          "current",
        );
        if (!baseline.ok || !current.ok) throw new Error("fixture baselines must parse");
        const changed = changedDeclaredArtifacts(baseline.value, current.value);
        expect(changed).toEqual({
          ok: true,
          value: links.filter(([, before, applied]) => !leavesLinkAsItWas(before, applied)).map(([path]) => `skills/${path}`),
        });
      },
    ));
  });

  it("counts deleting the symlink as a change", () => {
    const linked = DECLARED_ARTIFACT_BASELINE.parse([{ artifact: "skills/coach", snapshot: { kind: "symlink", digest: "a".repeat(64) } }]);
    const deleted = DECLARED_ARTIFACT_BASELINE.parse([{ artifact: "skills/coach", snapshot: { kind: "missing" } }]);
    if (!linked.ok || !deleted.ok) throw new Error("fixture baselines must parse");
    expect(changedDeclaredArtifacts(linked.value, deleted.value)).toEqual({ ok: true, value: ["skills/coach"] });
  });
});
