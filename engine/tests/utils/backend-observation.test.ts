import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NO_SESSION_BACKENDS, SESSION_BACKENDS_VARIABLE, type SessionBackends } from "../../src/core/session-backends";
import { resolveAgentLaunchBinding } from "../../src/core/model-routing";
import { backendOutagePath, hasSavedLogin, observeBackends, recordBackendOutage } from "../../src/utils/backend-observation";
import { buildPiRoutingContext } from "../../src/utils/model-routing-context";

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

  it("records an outage beside the ones known, in a folder that need not be there yet, and leaves no draft", () => {
    const outages = () => observeBackends([], dir, {}, NO_SESSION_BACKENDS, 0).outages;
    recordBackendOutage(dir, "claude", { reason: "rate limited", until: 10 }, 0);
    recordBackendOutage(dir, "agy", { reason: "not answering", until: 20 }, 0);
    expect(outages()).toEqual({ claude: { reason: "rate limited", until: 10 }, agy: { reason: "not answering", until: 20 } });
    expect(readdirSync(dirname(backendOutagePath(dir)))).toEqual(["backend-outages.json"]);
  });

  it("proves no login from files it cannot parse", () => {
    write("auth.json", "{");
    expect(hasSavedLogin(dir, "openai-codex", {})).toBe(false);
    write("auth.json", {});
    write("models.json", "{");
    expect(hasSavedLogin(dir, "openai-codex", {})).toBe(false);
  });

  it("reads the outages, and holds the session's choice beside them", () => {
    expect(backendOutagePath(dir)).toBe(join(dir, "cache", "backend-outages.json"));
    recordOutage("openai-codex", 2_000);
    const session: SessionBackends = { ...NO_SESSION_BACKENDS, off: ["local"] };
    expect(observeBackends(["openai-codex"], dir, {}, session, 1_000)).toEqual({
      logins: { "openai-codex": false },
      outages: { "openai-codex": { reason: "usage limit reached", until: 2_000 } },
      session,
    });
    expect(observeBackends([], dir, {}, NO_SESSION_BACKENDS, 2_000)).toEqual({ logins: {}, outages: {}, session: NO_SESSION_BACKENDS });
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
});
