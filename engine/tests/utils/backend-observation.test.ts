import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SESSION_BACKENDS_VARIABLE } from "../../src/core/backend-availability";
import { resolveAgentLaunchBinding } from "../../src/core/model-routing";
import { backendOutagePath, hasSavedLogin, observeBackends } from "../../src/utils/backend-observation";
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

  it("proves no login from files it cannot parse", () => {
    write("auth.json", "{");
    expect(hasSavedLogin(dir, "openai-codex", {})).toBe(false);
    write("auth.json", {});
    write("models.json", "{");
    expect(hasSavedLogin(dir, "openai-codex", {})).toBe(false);
  });

  it("reads the outages and the session's choice", () => {
    expect(backendOutagePath(dir)).toBe(join(dir, "cache", "backend-outages.json"));
    recordOutage("openai-codex", 2_000);
    const env = { [SESSION_BACKENDS_VARIABLE]: JSON.stringify({ first: "parent", off: [] }) };
    expect(observeBackends(["openai-codex"], dir, env, 1_000)).toEqual({
      logins: { "openai-codex": false },
      outages: { "openai-codex": { reason: "usage limit reached", until: 2_000 } },
      session: { first: "parent", off: [] },
    });
    expect(observeBackends([], dir, {}, 2_000)).toEqual({ logins: {}, outages: {}, session: { first: null, off: [] } });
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
    const launch = (): ReturnType<typeof resolveAgentLaunchBinding> => {
      const built = buildPiRoutingContext({}, dir, { provider: "openai-codex", model: "gpt" }, down);
      expect(built.configError).toBeNull();
      return resolveAgentLaunchBinding("code-reviewer", built.context);
    };
    expect(launch()).toMatchObject({ ok: true, value: { effective: { provider: "openai-codex", model: "gpt" } } });
    recordOutage("openai-codex", Date.now() + 60_000);
    const refused = launch();
    expect(refused).toMatchObject({ ok: false, error: { kind: "no-backend-available", skipped: [{ entry: "local" }, { entry: "parent" }] } });
    if (!refused.ok) expect(refused.error.message).toMatch(/local: .*down.*; parent: usage limit reached \(tried again after /);
  });
});
