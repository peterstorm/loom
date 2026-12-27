import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PiBinding } from "../../src/core/model-profiles";
import {
  httpRouteProbe,
  observeRouteReachability,
  readModelsProvider,
  readRouteEndpoint,
  readSavedLogin,
  type RouteProbePort,
} from "../../src/utils/route-endpoint";
import { LOCAL_PI_BINDING } from "../fixtures/local-pi-binding";
import { deadLoopbackPort } from "../fixtures/dead-loopback-port";

const LOCAL: PiBinding = LOCAL_PI_BINDING;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function agentDir(models: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "loom-route-endpoint-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  if (models !== undefined) writeFileSync(join(dir, "models.json"), typeof models === "string" ? models : JSON.stringify(models));
  return dir;
}

/** A real HTTP server on loopback; `handle` decides how (and whether) it answers. */
async function rawServer(handle: (request: IncomingMessage, response: ServerResponse) => void): Promise<string> {
  const instance: Server = createServer(handle);
  await new Promise<void>((resolve) => instance.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => {
    instance.closeAllConnections();
    instance.close(() => resolve());
  }));
  const address = instance.address();
  if (address === null || typeof address === "string") throw new Error("no TCP address");
  return `http://127.0.0.1:${address.port}/v1`;
}

/** A loopback server answering `/v1/models` with `status` and the raw `body`. */
const server = (status: number, body: string, contentType = "application/json"): Promise<string> =>
  rawServer((request, response) => {
    response.writeHead(request.url === "/v1/models" ? status : 404, { "content-type": contentType });
    response.end(body);
  });

const json = (body: unknown): string => JSON.stringify(body);

describe("readRouteEndpoint", () => {
  it("reads only the provider's baseUrl", () => {
    const dir = agentDir({ providers: { [LOCAL.provider]: { baseUrl: "http://h:8000/v1", apiKey: "never-read", models: [] } } });
    expect(readRouteEndpoint(dir, LOCAL.provider)).toEqual({ ok: true, endpoint: { provider: LOCAL.provider, baseUrl: "http://h:8000/v1" } });
  });

  it("has no endpoint for an absent file, provider or baseUrl", () => {
    expect(readRouteEndpoint(agentDir(undefined), LOCAL.provider)).toEqual({ ok: true, endpoint: null });
    expect(readRouteEndpoint(agentDir({ providers: {} }), LOCAL.provider)).toEqual({ ok: true, endpoint: null });
    expect(readRouteEndpoint(agentDir({ providers: { [LOCAL.provider]: {} } }), LOCAL.provider)).toEqual({ ok: true, endpoint: null });
  });

  it("reports a malformed models.json instead of reading it as no endpoint", () => {
    expect(readRouteEndpoint(agentDir("{not json"), LOCAL.provider)).toMatchObject({ ok: false, error: expect.stringContaining("cannot parse") });
    expect(readRouteEndpoint(agentDir({ providers: { [LOCAL.provider]: { baseUrl: 7 } } }), LOCAL.provider))
      .toMatchObject({ ok: false, error: expect.stringContaining("invalid") });
  });

  it("reports a models.json it cannot read instead of reading it as no endpoint", () => {
    // Only ENOENT proves the file is absent. A symlink loop (ELOOP) is a
    // present-but-unreadable config, the same broken-config class as bad JSON.
    const dir = agentDir(undefined);
    symlinkSync("models.json", join(dir, "models.json"));
    expect(readRouteEndpoint(dir, LOCAL.provider)).toMatchObject({ ok: false, error: expect.stringContaining("models.json") });
  });
});

describe("readModelsProvider", () => {
  it("reads a provider's endpoint, raw apiKey and declared model ids", () => {
    const dir = agentDir({ providers: { [LOCAL.provider]: { baseUrl: "http://h:8000/v1", apiKey: "!pass show k", models: [{ id: "a" }, { id: "b", name: "B" }] } } });
    expect(readModelsProvider(dir, LOCAL.provider)).toEqual({
      ok: true,
      provider: { baseUrl: "http://h:8000/v1", apiKey: "!pass show k", catalog: ["a", "b"] },
    });
  });

  it("is null for an absent file or provider, and empty fields for a bare provider", () => {
    expect(readModelsProvider(agentDir(undefined), LOCAL.provider)).toEqual({ ok: true, provider: null });
    expect(readModelsProvider(agentDir({ providers: {} }), LOCAL.provider)).toEqual({ ok: true, provider: null });
    expect(readModelsProvider(agentDir({ providers: { [LOCAL.provider]: {} } }), LOCAL.provider))
      .toEqual({ ok: true, provider: { baseUrl: null, apiKey: null, catalog: [] } });
  });

  it("reads models.json with the comments and trailing commas Pi allows, and auth.json without", async () => {
    const dir = agentDir('{ "providers": { // mine\n "p": { "baseUrl": "http://h//v1", "apiKey": "a,]b", }, } }');
    expect(readModelsProvider(dir, "p")).toMatchObject({ ok: true, provider: { baseUrl: "http://h//v1", apiKey: "a,]b" } });
    writeFileSync(join(dir, "auth.json"), "{} // mine");
    expect(readSavedLogin(dir, "p")).toMatchObject({ ok: false });
  });

  it("reports a mistyped field without echoing its value", () => {
    const lookup = readModelsProvider(agentDir({ providers: { [LOCAL.provider]: { apiKey: { secret: "sk-should-not-echo" } } } }), LOCAL.provider);
    expect(lookup).toMatchObject({ ok: false, error: expect.stringContaining("invalid") });
    expect(JSON.stringify(lookup)).not.toContain("sk-should-not-echo");
  });
});

