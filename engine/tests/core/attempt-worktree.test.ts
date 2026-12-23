/** What Git records about an attempt's worktree, what claiming and sweeping do about it, and when an attempt needs dependencies of its own. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  abandonedWorktrees,
  attemptBaseRef,
  attemptOfBaseRef,
  attemptTreeOf,
  decideClaim,
  decideSweep,
  makerLabel,
  mayInstallPackages,
  type SeenWorktree,
} from "../../src/core/attempt-worktree";
import { attemptLabel, attemptOfLabel, type AttemptName } from "../../src/core/attempt-name";
import type { HostIdentity } from "../../src/core/roster-liveness";
import type { TaskGraph } from "../../src/types";
import { attemptNamed } from "../fixtures/attempt-code-root";
import { frozenDocument } from "../fixtures/manifest-documents";

const MINE = attemptNamed("a");
const OTHER = attemptNamed("b");
const ELSEWHERE = attemptNamed("a", "/another/active_task_graph.json");

const worktree = (path: string, attempt: AttemptName | null, present = true): SeenWorktree =>
  ({ path, lockReason: null, owner: attempt, present });

describe("an attempt's name", () => {
  it("is read back from its label and from its base's ref", () => {
    for (const attempt of [MINE, OTHER, ELSEWHERE]) {
      expect(attemptOfLabel(attemptLabel(attempt))).toEqual(attempt);
      expect(attemptOfBaseRef(attemptBaseRef(attempt))).toEqual(attempt);
    }
  });

  it.each([
    "", `claude agent ${"a".repeat(64)}`, "loom attempt abc", "loom attempt ", `loom attempt ${"a".repeat(64)}`,
    `some attempt ${"a".repeat(64)}/${"b".repeat(64)}`, `loom attempt ${"a".repeat(64)}/`, `loom attempt x/${"a".repeat(64)}`, `loom attempt ${"a".repeat(64)}/${"b".repeat(64)}/more`,
  ])("is not in %j", (label) => {
    expect(attemptOfLabel(label)).toBeNull();
  });
});

describe("attemptTreeOf", () => {
  const graph = (use: "on" | "off") => ({
    tasks: [{ id: "T1", active_implementation_attempt: { authorityDigest: MINE.authorityDigest } }, { id: "T2" }],
    verification_manifest: frozenDocument({ attemptWorktrees: { use, ignoredFiles: [] } }),
  }) as unknown as Pick<TaskGraph, "tasks" | "verification_manifest">;

  it("is a worktree of its own for a live attempt of a project that isolates them, and the main tree for anything else", () => {
    expect(attemptTreeOf(graph("on"), "T1")).toEqual({ kind: "worktree", authorityDigest: MINE.authorityDigest });
    expect([attemptTreeOf(graph("on"), "T2"), attemptTreeOf(graph("on"), "T9"), attemptTreeOf(graph("off"), "T1"), attemptTreeOf(graph("off"), "T2")])
      .toEqual(Array(4).fill({ kind: "main" }));
  });
});

describe("decideClaim", () => {
  it("takes a free worktree, and unlocks one the harness locked", () => {
    const free = worktree("/w", null);
    expect(decideClaim([free], free, MINE)).toEqual({ kind: "take", gone: [], unlock: false });
    const locked = { ...free, lockReason: "claude agent one" };
    expect(decideClaim([locked], locked, MINE)).toEqual({ kind: "take", gone: [], unlock: true });
  });

  it("holds the attempt's own, and refuses another's, the same attempt of another graph included", () => {
    const own = worktree("/w", MINE);
    const locked = { ...own, lockReason: attemptLabel(MINE) };
    expect(decideClaim([locked], locked, MINE)).toEqual({ kind: "held" });
    for (const owner of [OTHER, ELSEWHERE]) {
      const taken = worktree("/w", owner);
      expect(decideClaim([taken], taken, MINE)).toEqual({ kind: "refused", detail: `it belongs to attempt ${owner.authorityDigest}` });
    }
  });

  it("takes again one the attempt is recorded as owning without its lock, whoever's lock is on it", () => {
    const own = worktree("/w", MINE);
    expect(decideClaim([own], own, MINE)).toEqual({ kind: "take", gone: [], unlock: false });
    const makers = { ...own, lockReason: "loom-agent-worktree 1" };
    expect(decideClaim([makers], makers, MINE)).toEqual({ kind: "take", gone: [], unlock: true });
  });

  it("refuses a second worktree while the first is there, and drops the record of one that is gone", () => {
    const free = worktree("/new", null);
    expect(decideClaim([worktree("/old", MINE), free], free, MINE)).toEqual({ kind: "refused", detail: "the attempt already works in /old" });
    expect(decideClaim([worktree("/old", MINE, false), worktree("/theirs", OTHER, false), free], free, MINE)).toEqual({ kind: "take", gone: ["/old"], unlock: false });
    expect(decideClaim([worktree("/gone", MINE, false), worktree("/there", MINE), free], free, MINE)).toEqual({ kind: "refused", detail: "the attempt already works in /there" });
  });
});

describe("decideSweep", () => {
  const nameArb = fc.constantFrom(MINE, OTHER, attemptNamed("c"), ELSEWHERE, attemptNamed("b", "/another/active_task_graph.json"));
  const digests = (names: readonly AttemptName[]) => new Set(names.map(({ authorityDigest }) => authorityDigest));

  it("property: names every leftover of the graph once, with all its worktrees, and nothing of a live attempt or another graph", () => {
    fc.assert(fc.property(fc.array(fc.option(nameArb)), fc.uniqueArray(nameArb), fc.subarray([MINE, OTHER]), (owners, based, live) => {
      const listed = owners.map((owner, index) => worktree(`/w${index}`, owner));
      const swept = decideSweep(listed, based, MINE.graph, digests(live));
      const over = ({ graph, authorityDigest }: AttemptName) => graph === MINE.graph && !digests(live).has(authorityDigest);
      expect(swept.flatMap(({ worktrees }) => worktrees).sort())
        .toEqual(listed.filter((_, index) => { const owner = owners[index]; return owner != null && over(owner); }).map(({ path }) => path).sort());
      expect(digests(swept.map(({ attempt }) => attempt)))
        .toEqual(digests([...owners.flatMap((owner) => owner ?? []), ...based].filter(over)));
      expect(digests(swept.map(({ attempt }) => attempt)).size).toBe(swept.length);
    }));
  });
});

describe("abandonedWorktrees", () => {
  const GONE: HostIdentity = { pid: 41, start: { kind: "recorded", ticks: "7" } };
  const RUNNING: HostIdentity = { pid: 42, start: { kind: "unrecorded", why: "platform" } };
  const locked = (path: string, lockReason: string | null, owner: AttemptName | null = null): SeenWorktree => ({ path, lockReason, owner, present: true });

  it("are those Loom made that no attempt claimed and whose maker has exited", () => {
    const seen = [
      locked("/abandoned", makerLabel(GONE)), locked("/being-made", makerLabel(RUNNING)), locked("/claimed", makerLabel(GONE), MINE),
      locked("/a-person's", "do not touch"), locked("/unlocked", null), locked("/garbled", `${makerLabel(GONE)}x`),
    ];
    expect(abandonedWorktrees(seen, ({ pid }) => pid === GONE.pid)).toEqual(["/abandoned"]);
  });
});

describe("mayInstallPackages", () => {
  it.each([
    [["package.json"], true],
    [["src/a.ts", "packages/lib/package.json"], true],
    [["bun.lock"], true],
    [["src/package.json.ts", "docs/bun.lock.md"], false],
    [[], false],
  ])("%j: %s", (declared, expected) => {
    expect(mayInstallPackages(declared)).toBe(expected);
  });
});
