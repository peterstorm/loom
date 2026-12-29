import { describe, expect, it } from "vitest";
import { parseSessionBackends } from "../../src/core/session-backends";
import fc from "fast-check";
import {
  classifyModelRef,
  parseModelRef,
  parseModelRoutingConfig,
  resolveAgentLaunchBinding,
  resolveEffectivePiBinding,
  resolveEffectivePiBindingFromParent,
  providersToObserve,
  unmatchablePatternReason,
  type EffectivePiBinding,
  type ModelRoutingConfig,
  type RoutingWorkload,
  type ServedModels,
} from "../../src/core/model-routing";
import type { ModelRef } from "../../src/core/model-reference";
import { NO_BACKEND_OBSERVATION } from "../../src/core/backend-availability";
import { AGENT_POLICIES, type PiBinding } from "../../src/core/model-profiles";

const declared: PiBinding = Object.freeze({
  harness: "pi",
  provider: "openai-codex",
  model: "gpt-5.6-sol",
  thinking: "high",
});

const declaredMini: PiBinding = Object.freeze({
  harness: "pi",
  provider: "openai-codex",
  model: "gpt-5.4-mini",
  thinking: "medium",
});

const localConfigRaw = {
  schemaVersion: 1,
  defaultClass: "cloud",
  modelClasses: { local: ["desktop-vllm/*", "desktop-muse/*"] },
  targets: {
    qwen: { model: "desktop-vllm/qwen3.8-27b", thinkingLevel: "xhigh" },
    glm: { model: "desktop-vllm/glm-5.3-flash-exl3-k4-vision-mtp", thinkingLevel: "max" },
  },
  rules: [{ id: "local-parent", when: { parentClass: "local" }, use: { kind: "parent" } }],
};

const localConfigParsed = parseModelRoutingConfig(localConfigRaw);
if (!localConfigParsed.ok) throw new Error(localConfigParsed.error.message);
const localConfig: ModelRoutingConfig = localConfigParsed.value;

const qwenRef: ModelRef = { provider: "desktop-vllm", model: "qwen3.8-27b" };
const codexRef: ModelRef = { provider: "openai-codex", model: "gpt-5.6-sol" };

/** The child the resolver tests route when the rule under test names none. */
const REVIEWER: RoutingWorkload = { workload: "subagent", profile: "general-review", agent: "code-reviewer", work: "review", cliRefusals: { agy: null, claude: null } };

