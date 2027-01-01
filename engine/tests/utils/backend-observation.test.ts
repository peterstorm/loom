import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NO_SESSION_BACKENDS, SESSION_BACKENDS_VARIABLE, type SessionBackends } from "../../src/core/session-backends";
import { resolveAgentLaunchBinding } from "../../src/core/model-routing";
import { backendOutagePath, hasSavedLogin, observeBackends } from "../../src/utils/backend-observation";
import { programPath } from "../../src/utils/cli-login";
import { buildPiRoutingContext, loadModelRoutingConfig, observeRoutingContext } from "../../src/utils/model-routing-context";
import { LIVE_SERVED_PROBE_PORTS } from "../../src/utils/served-model-probe";
import { value } from "../fixtures/parse-result";

const OAUTH = { type: "oauth", access: "a", refresh: "r", expires: 1 };

describe("the backend observation shell", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "loom-backends-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const write = (name: string, value: unknown): void => {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
  };
  const recordOutage = (provider: string, until: number): void =>
    write("cache/backend-outages.json", { schemaVersion: 1, outages: { [provider]: { reason: "usage limit reached", until } } });

  it("proves a login by a stored credential or a declared key, and by nothing else", () => {
    expect(hasSavedLogin(dir, "openai-codex", {})).toBe(false);
    write("auth.json", { "openai-codex": OAUTH, broken: { type: "other" } });
    const baseUrl = "http://h/v1";
    write("models.json", { providers: {
      keyed: { baseUrl, apiKey: "k" },
      command: { baseUrl, apiKey: "!pass show key" },
      environment: { baseUrl, apiKey: "$SOME_KEY" },
      keyless: { baseUrl },
    } });
    const providers = ["openai-codex", "keyed", "command", "environment", "keyless", "broken", "absent"];
    expect(providers.filter((provider) => hasSavedLogin(dir, provider, {}))).toEqual(["openai-codex", "keyed", "command"]);
  });

  it("proves no login from files it cannot parse", () => {
    write("auth.json", "{");
    expect(hasSavedLogin(dir, "openai-codex", {})).toBe(false);
    write("auth.json", {});
    write("models.json", "{");
    expect(hasSavedLogin(dir, "openai-codex", {})).toBe(false);
  });

  it("reads the outages and the machine, and holds the session's choice beside them", () => {
    expect(backendOutagePath(dir)).toBe(join(dir, "cache", "backend-outages.json"));
    recordOutage("openai-codex", 2_000);
    const session: SessionBackends = { ...NO_SESSION_BACKENDS, off: ["local"] };
    const env = { HOME: dir, PATH: "" };
    const machine = { node: false, bun: false, agyCustomizations: { ok: true, value: [] } };
    expect(observeBackends(["openai-codex"], dir, env, session, 1_000)).toEqual({
      logins: { "openai-codex": false },
      outages: { "openai-codex": { reason: "usage limit reached", until: 2_000 } },
      session,
      machine,
    });
    expect(observeBackends([], dir, env, NO_SESSION_BACKENDS, 2_000)).toEqual({ logins: {}, outages: {}, session: NO_SESSION_BACKENDS, machine });
  });

  it("routes an Agent to the parent's model through the files Pi and the launcher write, and refuses with every reason", () => {
    write("model-routing.json", {
      schemaVersion: 1, defaultClass: "cloud", modelClasses: { local: ["desktop-vllm/*"] },
      targets: { local: { served: "desktop-vllm" }, default: { firstAvailable: ["local", "parent"] } },
      rules: [{ id: "cloud", when: { parentClass: "cloud" }, use: { kind: "named", target: "default" } }],
    });
    write("models.json", { providers: { "desktop-vllm": { baseUrl: "http://h/v1", apiKey: "k", models: [{ id: "glm" }] } } });
    write("auth.json", { "openai-codex": OAUTH });
    const down = { runKeyCommand: () => null, listModels: () => ({ kind: "refused" as const, reason: "down" }) };
    const launch = (env: NodeJS.ProcessEnv = {}): ReturnType<typeof resolveAgentLaunchBinding> => {
      const built = buildPiRoutingContext(env, dir, { provider: "openai-codex", model: "gpt" }, down);
      expect(built.configError).toBeNull();
      return resolveAgentLaunchBinding("code-reviewer", built.context);
    };
    expect(launch()).toMatchObject({ ok: true, value: { effective: { provider: "openai-codex", model: "gpt" } } });
    recordOutage("openai-codex", Date.now() + 60_000);
    const refused = launch();
    expect(refused).toMatchObject({ ok: false, error: { kind: "no-backend-available", skipped: [{ entry: "local" }, { entry: "parent" }] } });
    if (!refused.ok) expect(refused.error.message).toMatch(/local: .*down.*; parent: usage limit reached \(tried again after /);

    // A chosen model no rule names: its login is looked up because it was chosen.
    write("auth.json", { "openai-codex": OAUTH, "github-copilot": OAUTH });
    const choice = { off: [], everything: null, agents: {}, work: { review: { only: true, backends: [{ model: "github-copilot/gpt-6", thinkingLevel: "high" }] } } };
    expect(launch({ [SESSION_BACKENDS_VARIABLE]: JSON.stringify(choice) })).toMatchObject({ ok: true, value: { effective: { provider: "github-copilot", model: "gpt-6" } } });
  });

  it("keeps the declared route where nobody wrote a config, and lets the operator choose another with /backends, as the launcher does", () => {
    write("auth.json", { "openai-codex": OAUTH });
    const parent = { provider: "openai-codex", model: "gpt" };
    const launch = (choice?: object) => {
      const loaded = loadModelRoutingConfig(dir, dir);
      if (!loaded.ok) throw new Error(loaded.error);
      const env = choice === undefined ? {} : { [SESSION_BACKENDS_VARIABLE]: JSON.stringify(choice) };
      return resolveAgentLaunchBinding("code-reviewer", observeRoutingContext(loaded.config, parent, dir, env, LIVE_SERVED_PROBE_PORTS));
    };
    const declared = value(launch());
    expect(declared.effective).toMatchObject({ provider: declared.declared.provider, model: declared.declared.model });
    const onlyParent = { off: [], everything: { only: true, backends: ["parent"] }, agents: {}, work: {} };
    expect(launch(onlyParent)).toMatchObject({ ok: true, value: { effective: parent } });
  });

  it("gives a verifier no program that this machine cannot run it on, in a list or alone, and names the reason", () => {
    const programs = join(dir, "bin");
    mkdirSync(programs);
    for (const name of ["agy", "node"]) symlinkSync(programPath("bun", process.env)!, join(programs, name));
    write(".gemini/antigravity-cli/antigravity-oauth-token-unified", "token");
    write("auth.json", { "openai-codex": OAUTH });
    const env = { HOME: dir, PATH: programs };
    const route = (target: object) => {
      write("model-routing.json", {
        schemaVersion: 1, defaultClass: "cloud", modelClasses: {},
        targets: { gemini: { model: "agy/gemini-helium", thinkingLevel: "high" }, chosen: target },
        rules: [{ id: "cloud", when: { parentClass: "cloud" }, use: { kind: "named", target: "chosen" } }],
      });
      const { context, configError } = buildPiRoutingContext(env, dir, { provider: "openai-codex", model: "gpt" });
      expect(configError).toBeNull();
      return resolveAgentLaunchBinding("review-verifier-agent", context);
    };
    const list = { firstAvailable: ["gemini", "parent"] };
    const alone = { model: "agy/gemini-helium", thinkingLevel: "high" };
    write(".gemini/config/plugins/cortex/hooks.json", "{}");
    for (const target of [list, alone]) expect(route(target)).toMatchObject({ ok: true, value: { effective: { provider: "agy" } } });
    write(".gemini/config/mcp_config.json", { mcpServers: { sentinel: { command: "true" } } });
    expect(route(list)).toMatchObject({ ok: true, value: { effective: { provider: "openai-codex" } } });
    expect(route(alone)).toMatchObject({ ok: false, error: { kind: "backend-unfit", message: expect.stringContaining("your own global customizations") } });
    rmSync(join(dir, ".gemini/config/mcp_config.json"));
    rmSync(join(programs, "node"));
    expect(route(list)).toMatchObject({ ok: true, value: { effective: { provider: "openai-codex" } } });
    expect(route(alone)).toMatchObject({ ok: false, error: { kind: "backend-unfit", message: expect.stringContaining("node") } });
  });
});