describe("httpRouteProbe against a real loopback server", () => {
  it("returns the served model ids from a 2xx list", async () => {
    const baseUrl = await server(200, json({ object: "list", data: [{ id: LOCAL.model, object: "model" }] }));
    expect(await httpRouteProbe()({ provider: LOCAL.provider, baseUrl }))
      .toEqual({ kind: "answered", status: 200, servedModels: [LOCAL.model] });
  });

  it("returns the status, without a list, when the server refuses authentication", async () => {
    const baseUrl = await server(401, json({ error: "Unauthorized" }));
    expect(await httpRouteProbe()({ provider: LOCAL.provider, baseUrl })).toEqual({ kind: "answered", status: 401, servedModels: null });
  });

  it("answers without a list when a 2xx body is not JSON (a proxy or captive page)", async () => {
    const baseUrl = await server(200, "<html><body>Sign in to the network</body></html>", "text/html");
    expect(await httpRouteProbe()({ provider: LOCAL.provider, baseUrl })).toEqual({ kind: "answered", status: 200, servedModels: null });
  });

  it("answers without a list when a 2xx JSON body is not an OpenAI-style model list", async () => {
    for (const body of [json({ models: [LOCAL.model] }), json([{ id: LOCAL.model }]), json({ data: [{ name: LOCAL.model }] }), "null"]) {
      const baseUrl = await server(200, body);
      expect(await httpRouteProbe()({ provider: LOCAL.provider, baseUrl }), body)
        .toEqual({ kind: "answered", status: 200, servedModels: null });
    }
  });

  it("is refused when the server accepts the connection but never answers", async () => {
    const baseUrl = await rawServer(() => undefined);
    const started = Date.now();
    expect(await httpRouteProbe(150)({ provider: LOCAL.provider, baseUrl })).toMatchObject({ kind: "refused" });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("is refused when a 2xx starts its body and then stalls past the timeout", async () => {
    const baseUrl = await rawServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write("{\"data\": [");
    });
    expect(await httpRouteProbe(150)({ provider: LOCAL.provider, baseUrl }))
      .toMatchObject({ kind: "refused", reason: expect.stringContaining("HTTP 200 body did not arrive") });
  });

  it("is refused when nothing listens", async () => {
    const baseUrl = `http://127.0.0.1:${await deadLoopbackPort()}/v1`;
    expect(await httpRouteProbe()({ provider: LOCAL.provider, baseUrl })).toMatchObject({ kind: "refused" });
  });
});

describe("observeRouteReachability", () => {
  it("probes each distinct route once and decides it", async () => {
    const baseUrl = await server(200, json({ data: [{ id: LOCAL.model }] }));
    const probed: string[] = [];
    const probe: RouteProbePort = async (endpoint) => {
      probed.push(endpoint.baseUrl);
      return httpRouteProbe()(endpoint);
    };
    const observed = await observeRouteReachability([LOCAL, LOCAL], agentDir({ providers: { [LOCAL.provider]: { baseUrl } } }), probe);
    expect(probed).toEqual([baseUrl]);
    expect(observed).toMatchObject({ ok: true, decisions: [{ kind: "reachable", served: { kind: "listed" } }] });
  });

  it("decides an unconfigured provider without probing", async () => {
    const probe: RouteProbePort = async () => { throw new Error("must not probe"); };
    expect(await observeRouteReachability([LOCAL], agentDir({ providers: {} }), probe))
      .toMatchObject({ ok: true, decisions: [{ kind: "unconfigured" }] });
  });

  it("admits a provider Pi is signed in to without probing, and reports an auth.json it cannot parse", async () => {
    const probe: RouteProbePort = async () => { throw new Error("must not probe"); };
    const dir = agentDir({ providers: {} });
    const codex = { provider: "openai-codex", model: "gpt" };
    writeFileSync(join(dir, "auth.json"), json({ "openai-codex": { type: "oauth", access: "a", refresh: "r", expires: 1 } }));
    expect(await observeRouteReachability([codex, LOCAL], dir, probe)).toEqual({
      ok: true,
      decisions: [
        { kind: "signed-in", route: "openai-codex/gpt", provider: "openai-codex" },
        { kind: "unconfigured", route: `${LOCAL.provider}/${LOCAL.model}`, provider: LOCAL.provider },
      ],
    });
    writeFileSync(join(dir, "auth.json"), "{");
    expect(await observeRouteReachability([codex], dir, probe)).toMatchObject({ ok: false });
  });

  it("counts a key models.json saves as signed in, and an environment variable's value not", async () => {
    const probe: RouteProbePort = async () => { throw new Error("must not probe"); };
    const dir = agentDir({ providers: { saved: { apiKey: "k" }, environment: { apiKey: "$SOME_KEY" } } });
    const result = await observeRouteReachability(["saved", "environment"].map((provider) => ({ provider, model: "m" })), dir, probe);
    expect(result).toMatchObject({ ok: true, decisions: [{ kind: "signed-in" }, { kind: "unconfigured" }] });
  });

  it("reports a malformed models.json", async () => {
    const probe: RouteProbePort = async () => { throw new Error("must not probe"); };
    expect(await observeRouteReachability([LOCAL], agentDir("[]"), probe)).toMatchObject({ ok: false });
  });
});