/** The routed binding for a ref-only parent; a routing refusal fails the test. */
function routed(
  declaredBinding: PiBinding,
  parentRef: ModelRef | null,
  config: ModelRoutingConfig | null,
  served: ServedModels = {},
): EffectivePiBinding {
  const result = resolveEffectivePiBinding(declaredBinding, { config, parentRef, served }, REVIEWER);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

/** The routed binding for a parent with its own thinking level; a routing refusal fails the test. */
function fromParent(
  declaredBinding: PiBinding,
  parent: EffectivePiBinding,
  config: ModelRoutingConfig | null,
  workload: RoutingWorkload = REVIEWER,
  served: ServedModels = {},
): EffectivePiBinding {
  const result = resolveEffectivePiBindingFromParent(declaredBinding, parent, { config, served }, workload);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

const parse = (raw: unknown): ModelRoutingConfig => {
  const parsed = parseModelRoutingConfig(raw);
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.value;
};

describe("parseModelRef", () => {
  it("parses a valid provider/model ref into a frozen value object", () => {
    const result = parseModelRef("desktop-vllm/qwen3.8-27b");
    expect(result).toEqual({ ok: true, value: { provider: "desktop-vllm", model: "qwen3.8-27b" } });
    if (result.ok) expect(Object.isFrozen(result.value)).toBe(true);
  });

  it("takes everything after the first slash for the id, and gives the name back (property)", () => {
    const part = fc.string({ minLength: 1 }).filter((text) => !/[\s*/]/u.test(text));
    fc.assert(fc.property(part, fc.array(part, { minLength: 1, maxLength: 4 }), (provider, ids) => {
      const model = ids.join("/");
      expect(parseModelRef(`${provider}/${model}`)).toEqual({ ok: true, value: { provider, model } });
    }));
  });

  it.each([
    ["not a string", 42],
    ["no slash", "qwen3.8-27b"],
    ["empty provider", "/model"],
    ["empty model", "provider/"],
    ["whitespace", "provider/ model"],
    ["wildcard", "provider/*"],
  ])("rejects %s", (_label, raw) => {
    const result = parseModelRef(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("invalid-model-ref");
  });
});

describe("parseModelRoutingConfig", () => {
  it("parses a valid config", () => {
    const result = parseModelRoutingConfig(localConfigRaw);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.schemaVersion).toBe(1);
      expect(result.value.defaultClass).toBe("cloud");
      expect(Object.keys(result.value.targets)).toEqual(["qwen", "glm"]);
      expect(result.value.targets.qwen).toEqual({
        kind: "exact",
        provider: "desktop-vllm",
        model: "qwen3.8-27b",
        thinking: "xhigh",
      });
      expect(Object.isFrozen(result.value)).toBe(true);
    }
  });

  it("rejects a non-object", () => {
    expect(parseModelRoutingConfig("nope").ok).toBe(false);
    expect(parseModelRoutingConfig(null).ok).toBe(false);
  });

  it("rejects a wrong schemaVersion", () => {
    const result = parseModelRoutingConfig({ ...localConfigRaw, schemaVersion: 2 });
    expect(result.ok).toBe(false);
  });

  it("rejects a missing or malformed modelClasses", () => {
    expect(parseModelRoutingConfig({ ...localConfigRaw, modelClasses: "x" }).ok).toBe(false);
    expect(parseModelRoutingConfig({ ...localConfigRaw, modelClasses: { local: "not-array" } }).ok).toBe(false);
    expect(parseModelRoutingConfig({ ...localConfigRaw, modelClasses: { local: ["" as unknown as string] } }).ok).toBe(false);
  });

  it("rejects a malformed rule", () => {
    expect(parseModelRoutingConfig({ ...localConfigRaw, rules: [{ id: "x", when: { parentClass: "local" }, use: { kind: "bogus" } }] }).ok).toBe(false);
    expect(parseModelRoutingConfig({ ...localConfigRaw, rules: [{ id: "x", when: { parentClass: "local" }, use: { kind: "named", target: "missing" } }] }).ok).toBe(false);
    expect(parseModelRoutingConfig({ ...localConfigRaw, rules: [{ id: "", when: { parentClass: "local" }, use: { kind: "parent" } }] }).ok).toBe(false);
    expect(parseModelRoutingConfig({ ...localConfigRaw, rules: "nope" }).ok).toBe(false);
  });

  it("rejects a rule whose parent class can never be produced", () => {
    const result = parseModelRoutingConfig({
      ...localConfigRaw,
      rules: [{ id: "typo", when: { parentClass: "locla" }, use: { kind: "parent" } }],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain("not produced by modelClasses or defaultClass");
  });

  it("accepts a rule matching the default class without a modelClasses entry", () => {
    const result = parseModelRoutingConfig({
      ...localConfigRaw,
      rules: [{ id: "cloud-default", when: { parentClass: "cloud" }, use: { kind: "declared" } }],
    });
    expect(result.ok).toBe(true);
  });

  it.each([
    ["a name without a provider can never match", "desktop-vllm"],
    ["a star for part of a name can never match", "desktop-vllm/qwen*"],
    ["an empty provider segment can never match", "/model"],
    ["an empty model segment can never match", "provider/"],
    ["a whitespace provider segment can never match a whitespace-free ref", " desktop-vllm/*"],
    ["a whitespace model segment can never match a whitespace-free ref", "desktop-vllm/ m"],
    ["a Unicode whitespace segment can never match a whitespace-free ref", "desktop-vllm/\u00a0m"],
  ])("rejects an unmatchable pattern: %s", (_label, pattern) => {
    const result = parseModelRoutingConfig({ ...localConfigRaw, modelClasses: { local: [pattern] } });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("invalid-routing-config");
      expect(result.error.message).toContain("can never match");
    }
  });

  it("accepts every pattern shape that can match", () => {
    for (const pattern of ["desktop-vllm/*", "desktop-vllm/qwen3.8-27b", "openrouter/qwen/qwen4", "*/m", "*/*"]) {
      const result = parseModelRoutingConfig({ ...localConfigRaw, modelClasses: { local: [pattern] } });
      expect(result.ok, pattern).toBe(true);
    }
  });
});

describe("unmatchablePatternReason", () => {
  it("is null for matchable patterns", () => {
    for (const pattern of ["desktop-vllm/*", "a/b", "*/m", "*/*"]) {
      expect(unmatchablePatternReason(pattern), pattern).toBeNull();
    }
  });

  it("names the defect for dead patterns", () => {
    expect(unmatchablePatternReason("desktop-vllm")).toContain("with neither empty");
    expect(unmatchablePatternReason("/m")).toContain("with neither empty");
    expect(unmatchablePatternReason("a/b*")).toContain("a whole model");
    expect(unmatchablePatternReason("a /b")).toContain("whitespace");
  });
});

describe("classifyModelRef", () => {
  it("classifies a local provider/model as local", () => {
    expect(classifyModelRef(qwenRef, localConfig)).toBe("local");
    expect(classifyModelRef({ provider: "desktop-muse", model: "anything" }, localConfig)).toBe("local");
  });

  it("classifies an unmatched ref as the default class", () => {
    expect(classifyModelRef(codexRef, localConfig)).toBe("cloud");
  });
});

describe("resolveEffectivePiBinding", () => {
  it("returns the declared binding when the parent ref is absent", () => {
    expect(routed(declared, null, localConfig)).toEqual({
      provider: "openai-codex",
      model: "gpt-5.6-sol",
      thinking: "high",
    });
  });

  it("returns the declared binding when the config is absent", () => {
    expect(routed(declared, qwenRef, null)).toEqual({
      provider: "openai-codex",
      model: "gpt-5.6-sol",
      thinking: "high",
    });
  });

  it("inherits the parent model when the parent is local and a parent rule matches", () => {
    expect(routed(declared, qwenRef, localConfig)).toEqual({
      provider: "desktop-vllm",
      model: "qwen3.8-27b",
      thinking: "high",
    });
  });

  it("keeps the declared binding when the parent is not local", () => {
    expect(routed(declared, codexRef, localConfig)).toEqual({
      provider: "openai-codex",
      model: "gpt-5.6-sol",
      thinking: "high",
    });
  });

  it("keeps the declared thinking level when only a parent model ref is available", () => {
    expect(routed(declaredMini, qwenRef, localConfig).thinking).toBe("medium");
  });

  it("inherits the active parent's complete binding when its thinking level is available", () => {
    expect(fromParent(declared, {
      provider: "desktop-vllm",
      model: "qwen3.8-27b",
      thinking: "xhigh",
    }, localConfig)).toEqual({
      provider: "desktop-vllm",
      model: "qwen3.8-27b",
      thinking: "xhigh",
    });
  });

  it("uses a named exact target including its thinking level", () => {
    const named = parseModelRoutingConfig({
      ...localConfigRaw,
      rules: [{ id: "local-glm", when: { parentClass: "local" }, use: { kind: "named", target: "glm" } }],
    });
    if (!named.ok) throw new Error(named.error.message);
    expect(fromParent(declared, {
      provider: "desktop-vllm",
      model: "qwen3.8-27b",
      thinking: "xhigh",
    }, named.value)).toEqual({
      provider: "desktop-vllm",
      model: "glm-5.3-flash-exl3-k4-vision-mtp",
      thinking: "max",
    });
  });

  it("lets a more-specific workload/profile rule select a named target", () => {
    const specific = parseModelRoutingConfig({
      ...localConfigRaw,
      rules: [
        { id: "local-parent", when: { parentClass: "local" }, use: { kind: "parent" } },
        {
          id: "local-review-glm",
          when: { parentClass: "local", workload: "subagent", profile: "general-review" },
          use: { kind: "named", target: "glm" },
        },
      ],
    });
    if (!specific.ok) throw new Error(specific.error.message);
    expect(fromParent(declared, {
      provider: "desktop-vllm",
      model: "qwen3.8-27b",
      thinking: "xhigh",
    }, specific.value, {
      workload: "subagent",
      profile: "general-review",
      agent: "code-reviewer",
      work: "review",
      cliRefusals: { agy: null, claude: null },
    }).model).toBe("glm-5.3-flash-exl3-k4-vision-mtp");
  });

  it("rejects equal-specificity rules that can match the same workload", () => {
    const ambiguous = parseModelRoutingConfig({
      ...localConfigRaw,
      rules: [
        {
          id: "by-profile",
          when: { parentClass: "local", profile: "general-review" },
          use: { kind: "parent" },
        },
        {
          id: "by-agent",
          when: { parentClass: "local", agent: "code-reviewer" },
          use: { kind: "named", target: "glm" },
        },
      ],
    });
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) expect(ambiguous.error.message).toContain("equal-specificity routing rules");
  });

  it("keeps the declared binding when a matching rule says 'declared'", () => {
    const config: ModelRoutingConfig = Object.freeze({
      schemaVersion: 1,
      defaultClass: "cloud",
      modelClasses: Object.freeze({ local: Object.freeze(["desktop-vllm/*"]) }),
      targets: Object.freeze({}),
      rules: Object.freeze([Object.freeze({ id: "r", when: Object.freeze({ parentClass: "local" }), use: Object.freeze({ kind: "declared" }) })]),
    });
    expect(routed(declared, qwenRef, config).model).toBe("gpt-5.6-sol");
  });

  it("keeps the declared binding when no rule matches the parent class", () => {
    const config: ModelRoutingConfig = Object.freeze({
      schemaVersion: 1,
      defaultClass: "cloud",
      modelClasses: Object.freeze({ local: Object.freeze(["desktop-vllm/*"]) }),
      targets: Object.freeze({}),
      rules: Object.freeze([Object.freeze({ id: "r", when: Object.freeze({ parentClass: "other" }), use: Object.freeze({ kind: "parent" }) })]),
    });
    expect(routed(declared, qwenRef, config).model).toBe("gpt-5.6-sol");
  });
});

describe("model-routing property tests", () => {
  const modelRefArb: fc.Arbitrary<ModelRef> = fc
    .tuple(fc.string({ minLength: 1, maxLength: 8 }).filter((s) => !s.includes("/") && !/\s/.test(s)), fc.string({ minLength: 1, maxLength: 8 }).filter((s) => !s.includes("/") && !/\s/.test(s)))
    .map(([provider, model]) => Object.freeze({ provider, model }));

  it("resolveEffectivePiBinding is total and always preserves the declared thinking level", () => {
    fc.assert(
      fc.property(modelRefArb, fc.constantFrom(null, localConfig), fc.constantFrom(declared, declaredMini), (parentRef, config, declaredBinding) => {
        const result: EffectivePiBinding = routed(declaredBinding, parentRef, config);
        expect(result.thinking).toBe(declaredBinding.thinking);
        expect(typeof result.provider).toBe("string");
        expect(typeof result.model).toBe("string");
      }),
      { numRuns: 200 },
    );
  });

  it("resolves to the declared binding whenever the parent is not local or the config/parent is absent", () => {
    fc.assert(
      fc.property(modelRefArb, fc.constantFrom(declared, declaredMini), (parentRef, declaredBinding) => {
        const parentClass = classifyModelRef(parentRef, localConfig);
        if (parentClass === "local") return; // the inherit case is covered separately
        const result = routed(declaredBinding, parentRef, localConfig);
        expect(result.provider).toBe(declaredBinding.provider);
        expect(result.model).toBe(declaredBinding.model);
      }),
      { numRuns: 200 },
    );
  });

  it("inherits exactly the parent provider/model for a local parent under the local-parent rule", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 8 }).filter((s) => !s.includes("/") && !/\s/.test(s)), fc.constantFrom(declared, declaredMini), (model, declaredBinding) => {
        const parentRef: ModelRef = Object.freeze({ provider: "desktop-vllm", model });
        const result = routed(declaredBinding, parentRef, localConfig);
        expect(result.provider).toBe("desktop-vllm");
        expect(result.model).toBe(model);
      }),
      { numRuns: 200 },
    );
  });
});

