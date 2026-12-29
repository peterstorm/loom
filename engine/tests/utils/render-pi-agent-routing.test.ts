import { afterAll, describe, expect, it } from "vitest";
import { NO_SESSION_BACKENDS } from "../../src/core/session-backends";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import {
  expectedPiAgentDefinition,
  renderPiAgentDefinition,
  renderPiAgentDefinitionWithBinding,
  validatePiAgentDefinitionFile,
} from "../../src/utils/render-pi-agent";
import { NO_BACKEND_OBSERVATION } from "../../src/core/backend-availability";
import {
  classifyModelRef,
  parseModelRef,
  parseModelRoutingConfig,
  resolveAgentDefinitionBinding,
  resolveAgentLaunchBinding,
  resolveEffectivePiBinding,
  type ModelRoutingConfig,
  type PiRoutingContext,
} from "../../src/core/model-routing";
import type { ModelRef } from "../../src/core/model-reference";
import { AGENT_CATALOG, lowerModelProfile, resolveAgentProfile, type PiBinding } from "../../src/core/model-profiles";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const AGENTS = ["code-reviewer", "code-implementer-agent", "silent-failure-hunter"];

const declaredBinding = (agent: string): PiBinding => {
  const profile = resolveAgentProfile(agent);
  if (!profile.ok) throw new Error(profile.error.message);
  return lowerModelProfile(profile.value, "pi");
};

const LOCAL_PARENT: ModelRef = Object.freeze({ provider: "desktop-vllm", model: "qwen3.8-27b" });
const CLOUD_PARENT: ModelRef = Object.freeze({ provider: "openai-codex", model: "gpt-5.6-sol" });

/** The policy `~/.pi/agent/model-routing.json` encodes: local parents inherit. */
const routingConfig = (rules: readonly unknown[] = [
  { id: "local-workloads-use-parent", when: { parentClass: "local" }, use: { kind: "parent" } },
]): ModelRoutingConfig => {
  const parsed = parseModelRoutingConfig({
    schemaVersion: 1,
    defaultClass: "cloud",
    modelClasses: { local: ["desktop-vllm/*", "desktop-muse/*"] },
    rules,
  });
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.value;
};

const routing = (parentRef: ModelRef | null, config: ModelRoutingConfig | null): PiRoutingContext =>
  Object.freeze({ config, parentRef, served: {} });

const source = (agent: string): string => readFileSync(join(ROOT, "agents", `${agent}.md`), "utf-8");

const modelLine = (rendered: string): string => {
  const match = /^model:\s*(.*)$/m.exec(rendered);
  if (match === null) throw new Error("rendered agent has no model line");
  return match[1]!;
};

