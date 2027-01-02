/** The report's shape is `agy usage --json` 1.6.1. */
import { describe, expect, it } from "vitest";
import { agyOutage as outageOf } from "../../src/core/agy-quota";

const agyOutage = (error: string, usage: string | null, now: number, reported = false) => outageOf({ error, reported }, usage, "gemini-helium", now);

const NOW = Date.parse("2026-12-25T10:00:00Z");
const groupsReport = (...groups: readonly unknown[]) => JSON.stringify({ status: "SUCCESS", command: { data: { groups } } });
const quotaGroup = (name: string, models: string, remaining_fraction: number, reset_time = "2026-12-26T12:00:00Z") => ({
  name,
  description: `Models within this group: ${models}`,
  buckets: [{ remaining_fraction, reset_time }],
});
const report = (...buckets: readonly Readonly<{ remaining_fraction: number; reset_time?: string }>[]) =>
  groupsReport({ name: "Gemini Models", buckets: buckets.map((bucket) => ({ window: "weekly", ...bucket })) });
const PLENTY = report({ remaining_fraction: 0.87, reset_time: "2026-12-28T12:00:00Z" });

describe("why an agy run failed", () => {
  it("is the quota when the report says it is used up, until the last spent window resets", () => {
    const spent = report({ remaining_fraction: 0, reset_time: "2026-12-25T12:00:00Z" }, { remaining_fraction: 0.001, reset_time: "2026-12-26T12:00:00Z" }, { remaining_fraction: 1 });
    expect(agyOutage("anything", spent, NOW)).toEqual({ reason: "usage limit reached", until: Date.parse("2026-12-26T12:00:00Z"), scope: "model" });
    expect(agyOutage("anything", report({ remaining_fraction: 0 }), NOW)?.until).toBeGreaterThan(NOW);
  });

  it("is the task when the quota is fine and the server answered", () => {
    expect(agyOutage("invalid model selection", PLENTY, NOW)).toBeNull();
  });

  // The first was seen live; the others are the statuses Google's API documents.
  it.each([
    ["503 No capacity available for model gemini-helium", "server unavailable"],
    ["HTTP 500 Internal error encountered", "server unavailable"],
    ["504 DEADLINE_EXCEEDED", "server unavailable"],
    ["429 RESOURCE_EXHAUSTED: too many requests per minute", "rate limited"],
    ["error 429: slow down", "rate limited"],
    ["dial tcp 1.2.3.4:443: connection refused", "not answering"],
    ["the test at line 429 checks the rate limiter", null],
    ["could not open docs/design in the worktree", null],
    ["cannot read line 500 of a file with 503 lines", null],
    ["documented usage limit in README", null],
  ])("is told by the error when quota is left: %s", (error, reason) => {
    expect(agyOutage(error, PLENTY, NOW)?.reason ?? null).toBe(reason);
  });

  it("is judged by the quota the model draws on, not by another model's", () => {
    const usage = groupsReport(quotaGroup("Gemini Models", "Gemini Helium, Gemini Hydrogen", 0.9), quotaGroup("Other Models", "Argon", 0));
    const outage = (model: string, raw = usage) => outageOf({ error: "agent failed", reported: true }, raw, model, NOW);
    expect(outage("gemini-helium")).toBeNull();
    expect(outage("argon")?.reason).toBe("usage limit reached");
    // A model no group names may draw on any of them, so it is out only when all are, until the first is back.
    expect(outage("neon")).toBeNull();
    // Generic words in group names ("Other", "Models") never match an unknown model by family.
    expect(outage("other-unknown")).toBeNull();
    expect(outage("models-unknown")).toBeNull();
    const spent = (name: string, reset_time: string) => ({ name, buckets: [{ remaining_fraction: 0, reset_time }] });
    const allSpent = groupsReport(spent("One", "2026-12-27T12:00:00Z"), spent("Two", "2026-12-26T12:00:00Z"));
    expect(outage("neon", allSpent)).toEqual({ reason: "usage limit reached", until: Date.parse("2026-12-26T12:00:00Z"), scope: "model" });
  });

  it("matches agy 1.6.1 versioned, effort-suffixed, and orchestrator model IDs to their quota group", () => {
    const geminiSpent = groupsReport(
      quotaGroup("Gemini Models", "Gemini Neon, Gemini Carbon, Gemini Helium, Gemini Hydrogen, Orchestrator (Neon), Orchestrator (Carbon)", 0, "2026-12-26T12:00:00Z"),
      quotaGroup("Claude and GPT models", "Claude Opus 5.5, Claude Sonnet 5.5", 0.38, "2026-12-27T12:00:00Z"),
    );
    const outage = (model: string, raw = geminiSpent) => outageOf({ error: "agent failed", reported: true }, raw, model, NOW);
    for (const model of ["gemini-4-neon", "gemini-4-neon-xhigh", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-helium", "gemini-pro-orchestrator-neon", "gemini-pro-orchestrator"]) {
      expect(outage(model)).toEqual({ reason: "usage limit reached", until: Date.parse("2026-12-26T12:00:00Z"), scope: "model" });
    }
    expect(outage("claude-opus-5-5")).toBeNull();
    expect(outage("claude-opus-5-5-high")).toBeNull();

    // Dotted versions and effort suffixes match directly against a spent Claude group while Gemini has quota left.
    const claudeSpent = groupsReport(
      quotaGroup("Gemini Models", "Gemini Neon, Gemini Helium", 0.9, "2026-12-26T12:00:00Z"),
      quotaGroup("Partner Models", "Claude Opus 5.5, Claude Sonnet 5.5", 0, "2026-12-27T12:00:00Z"),
    );
    for (const model of ["claude-opus-5-5", "claude-opus-5-5-high"]) {
      expect(outage(model, claudeSpent)).toEqual({ reason: "usage limit reached", until: Date.parse("2026-12-27T12:00:00Z"), scope: "model" });
    }
    expect(outage("gemini-4-neon", claudeSpent)).toBeNull();

    // When a family is split across groups, a versioned or effort-suffixed ID still resolves uniquely by description and an unknown member never guesses.
    const splitGemini = groupsReport(
      quotaGroup("Gemini Pro Models", "Gemini Neon, Gemini Carbon", 0, "2026-12-26T12:00:00Z"),
      quotaGroup("Gemini Flash Models", "Gemini Helium, Gemini Hydrogen", 0.9, "2026-12-27T12:00:00Z"),
    );
    expect(outage("gemini-4-neon", splitGemini)?.reason).toBe("usage limit reached");
    expect(outage("gemini-4-neon-xhigh", splitGemini)?.reason).toBe("usage limit reached");
    expect(outage("gemini-helium", splitGemini)).toBeNull();
    expect(outage("gemini-5-unknown", splitGemini)).toBeNull();

    // An ambiguous match at a specific tier never falls through to a coarser family match.
    const ambiguousNeon = groupsReport(
      quotaGroup("Gemini Models", "Gemini Neon", 0, "2026-12-26T12:00:00Z"),
      quotaGroup("Preview Models", "Gemini Neon", 0.9, "2026-12-27T12:00:00Z"),
    );
    expect(outage("gemini-4-neon", ambiguousNeon)).toBeNull();

    // Stripping numbers down to a single word never matches a multi-word model description.
    const singleWordTrap = groupsReport(
      quotaGroup("Other Models", "Gemini Neon", 0, "2026-12-26T12:00:00Z"),
      quotaGroup("Extra Models", "Argon", 0.9, "2026-12-27T12:00:00Z"),
    );
    expect(outage("neon-4", singleWordTrap)).toBeNull();
  });

  it("reads quota wording as a model-scoped usage limit when the usage report could not prove it", () => {
    expect(agyOutage("429 quota exceeded for model", null, NOW, true)).toMatchObject({ reason: "usage limit reached", scope: "model" });
    expect(agyOutage("Individual quota reached", PLENTY, NOW, true)).toMatchObject({ reason: "usage limit reached", scope: "model" });
    expect(agyOutage("You have reached your usage limit.", PLENTY, NOW, true)).toMatchObject({ reason: "usage limit reached", scope: "model" });
  });

  it("is the login when the run or the report says so", () => {
    expect(agyOutage("You are not logged into Antigravity", null, NOW)?.reason).toBe("login refused");
    expect(agyOutage("authentication failed or timed out", null, NOW)?.reason).toBe("login refused");
    expect(agyOutage("failed", JSON.stringify({ status: "ERROR", error: "You are not logged into Antigravity" }), NOW)?.reason).toBe("login refused");
  });

  it("is a program that does not answer when there is no report to read", () => {
    for (const usage of [null, "not json", "{}", '{"status":"SUCCESS"}']) expect(agyOutage("failed", usage, NOW)?.reason).toBe("not answering");
  });

  it("is the task when the run ended with its own result, though the quota could not be read", () => {
    expect(agyOutage("agent failed", null, NOW, true)).toBeNull();
    expect(agyOutage("503 No capacity available", null, NOW, true)?.reason).toBe("server unavailable");
  });
});