/**
 * Served targets: `{ "served": "<provider>" }` stands for whatever single
 * model the provider serves now. The shell probes it; the policy only reads
 * the probe's answer, and refuses rather than fall back when it is unknown.
 * The config mirrors the operator's live policy shape.
 */
describe("served routing targets", () => {
  const servedConfigRaw = {
    schemaVersion: 1,
    defaultClass: "cloud",
    modelClasses: { local: ["desktop-vllm/*", "llama.cpp/*"] },
    targets: {
      served: { served: "desktop-vllm" },
      "served-max": { served: "desktop-vllm", thinkingLevel: "max" },
    },
    rules: [
      { id: "local-desktop-children-use-served", when: { parentClass: "local", parentModel: "desktop-vllm/*" }, use: { kind: "named", target: "served" } },
      { id: "other-local-children-inherit-parent", when: { parentClass: "local" }, use: { kind: "parent" } },
      { id: "cloud-workers-use-parent", when: { parentClass: "cloud", workload: "subagent", agent: "worker" }, use: { kind: "parent" } },
      { id: "cloud-children-use-served", when: { parentClass: "cloud" }, use: { kind: "named", target: "served-max" } },
    ],
  };
  const servedConfig = parse(servedConfigRaw);
  const warmind: ServedModels = { "desktop-vllm": { kind: "served", ref: { provider: "desktop-vllm", model: "warmind-1017" } } };
  const llamaParent: ModelRef = { provider: "llama.cpp", model: "gemma" };

  describe("parsing", () => {
    it("parses a served target, with or without a pinned thinking level", () => {
      expect(servedConfig.targets.served).toEqual({ kind: "served", provider: "desktop-vllm", thinking: null });
      expect(servedConfig.targets["served-max"]).toEqual({ kind: "served", provider: "desktop-vllm", thinking: "max" });
    });

    it.each([
      ["both model and served", { model: "desktop-vllm/x", served: "desktop-vllm", thinkingLevel: "high" }, "exactly one of model"],
      ["neither model nor served", { thinkingLevel: "high" }, "exactly one of model"],
      ["a served value that is not a provider name", { served: "desktop-vllm/x" }, "served must be a provider name"],
      ["an empty served provider", { served: "" }, "served must be a provider name"],
      ["a non-string served provider", { served: 7 }, "served must be a provider name"],
      ["an invalid thinking level", { served: "desktop-vllm", thinkingLevel: "huge" }, "thinkingLevel must be an exact thinking level"],
      ["an unknown field", { served: "desktop-vllm", fallback: "x" }, "unknown field fallback"],
      ["an exact model without a thinking level", { model: "desktop-vllm/x" }, "must have an exact thinkingLevel"],
      ["a target that is not an object", "desktop-vllm", "must be an object"],
    ])("rejects a target with %s", (_label, target, message) => {
      const result = parseModelRoutingConfig({ ...servedConfigRaw, targets: { ...servedConfigRaw.targets, broken: target } });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("invalid-routing-config");
        expect(result.error.message).toContain(message);
      }
    });
  });

  describe("which providers a parent needs probed", () => {
    it("names the served providers of every rule that can match the parent", () => {
      expect(providersToObserve(servedConfig, codexRef)).toEqual({ served: ["desktop-vllm"], logins: [] });
      expect(providersToObserve(servedConfig, qwenRef)).toEqual({ served: ["desktop-vllm"], logins: [] });
    });

    it("names none when no reachable rule selects a served target, or there is no parent or config", () => {
      const none = { served: [], logins: [] };
      expect(providersToObserve(servedConfig, llamaParent)).toEqual(none);
      expect(providersToObserve(servedConfig, null)).toEqual(none);
      expect(providersToObserve(null, codexRef)).toEqual(none);
      expect(providersToObserve(localConfig, qwenRef)).toEqual(none);
    });

    it("splits a firstAvailable list into the providers to list and the logins to check", () => {
      const config = parse({
        ...servedConfigRaw,
        targets: {
          local: { served: "desktop-vllm" },
          gemini: { model: "agy/gemini-helium", thinkingLevel: "high" },
          pinned: { model: "desktop-vllm/pinned", thinkingLevel: "high" },
          list: { firstAvailable: ["local", "parent", "gemini", "pinned"] },
        },
        rules: [{ id: "cloud", when: { parentClass: "cloud" }, use: { kind: "named", target: "list" } }],
      });
      expect(providersToObserve(config, codexRef)).toEqual({ served: ["desktop-vllm"], logins: ["agy", "openai-codex"] });
      expect(providersToObserve(config, qwenRef)).toEqual({ served: [], logins: [] });
    });

    it("adds every chosen backend, and the single routes a choice may fall back to", () => {
      const config = parse({
        ...servedConfigRaw,
        targets: {
          local: { served: "desktop-vllm" },
          gemini: { model: "agy/gemini-helium", thinkingLevel: "high" },
          pinned: { model: "claude/opus", thinkingLevel: "high" },
          list: { firstAvailable: ["gemini"] },
        },
        rules: [
          { id: "cloud", when: { parentClass: "cloud" }, use: { kind: "parent" } },
          { id: "cloud-worker", when: { parentClass: "cloud", agent: "worker" }, use: { kind: "named", target: "pinned" } },
          { id: "cloud-scout", when: { parentClass: "cloud", agent: "scout" }, use: { kind: "declared" } },
          { id: "local", when: { parentClass: "local" }, use: { kind: "named", target: "list" } },
        ],
      });
      const choice = (over: object) => parseSessionBackends(JSON.stringify({ off: [], everything: null, work: {}, agents: {}, ...over }));
      const row = (...backends: unknown[]) => ({ only: true, backends });
      expect(providersToObserve(config, codexRef)).toEqual({ served: [], logins: [] });
      expect(providersToObserve(config, codexRef, choice({ off: ["gemini"] }))).toEqual({ served: [], logins: ["claude", "openai-codex"] });
      expect(providersToObserve(config, codexRef, choice({
        everything: row("local", "missing", "list"),
        work: { review: row("gemini") },
        agents: { scout: row({ model: "github-copilot/gpt", thinkingLevel: "high" }, "parent") },
      }))).toEqual({ served: ["desktop-vllm"], logins: ["agy", "claude", "github-copilot", "openai-codex"] });
    });
  });

  describe("resolution", () => {
    it("resolves a served target to the probed model at its pinned thinking level", () => {
      expect(routed(declared, codexRef, servedConfig, warmind)).toEqual({ provider: "desktop-vllm", model: "warmind-1017", thinking: "max" });
    });

    it("carries the parent's thinking level over when the served target pins none", () => {
      expect(fromParent(declared, { ...qwenRef, thinking: "low" }, servedConfig, REVIEWER, warmind))
        .toEqual({ provider: "desktop-vllm", model: "warmind-1017", thinking: "low" });
      // A ref-only parent's thinking is the declared one.
      expect(routed(declaredMini, qwenRef, servedConfig, warmind).thinking).toBe("medium");
    });

    it("lets a more specific rule keep the parent instead of the served target", () => {
      const parent: EffectivePiBinding = { ...codexRef, thinking: "high" };
      expect(fromParent(declared, parent, servedConfig, { workload: "subagent", profile: "none", agent: "worker", work: "implement", cliRefusals: { agy: null, claude: null } }, warmind)).toEqual(parent);
    });

    it("needs no probe for a parent whose deciding rule names no served target", () => {
      expect(routed(declared, llamaParent, servedConfig, {})).toEqual({ ...llamaParent, thinking: "high" });
    });

    it("refuses, naming the rule, target, provider and typed cause, when the served model is unknown", () => {
      const cause = { kind: "not-one-model", url: "http://h/v1/models", served: ["a", "b"] } as const;
      const result = resolveEffectivePiBinding(declared, {
        config: servedConfig,
        parentRef: codexRef,
        served: { "desktop-vllm": { kind: "unknown", cause } },
      }, REVIEWER);
      expect(result).toEqual({
        ok: false,
        error: {
          kind: "served-model-unknown",
          ruleId: "cloud-children-use-served",
          target: "served-max",
          provider: "desktop-vllm",
          cause,
          message: "routing rule cloud-children-use-served selects target \"served-max\", served by provider 'desktop-vllm', " +
            "whose model is unknown: http://h/v1/models lists 2 models (a, b); a served target needs exactly one — " +
            "serve one model, or route the child to an exact model",
        },
      });
    });

    it("refuses a provider the context never probed, and a probe keyed to the wrong provider", () => {
      const unprobed = resolveEffectivePiBinding(declared, { config: servedConfig, parentRef: codexRef, served: {} }, REVIEWER);
      expect(unprobed).toMatchObject({ ok: false, error: { kind: "served-model-unknown", cause: { kind: "not-probed" } } });
      if (!unprobed.ok) expect(unprobed.error.message).toContain("the routing context did not probe it");
      const misKeyed = resolveEffectivePiBinding(declared, {
        config: servedConfig,
        parentRef: codexRef,
        served: { "desktop-vllm": { kind: "served", ref: { provider: "other", model: "m" } } },
      }, REVIEWER);
      expect(misKeyed).toMatchObject({ ok: false, error: { cause: { kind: "foreign-model", provider: "other", model: "m" } } });
      if (!misKeyed.ok) expect(misKeyed.error.message).toContain("a model of another provider");
    });

    it("carries the refusal through an Agent's launch binding", () => {
      const launch = resolveAgentLaunchBinding("code-reviewer", {
        config: servedConfig,
        parentRef: codexRef,
        served: { "desktop-vllm": { kind: "unknown", cause: { kind: "unreachable", url: "http://h/v1/models", detail: "down" } } },
      });
      expect(launch.ok).toBe(false);
      if (!launch.ok) expect(launch.error.kind).toBe("served-model-unknown");
    });

    it("always launches a served route on exactly the probed model, or refuses — never another binding", () => {
      const segment = fc.stringMatching(/^[a-z0-9.-]{1,10}$/);
      const observation = fc.oneof(
        segment.map((model) => ({ kind: "served" as const, ref: { provider: "desktop-vllm", model } })),
        fc.string().map((detail) => ({ kind: "unknown" as const, cause: { kind: "unreachable" as const, url: "http://h/v1/models", detail } })),
      );
      fc.assert(fc.property(observation, fc.constantFrom(codexRef, qwenRef), (observed, parentRef) => {
        const result = resolveEffectivePiBinding(declared, { config: servedConfig, parentRef, served: { "desktop-vllm": observed } }, REVIEWER);
        if (observed.kind === "unknown") {
          expect(result.ok).toBe(false);
          return;
        }
        expect(result.ok && result.value.provider === "desktop-vllm" && result.value.model === observed.ref.model).toBe(true);
      }));
    });
  });
});