// One scratch dir for every temp agent file this suite writes; cleaned once.
const scratch = mkdtempSync(join(tmpdir(), "loom-routing-agent-"));
let scratchCounter = 0;
const tempAgentFile = (contents: string): string => {
  const path = join(scratch, `agent-${scratchCounter += 1}.md`);
  writeFileSync(path, contents);
  return path;
};
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("routing-aware Pi agent rendering", () => {
  it("renders byte-identically when the effective binding equals the declared one", () => {
    for (const agent of AGENTS) {
      const declared = declaredBinding(agent);
      expect(renderPiAgentDefinitionWithBinding(source(agent), agent, ROOT, declared))
        .toBe(renderPiAgentDefinition(source(agent), agent, ROOT));
    }
  });

  it("renders the parent model for a routed binding, keeping the declared thinking level", () => {
    const agent = "code-reviewer";
    const declared = declaredBinding(agent);
    const rendered = renderPiAgentDefinitionWithBinding(source(agent), agent, ROOT, {
      provider: LOCAL_PARENT.provider,
      model: LOCAL_PARENT.model,
      thinking: declared.thinking,
    });
    expect(modelLine(rendered)).toBe(`desktop-vllm/qwen3.8-27b:${declared.thinking}`);
    expect(rendered).toContain("<!-- LOOM_PI_AGENT_ID:code-reviewer -->");
    expect(rendered).not.toBe(renderPiAgentDefinition(source(agent), agent, ROOT));
  });

  it("accepts the declared render for any routing context", () => {
    const path = tempAgentFile(expectedPiAgentDefinition("code-reviewer", ROOT));
    expect(validatePiAgentDefinitionFile(path, "code-reviewer", ROOT, null)).toEqual({ ok: true });
    expect(validatePiAgentDefinitionFile(path, "code-reviewer", ROOT, routing(LOCAL_PARENT, routingConfig())))
      .toEqual({ ok: true });
    expect(validatePiAgentDefinitionFile(path, "code-reviewer", ROOT, routing(CLOUD_PARENT, routingConfig())))
      .toEqual({ ok: true });
  });

  it("accepts the routed render only when the policy authorizes inheriting the parent", () => {
    const agent = "code-reviewer";
    const declared = declaredBinding(agent);
    const path = tempAgentFile(
      renderPiAgentDefinitionWithBinding(source(agent), agent, ROOT, {
        provider: LOCAL_PARENT.provider,
        model: LOCAL_PARENT.model,
        thinking: declared.thinking,
      }),
    );

    // Local parent + inherit rule → authorized.
    expect(validatePiAgentDefinitionFile(path, agent, ROOT, routing(LOCAL_PARENT, routingConfig())))
      .toEqual({ ok: true });

    // Cloud parent → not authorized, so the routed bytes are a mismatch.
    expect(validatePiAgentDefinitionFile(path, agent, ROOT, routing(CLOUD_PARENT, routingConfig()))).toMatchObject({
      ok: false,
      error: expect.stringContaining("differs from active package"),
    });

    // No context at all (legacy callers) → not authorized.
    expect(validatePiAgentDefinitionFile(path, agent, ROOT, null)).toMatchObject({
      ok: false,
      error: expect.stringContaining("differs from active package"),
    });

    // Local parent but an explicit `declared` rule → not authorized.
    const declaredRule = routingConfig([
      { id: "keep-declared", when: { parentClass: "local" }, use: { kind: "declared" } },
    ]);
    expect(validatePiAgentDefinitionFile(path, agent, ROOT, routing(LOCAL_PARENT, declaredRule))).toMatchObject({
      ok: false,
      error: expect.stringContaining("differs from active package"),
    });
  });

  it("accepts the routed render of the declared model at another thinking level, and no level the policy did not name", () => {
    // The catalog's model may be the very one the operator's rule names, at a level of its own.
    const agent = "code-reviewer";
    const declared = declaredBinding(agent);
    const parsed = parseModelRoutingConfig({
      schemaVersion: 1,
      defaultClass: "cloud",
      modelClasses: { local: ["desktop-vllm/*"] },
      targets: { local: { model: `${declared.provider}/${declared.model}`, thinkingLevel: "max" } },
      rules: [{ id: "local", when: { parentClass: "local" }, use: { kind: "named", target: "local" } }],
    });
    if (!parsed.ok) throw new Error(parsed.error.message);
    const rendered = (thinking: "max" | "low") => tempAgentFile(
      renderPiAgentDefinitionWithBinding(source(agent), agent, ROOT, { provider: declared.provider, model: declared.model, thinking }));
    expect(declared.thinking).toBe("high");
    expect(validatePiAgentDefinitionFile(rendered("max"), agent, ROOT, routing(LOCAL_PARENT, parsed.value))).toEqual({ ok: true });
    for (const [path, context] of [
      [rendered("low"), routing(LOCAL_PARENT, parsed.value)],
      [rendered("max"), routing(CLOUD_PARENT, parsed.value)],
      [rendered("max"), null],
    ] as const) {
      expect(validatePiAgentDefinitionFile(path, agent, ROOT, context))
        .toMatchObject({ ok: false, error: expect.stringContaining("differs from active package") });
    }
  });

  it("keeps the declared model in a definition a firstAvailable list routes, whichever backend is up", () => {
    const agent = "code-reviewer";
    const parsed = parseModelRoutingConfig({
      schemaVersion: 1,
      defaultClass: "cloud",
      modelClasses: { local: ["desktop-vllm/*"] },
      targets: { local: { served: "desktop-vllm" }, list: { firstAvailable: ["local", "parent"] } },
      rules: [{ id: "cloud", when: { parentClass: "cloud" }, use: { kind: "named", target: "list" } }],
    });
    if (!parsed.ok) throw new Error(parsed.error.message);
    const parentRef: ModelRef = { provider: "anthropic", model: "claude" };
    const none = { config: parsed.value, parentRef, served: {} };
    const parentUp = { ...none, backends: { ...NO_BACKEND_OBSERVATION, logins: { anthropic: true } } };
    const declared = declaredBinding(agent);
    const declaredFile = tempAgentFile(expectedPiAgentDefinition(agent, ROOT));
    const routedFile = tempAgentFile(renderPiAgentDefinitionWithBinding(source(agent), agent, ROOT, { ...parentRef, thinking: declared.thinking }));
    for (const context of [none, parentUp]) {
      expect(resolveAgentDefinitionBinding(agent, context)).toMatchObject({ ok: true, value: { effective: { provider: declared.provider, model: declared.model } } });
      expect(validatePiAgentDefinitionFile(declaredFile, agent, ROOT, context)).toEqual({ ok: true });
      expect(validatePiAgentDefinitionFile(routedFile, agent, ROOT, context)).toMatchObject({ ok: false });
    }
    expect(resolveAgentLaunchBinding(agent, parentUp)).toMatchObject({ ok: true, value: { effective: parentRef } });

    // A served target alone has one answer, so the definition holds it.
    const [rule] = parsed.value.rules;
    if (rule === undefined) throw new Error("no rule");
    const single = { ...none, config: { ...parsed.value, rules: [{ ...rule, use: { kind: "named" as const, target: "local" } }] },
      served: { "desktop-vllm": { kind: "served" as const, ref: { provider: "desktop-vllm", model: "glm" } } } };
    expect(resolveAgentDefinitionBinding(agent, single)).toMatchObject({ ok: true, value: { effective: { model: "glm" } } });

    // What one session chose is no part of a file every session reads, but it decides that session's launch.
    const chosen = { ...single, backends: { ...parentUp.backends, session: { ...NO_SESSION_BACKENDS, everything: { only: true, backends: [{ kind: "named" as const, name: "parent" }] as const } } } };
    expect(resolveAgentDefinitionBinding(agent, chosen)).toEqual(resolveAgentDefinitionBinding(agent, single));
    expect(resolveAgentLaunchBinding(agent, chosen)).toMatchObject({ ok: true, value: { effective: parentRef } });
  });

  it("tells the launcher the kind of work each Agent does", () => {
    const workOf = (agent: string): string | undefined => /^work: (.*)$/m.exec(expectedPiAgentDefinition(agent, ROOT).split("\n---\n")[0] ?? "")?.[1];
    const agents = Object.keys(AGENT_CATALOG);
    const doing = (work: string): readonly string[] => agents.filter((agent) => workOf(agent) === work);
    expect(doing("plan")).toEqual([
      "arch-designer-agent", "arch-interviewer-agent", "architecture-agent", "arch-judge-agent", "brainstorm-agent", "clarify-agent",
      "decompose-agent", "deepen-agent", "grill-agent", "plan-alignment-agent", "specify-agent",
    ]);
    expect(doing("implement")).toEqual([
      "adr-writer-agent", "code-implementer-agent", "distill-agent", "frontend-agent", "java-test-agent", "security-agent", "ts-test-agent",
    ]);
    expect(doing("review")).toEqual([
      "architecture-tech-lead", "code-reviewer", "code-simplifier", "comment-analyzer", "pr-test-analyzer", "security-hunter-agent",
      "silent-failure-hunter", "skill-content-reviewer", "spec-check-invoker", "type-design-analyzer",
    ]);
    expect(doing("verify")).toEqual(["review-verifier-agent", "security-verifier-agent", "security-critic-agent"]);
  });

  it("renders every Agent under a rule that names a CLI backend, whether or not the backend fits it", () => {
    for (const when of [{ parentClass: "cloud" }, { parentClass: "cloud", agent: "decompose-agent" }]) {
      const parsed = parseModelRoutingConfig({
        schemaVersion: 1, defaultClass: "cloud", modelClasses: { local: ["desktop-vllm/*"] },
        targets: { claude: { model: "claude/claude-opus-5-6", thinkingLevel: "high" } },
        rules: [{ id: "cli", when, use: { kind: "named", target: "claude" } }],
      });
      if (!parsed.ok) throw new Error(parsed.error.message);
      const context = { config: parsed.value, parentRef: { provider: "anthropic", model: "x" }, served: {} };
      for (const agent of Object.keys(AGENT_CATALOG)) {
        const { provider, model } = declaredBinding(agent);
        expect(resolveAgentDefinitionBinding(agent, context)).toMatchObject({ ok: true, value: { effective: { provider, model } } });
      }
      // The launch itself still refuses what the backend cannot do.
      expect(resolveAgentLaunchBinding("decompose-agent", context)).toMatchObject({ ok: false, error: { kind: "backend-unfit" } });
    }
  });

  it("rejects tampered routed bytes even under an authorized context", () => {
    const agent = "code-reviewer";
    const declared = declaredBinding(agent);
    const routed = renderPiAgentDefinitionWithBinding(source(agent), agent, ROOT, {
      provider: LOCAL_PARENT.provider,
      model: LOCAL_PARENT.model,
      thinking: declared.thinking,
    });
    const path = tempAgentFile(routed + "\nstale\n");
    expect(validatePiAgentDefinitionFile(path, agent, ROOT, routing(LOCAL_PARENT, routingConfig()))).toMatchObject({
      ok: false,
      error: expect.stringContaining("differs from active package"),
    });
  });

  it("property: parent-rendered bytes are accepted iff the policy makes the child inherit the parent", () => {
    const agent = "code-reviewer";
    const declared = declaredBinding(agent);
    const config = routingConfig();
    fc.assert(
      fc.property(
        fc.tuple(
          fc.constantFrom("desktop-vllm", "desktop-muse", "openai-codex", "anthropic", "ollama"),
          fc.constantFrom("qwen3.8-27b", "deepseek-v4-flash", "gpt-5.6-sol", "gpt-5.5", "claude-opus-4-8"),
        ),
        ([provider, model]) => {
          const parentRef = parseModelRef(`${provider}/${model}`);
          if (!parentRef.ok) return;
          const ref = parentRef.value;
          const resolved = resolveEffectivePiBinding(declared, routing(ref, config), { workload: "subagent", profile: "general-review", agent, work: "review", cliRefusals: { agy: null, claude: null } });
          if (!resolved.ok) throw new Error(resolved.error.message);
          const effective = resolved.value;
          const inherits = effective.provider !== declared.provider || effective.model !== declared.model;
          const rendered = renderPiAgentDefinitionWithBinding(source(agent), agent, ROOT, {
            provider: ref.provider,
            model: ref.model,
            thinking: declared.thinking,
          });
          const path = tempAgentFile(rendered);
          const validation = validatePiAgentDefinitionFile(path, agent, ROOT, routing(ref, config));
          if (inherits) {
            expect(validation).toEqual({ ok: true });
            expect(classifyModelRef(ref, config)).toBe("local");
          } else {
            // Accepted only in the degenerate case where the parent binding is
            // the declared binding (the bytes ARE the declared render).
            const renderedAsDeclared = rendered === renderPiAgentDefinition(source(agent), agent, ROOT);
            expect(validation.ok).toBe(renderedAsDeclared);
          }
        },
      ),
      { numRuns: 25 },
    );
  });
});
