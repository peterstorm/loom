import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { MAX_OUTAGE_MS, NO_SESSION_BACKENDS, parseBackendOutages, parseSessionBackends } from "../../src/core/backend-availability";

const NOW = 1_000_000;
const file = (outages: unknown, schemaVersion: unknown = 1): string => JSON.stringify({ schemaVersion, outages });

describe("parseBackendOutages", () => {
  it("keeps the outages still in force and drops the ones that have ended", () => {
    expect(parseBackendOutages(file({
      later: { reason: "usage limit reached", until: NOW + 1 },
      now: { reason: "ended", until: NOW },
      past: { reason: "ended", until: NOW - 1 },
    }), NOW)).toEqual({ later: { reason: "usage limit reached", until: NOW + 1 } });
  });

  it.each([
    ["an absent file", null],
    ["text that is not JSON", "{"],
    ["another schema version", file({ a: { reason: "x", until: NOW + 1 } }, 2)],
    ["an entry of another shape", file({ a: { reason: "x" } })],
    ["an end no date can name", file({ a: { reason: "x", until: 1e300 } })],
    ["an end further off than any quota window, as from a wrong clock or unit", file({ a: { reason: "x", until: NOW + MAX_OUTAGE_MS + 1 } })],
    ["an entry without a provider", file({ "": { reason: "x", until: NOW + 1 } })],
    ["an entry with an unknown field", file({ a: { reason: "x", until: NOW + 1, key: "k" } })],
    ["a list", file([])],
  ])("knows no outage from %s", (_label, raw) => {
    expect(parseBackendOutages(raw, NOW)).toEqual({});
  });

  it("holds an outage exactly while its end lies ahead, within reason (property)", () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 2 ** 41 }), fc.integer({ min: -2 * MAX_OUTAGE_MS, max: 2 * MAX_OUTAGE_MS }), (now, ahead) => {
      expect(Object.keys(parseBackendOutages(file({ p: { reason: "x", until: now + ahead } }), now))).toEqual(ahead > 0 && ahead <= MAX_OUTAGE_MS ? ["p"] : []);
    }));
  });

  it("keeps the other backends' outages beside an entry it cannot use", () => {
    const good = { reason: "rate limited", until: NOW + 1 };
    expect(parseBackendOutages(file({ bad: { reason: "x" }, far: { reason: "x", until: 1e300 }, good }), NOW)).toEqual({ good });
  });

  it("is total over any text (property)", () => {
    fc.assert(fc.property(fc.oneof(fc.string(), fc.json()), (raw) => {
      expect(() => parseBackendOutages(raw, NOW)).not.toThrow();
    }));
  });
});

describe("parseSessionBackends", () => {
  it("reads the choice the launcher wrote", () => {
    expect(parseSessionBackends(JSON.stringify({ first: "parent", off: ["local"] }))).toEqual({ first: "parent", off: ["local"] });
  });

  it.each([
    ["an unset variable", undefined],
    ["an empty one", ""],
    ["text that is not JSON", "parent"],
    ["a missing field", JSON.stringify({ first: "parent" })],
    ["an unknown field", JSON.stringify({ first: null, off: [], only: "x" })],
    ["a list of non-names", JSON.stringify({ first: null, off: [1] })],
  ])("is no choice for %s", (_label, raw) => {
    expect(parseSessionBackends(raw)).toEqual(NO_SESSION_BACKENDS);
  });
});
