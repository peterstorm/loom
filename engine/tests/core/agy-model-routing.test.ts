import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EMPTY_AGY_MODEL_ROUTING,
  parseAgyModelRoutingConfig,
  resolveEffectiveAgyBinding,
} from "../../src/core/agy-model-routing";
import { MAX_AGY_CONFIG_BYTES } from "../../src/core/agy-global-mcp";
import { AGY_MODEL_CATALOG, lowerModelProfile, resolveAgentProfile } from "../../src/core/model-profiles";
import { loadAgyModelRouting } from "../../src/utils/agy-model-routing";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

describe("parseAgyModelRoutingConfig", () => {
  it("accepts empty/whitespace text as no overrides and minimal schemaVersion: 1", () => {
    expect(parseAgyModelRoutingConfig("")).toEqual({ ok: true, value: EMPTY_AGY_MODEL_ROUTING });
    expect(parseAgyModelRoutingConfig("   \n")).toEqual({ ok: true, value: EMPTY_AGY_MODEL_ROUTING });
    expect(parseAgyModelRoutingConfig(JSON.stringify({ schemaVersion: 1 }))).toEqual({ ok: true, value: EMPTY_AGY_MODEL_ROUTING });
  });

  it("parses valid all, work, profiles, and agents overrides targeting AGY_MODEL_CATALOG entries", () => {
    const parsed = parseAgyModelRoutingConfig(JSON.stringify({
      schemaVersion: 1,
      all: "Gemini Hydrogen (High)",
      work: { review: "Gemini Carbon (High)" },
      profiles: {
        implementation: "Gemini Neon (XHigh)",
        "general-review": "Gemini Neon (Medium)",
      },
      agents: {
        "code-reviewer": "Gemini Neon (High)",
      },
    }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.all).toBe("Gemini Hydrogen (High)");
    expect(parsed.value.work.review).toBe("Gemini Carbon (High)");
    expect(parsed.value.profiles.implementation).toBe("Gemini Neon (XHigh)");
    expect(parsed.value.agents["code-reviewer"]).toBe("Gemini Neon (High)");
  });

  it.each([
    ["missing schemaVersion", JSON.stringify({}), "schemaVersion must be 1"],
    ["wrong schemaVersion", JSON.stringify({ schemaVersion: 2 }), "schemaVersion must be 1"],
    ["unknown top-level key", JSON.stringify({ schemaVersion: 1, extra: true }), "unrecognized top-level key"],
    ["duplicate JSON keys", '{"schemaVersion":1,"profiles":{},"profiles":{}}', "duplicate"],
    ["unknown work kind", JSON.stringify({ schemaVersion: 1, work: { bogus: "Gemini Neon (High)" } }), "unknown work kind"],
    ["unknown profile id", JSON.stringify({ schemaVersion: 1, profiles: { bogus: "Gemini Neon (High)" } }), "bogus"],
    ["unknown agent name", JSON.stringify({ schemaVersion: 1, agents: { "not-an-agent": "Gemini Neon (High)" } }), "unknown Loom agent"],
    ["unknown model name", JSON.stringify({ schemaVersion: 1, profiles: { implementation: "gpt-99" } }), "valid agy model display name"],
    ["non-object root", "[]", "must be a JSON object"],
    ["malformed JSON", "{bad", "invalid JSON"],
  ])("fails closed on %s", (_label, text, fragment) => {
    const parsed = parseAgyModelRoutingConfig(text);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain(fragment);
  });
});

describe("resolveEffectiveAgyBinding", () => {
  it("applies agents > profiles > work > all > catalog default precedence", () => {
    const parsed = parseAgyModelRoutingConfig(JSON.stringify({
      schemaVersion: 1,
      all: "Gemini Hydrogen (High)",
      work: { review: "Gemini Carbon (Low)" },
      profiles: { "focused-review": "Gemini Neon (Medium)" },
      agents: { "code-reviewer": "Gemini Neon (XHigh)" },
    }));
    if (!parsed.ok) throw new Error(parsed.error);

    // Agent wins over profile/work/all.
    expect(resolveEffectiveAgyBinding("code-reviewer", parsed.value)).toEqual({
      ok: true,
      value: { harness: "agy", model: "Gemini Neon (XHigh)", modelId: AGY_MODEL_CATALOG["Gemini Neon (XHigh)"] },
    });

    // Profile wins over work/all (pr-test-analyzer has profile focused-review, work review, no agent override).
    expect(resolveEffectiveAgyBinding("pr-test-analyzer", parsed.value)).toEqual({
      ok: true,
      value: { harness: "agy", model: "Gemini Neon (Medium)", modelId: AGY_MODEL_CATALOG["Gemini Neon (Medium)"] },
    });

    // Work wins over all (spec-check-invoker has profile spec-check-review, work review).
    expect(resolveEffectiveAgyBinding("spec-check-invoker", parsed.value)).toEqual({
      ok: true,
      value: { harness: "agy", model: "Gemini Carbon (Low)", modelId: AGY_MODEL_CATALOG["Gemini Carbon (Low)"] },
    });

    // All wins over catalog default (code-implementer-agent has work implement, no work/profile/agent match).
    expect(resolveEffectiveAgyBinding("code-implementer-agent", parsed.value)).toEqual({
      ok: true,
      value: { harness: "agy", model: "Gemini Hydrogen (High)", modelId: AGY_MODEL_CATALOG["Gemini Hydrogen (High)"] },
    });

    // Empty config falls back to catalog default.
    const defaultImpl = resolveAgentProfile("code-implementer-agent");
    if (!defaultImpl.ok) throw new Error(defaultImpl.error.message);
    expect(resolveEffectiveAgyBinding("code-implementer-agent", EMPTY_AGY_MODEL_ROUTING)).toEqual({
      ok: true,
      value: lowerModelProfile(defaultImpl.value, "agy"),
    });
  });
});

describe("loadAgyModelRouting", () => {
  let root: string;

  beforeEach(() => {
    root = canonicalTempDir("loom-agy-routing-");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("returns empty overrides when the default routing file does not exist or LOOM_AGY_MODEL_ROUTING is whitespace", () => {
    expect(loadAgyModelRouting({ HOME: root })).toEqual({ ok: true, value: EMPTY_AGY_MODEL_ROUTING });
    expect(loadAgyModelRouting({ HOME: root, LOOM_AGY_MODEL_ROUTING: "   " })).toEqual({ ok: true, value: EMPTY_AGY_MODEL_ROUTING });
  });

  it("fails closed when LOOM_AGY_MODEL_ROUTING is explicitly set to a missing path", () => {
    const missing = join(root, "does-not-exist.json");
    const loaded = loadAgyModelRouting({ HOME: root, LOOM_AGY_MODEL_ROUTING: missing });
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.error).toContain("does not exist");
  });

  it("loads routing from LOOM_AGY_MODEL_ROUTING when set", () => {
    const custom = join(root, "custom-routing.json");
    writeFileSync(custom, JSON.stringify({ schemaVersion: 1, profiles: { mechanical: "Gemini Hydrogen (High)" } }), "utf8");
    const loaded = loadAgyModelRouting({ HOME: root, LOOM_AGY_MODEL_ROUTING: custom });
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.value.profiles.mechanical).toBe("Gemini Hydrogen (High)");
    }
  });

  it("refuses symlinks via O_NOFOLLOW", () => {
    const real = join(root, "real.json");
    writeFileSync(real, JSON.stringify({ schemaVersion: 1 }), "utf8");
    const configDir = join(root, ".gemini", "config");
    mkdirSync(configDir, { recursive: true });
    symlinkSync(real, join(configDir, "loom-model-routing.json"));
    const loaded = loadAgyModelRouting({ HOME: root });
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.error).toContain("symlink");
  });

  it("refuses oversize routing files", () => {
    const custom = join(root, "huge.json");
    writeFileSync(custom, " ".repeat(MAX_AGY_CONFIG_BYTES + 16), "utf8");
    const loaded = loadAgyModelRouting({ HOME: root, LOOM_AGY_MODEL_ROUTING: custom });
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.error).toContain("configuration read limit");
  });
});