describe("a CLI backend that cannot do the child's work", () => {
  const REFUSAL = "it may write";
  /** Every backend is signed in, so only what the child may do decides. */
  const route = (target: object, claude: string | null, agy = claude) => resolveEffectivePiBinding(declared, {
    config: parse({
      schemaVersion: 1, defaultClass: "cloud", modelClasses: { local: ["desktop-vllm/*"] },
      targets: {
        claude: { model: "claude/claude-opus-5-6", thinkingLevel: "high" },
        gemini: { model: "agy/gemini-helium", thinkingLevel: "high" },
        chosen: target,
      },
      rules: [{ id: "children", when: { parentClass: "cloud" }, use: { kind: "named", target: "chosen" } }],
    }),
    parentRef: codexRef,
    served: {},
    backends: { ...NO_BACKEND_OBSERVATION, logins: { claude: true, agy: true, "openai-codex": true } },
  }, { ...REVIEWER, cliRefusals: { claude, agy } });

  it("is passed over in a list, which no other backend is", () => {
    const list = { firstAvailable: ["claude", "gemini", "parent"] };
    expect(route(list, null)).toMatchObject({ ok: true, value: { provider: "claude", model: "claude-opus-5-6" } });
    expect(route(list, REFUSAL)).toMatchObject({ ok: true, value: codexRef });
    expect(route(list, REFUSAL, null)).toMatchObject({ ok: true, value: { provider: "agy" } });
  });

  it("is named with its reason when the list holds nothing else", () => {
    expect(route({ firstAvailable: ["claude", "gemini"] }, REFUSAL)).toMatchObject({
      ok: false,
      error: { kind: "no-backend-available", skipped: [{ entry: "claude", reason: REFUSAL }, { entry: "gemini", reason: REFUSAL }] },
    });
  });

  it("is refused as a rule's only target, and used when it can do the work", () => {
    const only = { model: "claude/claude-opus-5-6", thinkingLevel: "high" };
    expect(route(only, REFUSAL)).toMatchObject({ ok: false, error: { kind: "backend-unfit", provider: "claude", message: expect.stringContaining(REFUSAL) } });
    expect(route(only, null)).toMatchObject({ ok: true, value: { provider: "claude" } });
  });
});

