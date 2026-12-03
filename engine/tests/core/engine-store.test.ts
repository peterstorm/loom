/**
 * ADR-0115: the engine store's location, layout, launch choice and
 * retirement policy, as pure functions.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ENGINE_RETENTION_MS,
  ENGINE_STAGING_ABANDON_MS,
  engineStoreFrom,
  harnessOf,
  launchInvocationOf,
  launchPinOf,
  launchTarget,
  markerNames,
  NO_GRAPH,
  materializationMarkerText,
  materializedEngineRoot,
  retiredStoreEntries,
  revisionDirectoryName,
  stagingDirectoryName,
  type EngineStore,
  type LaunchPin,
} from "../../src/core/engine-store";
import { engineRevisionOf } from "../../src/core/engine-revision-pin";
import type { DomainResult } from "../../src/core/orchestration-contract";

const REV_A = engineRevisionOf(`sha256:${"a".repeat(64)}`);
const REV_B = engineRevisionOf(`sha256:${"b".repeat(64)}`);
const STORE: EngineStore = { kind: "at", root: "/home/u/.cache/loom/engines" };
const PINNED_A: LaunchPin = { kind: "pinned", revision: REV_A };

describe("engineStoreFrom", () => {
  it("names the store from LOOM_ENGINE_STORE, then XDG_CACHE_HOME, then the home directory", () => {
    expect(engineStoreFrom({ LOOM_ENGINE_STORE: "/srv/engines/" }, "/home/u")).toEqual({ ok: true, value: { kind: "at", root: "/srv/engines" } });
    expect(engineStoreFrom({ LOOM_ENGINE_STORE: "off" }, "/home/u")).toEqual({ ok: true, value: { kind: "off" } });
    expect(engineStoreFrom({ XDG_CACHE_HOME: "/var/cache" }, "/home/u")).toEqual({ ok: true, value: { kind: "at", root: "/var/cache/loom/engines" } });
    expect(engineStoreFrom({ XDG_CACHE_HOME: "relative" }, "/home/u")).toEqual({ ok: true, value: { kind: "at", root: "/home/u/.cache/loom/engines" } });
    expect(engineStoreFrom({ LOOM_ENGINE_STORE: "" }, "/home/u")).toEqual({ ok: true, value: { kind: "at", root: "/home/u/.cache/loom/engines" } });
  });

  it("refuses a relative store and a relative home rather than resolving them against a cwd", () => {
    expect(engineStoreFrom({ LOOM_ENGINE_STORE: "engines" }, "/home/u")).toMatchObject({ ok: false, error: expect.stringContaining("neither an absolute path nor off") });
    expect(engineStoreFrom({}, "home")).toMatchObject({ ok: false, error: expect.stringContaining("not absolute") });
  });
});

describe("the store's layout", () => {
  it("keeps each revision under its 64 hex digits, and a marker that names exactly it", () => {
    expect(revisionDirectoryName(REV_A)).toBe("a".repeat(64));
    expect(materializedEngineRoot("/s", REV_A)).toBe(`/s/${"a".repeat(64)}`);
    expect(markerNames(materializationMarkerText(REV_A), REV_A)).toBe(true);
    expect(markerNames(materializationMarkerText(REV_A), REV_B)).toBe(false);
    expect(markerNames("", REV_A)).toBe(false);
  });

  it("names staging directories so no launch can ever select one", () => {
    const name = stagingDirectoryName(REV_A, 42, "n0nce");
    expect(name.startsWith(".")).toBe(true);
    expect(name).not.toBe(revisionDirectoryName(REV_A));
  });
});

describe("launchPinOf", () => {
  it("reads a pinned revision, and launches the running engine for everything else", () => {
    expect(launchPinOf({ engine_revision: { schemaVersion: 1, kind: "pinned", revision: REV_A, adoptions: [] } })).toEqual(PINNED_A);
    for (const graph of [
      null, "graph", {}, { engine_revision: null }, { engine_revision: { kind: "self-hosted" } },
      { engine_revision: { kind: "pinned", revision: "HEAD" } }, { engine_revision: { kind: "floating", revision: REV_A } },
    ]) {
      expect(launchPinOf(graph)).toEqual({ kind: "unpinned" });
    }
  });
});

describe("launchInvocationOf", () => {
  it("knows an adoption, and nothing else, by its argv", () => {
    expect(launchInvocationOf(["helper", "orchestration", "adopt-engine-revision", "--reason", "r"])).toBe("adoption");
    expect(launchInvocationOf(["helper", "orchestration", "status"])).toBe("ordinary");
    expect(launchInvocationOf(["subagent-stop", "dispatch"])).toBe("ordinary");
    expect(launchInvocationOf(["helper", "adopt-engine-revision"])).toBe("ordinary");
    expect(launchInvocationOf([])).toBe("ordinary");
  });
});

describe("launchTarget", () => {
  const base = {
    harness: "claude",
    store: { ok: true, value: STORE },
    invocation: "ordinary",
    pin: () => PINNED_A,
    ownRoot: "/plugins/loom",
  } as const;

  it("runs the pinned copy of a pinned graph", () => {
    expect(launchTarget(base)).toEqual({ kind: "pinned", revision: REV_A, root: materializedEngineRoot(STORE.root, REV_A) });
  });

  it.each([
    ["Pi, whose CLI handshake binds the loaded package", { harness: "pi" }, "pi"],
    ["a store that names no directory", { store: { ok: false, error: "relative" } }, "store-unnamed"],
    ["a store switched off", { store: { ok: true, value: { kind: "off" } } }, "store-off"],
    ["an adoption, which moves the graph to the engine it was invoked from", { invocation: "adoption" }, "adoption"],
    ["no governing graph", { pin: () => NO_GRAPH }, "no-graph"],
    ["an unpinned graph", { pin: (): LaunchPin => ({ kind: "unpinned" }) }, "unpinned"],
    ["the pinned copy itself", { ownRoot: materializedEngineRoot(STORE.root, REV_A) }, "is-pinned-copy"],
  ] as const)("runs its own engine for %s", (_label, override, reason) => {
    expect(launchTarget({ ...base, ...override })).toEqual({ kind: "own", reason });
  });

  it("property: reads the graph's pin exactly when no reason before it decided", () => {
    const stores = fc.constantFrom<DomainResult<EngineStore, string>>(
      { ok: true, value: STORE }, { ok: true, value: { kind: "off" } }, { ok: false, error: "relative" },
    );
    const pins = fc.constantFrom<LaunchPin>(PINNED_A, NO_GRAPH, { kind: "unpinned" });
    fc.assert(fc.property(
      fc.constantFrom("claude" as const, "pi" as const), stores, fc.constantFrom("ordinary" as const, "adoption" as const), pins,
      (harness, store, invocation, pin) => {
        let reads = 0;
        const target = launchTarget({ harness, store, invocation, pin: () => { reads += 1; return pin; }, ownRoot: "/plugins/loom" });
        const decidedBefore = target.kind === "own" && ["pi", "store-unnamed", "store-off", "adoption"].includes(target.reason);
        expect(reads).toBe(decidedBefore ? 0 : 1);
        expect(decidedBefore).toBe(harness === "pi" || !store.ok || store.value.kind === "off" || invocation === "adoption");
      },
    ));
  });
});

describe("harnessOf", () => {
  it("is Pi exactly when a Pi signal is set", () => {
    expect(harnessOf({})).toBe("claude");
    expect(harnessOf({ PI_CODING_AGENT: "true" })).toBe("pi");
    expect(harnessOf({ PI_CODING_AGENT_DIR: "/a" })).toBe("pi");
    expect(harnessOf({ PI_CODING_AGENT: "" })).toBe("claude");
  });
});

describe("retiredStoreEntries", () => {
  const NOW = 10 * ENGINE_RETENTION_MS;
  const hex = fc.stringMatching(/^[0-9a-f]{64}$/);
  const age = fc.integer({ min: 0, max: 3 * ENGINE_RETENTION_MS });

  it("property: retires exactly the copies unused past retention, never a kept one, and the staging an old materialization left", () => {
    fc.assert(fc.property(
      fc.uniqueArray(fc.record({ name: hex, age }), { selector: (entry) => entry.name, maxLength: 8 }),
      // A directory listing names each entry once, so every generated group is unique by name.
      fc.uniqueArray(fc.record({ nonce: fc.stringMatching(/^[a-z0-9]{1,8}$/), age }), { selector: (entry) => entry.nonce, maxLength: 4 }),
      fc.uniqueArray(fc.record({ name: fc.stringMatching(/^[A-Za-z][A-Za-z0-9_.-]{0,12}$/), age }), { selector: (entry) => entry.name, maxLength: 4 }),
      fc.nat(),
      (copies, stagings, others, keepIndex) => {
        const keep = new Set(copies.length === 0 ? [] : [copies[keepIndex % copies.length]!.name]);
        const staging = stagings.map(({ nonce, age: a }) => ({ name: `.staging-${"c".repeat(64)}-1-${nonce}`, age: a }));
        const entries = [...copies, ...staging, ...others].map(({ name, age: a }) => ({ name, lastUsedMs: NOW - a }));
        const retired = new Set(retiredStoreEntries(entries, NOW, keep));
        for (const { name, age: a } of copies) expect(retired.has(name)).toBe(!keep.has(name) && a > ENGINE_RETENTION_MS);
        for (const { name, age: a } of staging) expect(retired.has(name)).toBe(a > ENGINE_STAGING_ABANDON_MS);
        for (const { name } of others) if (!/^[0-9a-f]{64}$/u.test(name)) expect(retired.has(name)).toBe(false);
      },
    ));
  });
});
