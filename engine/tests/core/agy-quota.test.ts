/** The report's shape is `agy usage --json` 1.6.1. */
import { describe, expect, it } from "vitest";
import { agyOutage } from "../../src/core/agy-quota";

const NOW = Date.parse("2026-12-25T10:00:00Z");
const report = (...buckets: readonly Readonly<{ remaining_fraction: number; reset_time?: string }>[]) => JSON.stringify({
  status: "SUCCESS", command: { data: { groups: [{ name: "Gemini Models", buckets: buckets.map((bucket) => ({ window: "weekly", ...bucket })) }] } },
});
const PLENTY = report({ remaining_fraction: 0.87, reset_time: "2026-12-28T12:00:00Z" });

describe("why an agy run failed", () => {
  it("is the quota when the report says it is used up, until the last spent window resets", () => {
    const spent = report({ remaining_fraction: 0, reset_time: "2026-12-25T12:00:00Z" }, { remaining_fraction: 0.001, reset_time: "2026-12-26T12:00:00Z" }, { remaining_fraction: 1 });
    expect(agyOutage("anything", spent, NOW)).toEqual({ reason: "usage limit reached", until: Date.parse("2026-12-26T12:00:00Z") });
    expect(agyOutage("anything", report({ remaining_fraction: 0 }), NOW)?.until).toBeGreaterThan(NOW);
  });

  it("is the task when the quota is fine and the server answered", () => {
    expect(agyOutage("invalid model selection", PLENTY, NOW)).toBeNull();
  });

  it("is the server when it had no capacity", () => {
    expect(agyOutage("503 No capacity available for model gemini-helium", PLENTY, NOW)?.reason).toBe("server unavailable");
  });

  it("is the login when the run or the report says so", () => {
    expect(agyOutage("You are not logged into Antigravity", null, NOW)?.reason).toBe("login refused");
    expect(agyOutage("failed", JSON.stringify({ status: "ERROR", error: "You are not logged into Antigravity" }), NOW)?.reason).toBe("login refused");
  });

  it("is a program that does not answer when there is no report to read", () => {
    for (const usage of [null, "not json", "{}", '{"status":"SUCCESS"}']) expect(agyOutage("failed", usage, NOW)?.reason).toBe("not answering");
  });
});