describe("a choice made with /backends", () => {
  const config = parse({
    schemaVersion: 1, defaultClass: "cloud", modelClasses: { local: ["desktop-vllm/*"] },
    targets: { gemini: { model: "google/helium", thinkingLevel: "low" } },
    rules: [{ id: "cloud-reviews", when: { parentClass: "cloud", agent: "comment-analyzer" }, use: { kind: "declared" } }],
  });
  const launch = (choice: object, workload: Partial<RoutingWorkload> = {}, parentRef: ModelRef | null = codexRef) => resolveEffectivePiBinding(declared, {
    config, parentRef, served: {},
    backends: { ...NO_BACKEND_OBSERVATION, logins: { google: true, "openai-codex": true, "github-copilot": true }, outages: {}, session: parseSessionBackends(JSON.stringify({ off: [], everything: null, work: {}, agents: {}, ...choice })) },
  }, { ...REVIEWER, ...workload });
  const only = (...backends: unknown[]) => ({ everything: { only: true, backends } });

  it("runs a model at the level chosen for it, a target at its own, and the parent at the session's", () => {
    expect(launch(only({ model: "github-copilot/gpt", thinkingLevel: "xhigh" }))).toEqual({ ok: true, value: { provider: "github-copilot", model: "gpt", thinking: "xhigh" } });
    expect(launch(only("gemini"))).toEqual({ ok: true, value: { provider: "google", model: "helium", thinking: "low" } });
    expect(launch(only("parent"))).toEqual({ ok: true, value: { ...codexRef, thinking: declared.thinking } });
  });

  it("applies where no rule matches, and where a rule keeps the declared model", () => {
    for (const agent of ["code-reviewer", "comment-analyzer"]) expect(launch(only("gemini"), { agent })).toMatchObject({ ok: true, value: { provider: "google" } });
  });

  it("switching a backend off leaves a child alone that has no list to take it from", () => {
    for (const agent of ["code-reviewer", "comment-analyzer"]) expect(launch({ off: ["gemini"] }, { agent })).toMatchObject({ ok: true, value: { model: declared.model } });
  });

  it("switching off a name the config does not know takes no chosen model with it", () => {
    const chosen = only({ model: "github-copilot/gpt", thinkingLevel: "high" });
    expect(launch({ off: ["missing"], ...chosen })).toMatchObject({ ok: true, value: { provider: "github-copilot", model: "gpt" } });
  });

  it("needs a parent to route from", () => {
    expect(launch(only("gemini"), {}, null)).toMatchObject({ ok: true, value: { model: declared.model } });
  });

  it("says that /backends decided, what was tried and why each could not be used", () => {
    expect(launch({ off: ["parent"], ...only("missing", "parent", { model: "xai/grok", thinkingLevel: "high" }) })).toEqual({ ok: false, error: {
      kind: "no-backend-available", ruleId: "none", target: "/backends",
      skipped: [
        { entry: "missing", reason: "the routing config names no such backend" },
        { entry: "parent", reason: "switched off for this session" },
        { entry: "xai/grok", reason: "Pi has no saved login for provider 'xai'" },
      ],
      message: "/backends decides what agent code-reviewer may use, and none of its backends is available: missing: the routing config names no such backend; " +
        "parent: switched off for this session; xai/grok: Pi has no saved login for provider 'xai'",
    } });
    expect(launch(only("missing"), { agent: "comment-analyzer" })).toMatchObject({ ok: false, error: { ruleId: "cloud-reviews" } });
  });
});

describe("resolveAgentLaunchBinding routes on the child's own workload", () => {
  const scopedConfig = (when: Readonly<{ workload?: string; profile?: string; agent?: string }>): ModelRoutingConfig => parse({
    ...localConfigRaw,
    rules: [
      { id: "scoped", when: { parentClass: "local", ...when }, use: { kind: "named", target: "glm" } },
      { id: "local-parent", when: { parentClass: "local" }, use: { kind: "parent" } },
    ],
  });
  const launchModel = (agent: string, config: ModelRoutingConfig): string => {
    const launch = resolveAgentLaunchBinding(agent, { config, parentRef: qwenRef, served: {} });
    if (!launch.ok) throw new Error(launch.error.message);
    return launch.value.effective.model;
  };
  const GLM = "glm-5.3-flash-exl3-k4-vision-mtp";

  it.each([
    ["agent", { agent: "review-verifier-agent" }],
    ["profile", { profile: "refutation" }],
    ["workload and agent", { workload: "subagent", agent: "review-verifier-agent" }],
    ["workload, profile and agent", { workload: "subagent", profile: "refutation", agent: "review-verifier-agent" }],
  ])("applies a rule scoped by %s to the Agent it names, not to another", (_label, when) => {
    const config = scopedConfig(when);
    expect(launchModel("review-verifier-agent", config)).toBe(GLM);
    expect(launchModel("code-reviewer", config)).toBe(qwenRef.model);
  });

  it("applies a rule for the subagent workload, and not one for another workload", () => {
    expect(launchModel("code-reviewer", scopedConfig({ workload: "subagent" }))).toBe(GLM);
    expect(launchModel("code-reviewer", scopedConfig({ workload: "interactive" }))).toBe(qwenRef.model);
  });

  it("refuses an Agent it has no policy for, whatever the rules say", () => {
    expect(resolveAgentLaunchBinding("no-such-agent", { config: scopedConfig({ workload: "subagent" }), parentRef: qwenRef, served: {} }))
      .toMatchObject({ ok: false, error: { kind: "unknown-agent", message: "no Loom model policy for agent 'no-such-agent'" } });
  });

  it("matches a plugin-prefixed Agent name against the rule's bare one", () => {
    expect(launchModel("loom:review-verifier-agent", scopedConfig({ agent: "review-verifier-agent" }))).toBe(GLM);
  });

  it("applies a scoped rule to a catalog Agent exactly when every named field is that Agent's (property)", () => {
    const children = AGENT_POLICIES.map(({ agent, profile }) => ({ agent, profile }));
    const optional = (values: readonly string[]) => fc.option(fc.constantFrom(...values), { nil: undefined });
    fc.assert(fc.property(
      fc.constantFrom(...children),
      optional(["subagent", "other"]),
      optional(children.map(({ profile }) => profile)),
      optional(children.map(({ agent }) => agent)),
      (child, workload, profile, agent) => {
        fc.pre(workload !== undefined || profile !== undefined || agent !== undefined);
        const applies = (workload ?? "subagent") === "subagent" &&
          (profile ?? child.profile) === child.profile && (agent ?? child.agent) === child.agent;
        const config = scopedConfig({
          ...(workload === undefined ? {} : { workload }),
          ...(profile === undefined ? {} : { profile }),
          ...(agent === undefined ? {} : { agent }),
        });
        expect(launchModel(child.agent, config)).toBe(applies ? GLM : qwenRef.model);
      },
    ));
  });
});
