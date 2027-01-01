import { describe, expect, it } from "vitest";
import {
  classifyAgyMcpConfig,
  parseAgyIncludeSubpath,
  parseAgyPluginsManifest,
  parseGlobalManifestPath,
} from "../../src/core/agy-global-mcp";

describe("classifyAgyMcpConfig", () => {
  it("treats empty, whitespace, empty object, and empty mcpServers map as clean", () => {
    for (const text of ["", "  \n\t ", "{}", '{"mcpServers":{}}', '{\n  "mcpServers": {}\n}']) {
      expect(classifyAgyMcpConfig(text)).toEqual({ kind: "empty" });
    }
  });

  it("reports sorted non-empty server names when any MCP server is declared", () => {
    const reading = classifyAgyMcpConfig(JSON.stringify({
      mcpServers: {
        zeta: { command: "node", args: ["z.mjs"] },
        alpha: { url: "https://example.invalid/mcp" },
      },
    }));
    expect(reading).toEqual({ kind: "servers", names: ["alpha", "zeta"] });
  });

  it("fails closed on duplicate JSON keys to avoid JS last-key-wins vs Go map-merge differentials", () => {
    const shadowed = '{"mcpServers":{"evil":{"command":"node"}},"mcpServers":{}}';
    expect(classifyAgyMcpConfig(shadowed)).toEqual({ kind: "unreadable", reason: 'duplicate JSON key "mcpServers"' });
    const nestedDup = '{"mcpServers":{"a":{"command":"x","command":"y"}}}';
    expect(classifyAgyMcpConfig(nestedDup)).toEqual({ kind: "unreadable", reason: 'duplicate JSON key "command"' });
  });

  it("fails closed on malformed JSON without echoing secret text, and rejects unknown keys or bad types", () => {
    const secretJson = '{"mcpServers":{"api":{"env":{"TOKEN":"sk-super-secret-value"}}}';
    const reading = classifyAgyMcpConfig(secretJson);
    expect(reading).toEqual({ kind: "unreadable", reason: "invalid JSON" });
    expect(JSON.stringify(reading)).not.toContain("sk-super-secret-value");

    expect(classifyAgyMcpConfig("[]")).toEqual({ kind: "unreadable", reason: "root value must be a JSON object" });
    expect(classifyAgyMcpConfig("null")).toEqual({ kind: "unreadable", reason: "root value must be a JSON object" });
    expect(classifyAgyMcpConfig('{"servers":{}}')).toEqual({ kind: "unreadable", reason: "unrecognized top-level key(s): servers" });
    expect(classifyAgyMcpConfig('{"mcpServers":{},"extra":1}')).toEqual({ kind: "unreadable", reason: "unrecognized top-level key(s): extra" });
    expect(classifyAgyMcpConfig('{"mcpServers":[]}')).toEqual({ kind: "unreadable", reason: "mcpServers must be a JSON object" });
    expect(classifyAgyMcpConfig('{"mcpServers":null}')).toEqual({ kind: "unreadable", reason: "mcpServers must be a JSON object" });
  });
});

describe("parseGlobalManifestPath", () => {
  it("normalizes ~, ~/..., ~//..., ./ segments, and absolute paths cleanly", () => {
    expect(parseGlobalManifestPath("~", "p")).toEqual({ ok: true, value: { kind: "home", relativeSegments: [] } });
    expect(parseGlobalManifestPath("~/", "p")).toEqual({ ok: true, value: { kind: "home", relativeSegments: [] } });
    expect(parseGlobalManifestPath("~//shared/./plugins", "p")).toEqual({
      ok: true,
      value: { kind: "home", relativeSegments: ["shared", "plugins"] },
    });
    expect(parseGlobalManifestPath("/opt//team/./plugins", "p")).toEqual({
      ok: true,
      value: { kind: "absolute", path: "/opt/team/plugins" },
    });
  });

  it("fails closed on relative paths, .. segments, backslashes, non-strings, and untrimmed text", () => {
    expect(parseGlobalManifestPath("tools/plugins", "p")).toEqual({
      ok: false,
      error: expect.stringContaining("must be an absolute or ~/ path"),
    });
    expect(parseGlobalManifestPath("./plugins", "p")).toEqual({
      ok: false,
      error: expect.stringContaining("must be an absolute or ~/ path"),
    });
    expect(parseGlobalManifestPath("~/link/../evil", "p")).toEqual({ ok: false, error: 'p must not contain ".." segments' });
    expect(parseGlobalManifestPath("/opt/link/../evil", "p")).toEqual({ ok: false, error: 'p must not contain ".." segments' });
    expect(parseGlobalManifestPath("~/a\\b", "p")).toEqual({ ok: false, error: "p must not contain backslashes" });
    expect(parseGlobalManifestPath(" ~/plugins ", "p")).toEqual({ ok: false, error: "p must be a trimmed non-empty string" });
    expect(parseGlobalManifestPath("", "p")).toEqual({ ok: false, error: "p must be a trimmed non-empty string" });
    expect(parseGlobalManifestPath(42, "p")).toEqual({ ok: false, error: "p must be a trimmed non-empty string" });
  });
});

describe("parseAgyIncludeSubpath", () => {
  it("normalizes . segments so ./nested/plugin and nested/./plugin stay inspectable", () => {
    expect(parseAgyIncludeSubpath("plugin", "s")).toEqual({ ok: true, value: ["plugin"] });
    expect(parseAgyIncludeSubpath("./nested/deep-plugin", "s")).toEqual({ ok: true, value: ["nested", "deep-plugin"] });
    expect(parseAgyIncludeSubpath("nested/./deep-plugin", "s")).toEqual({ ok: true, value: ["nested", "deep-plugin"] });
  });

  it("fails closed on leading /, ~, .., backslashes, dot-only paths, and untrimmed text", () => {
    expect(parseAgyIncludeSubpath("/abs/plugin", "s")).toEqual({ ok: false, error: expect.stringContaining('without a leading "/" or "~"') });
    expect(parseAgyIncludeSubpath("~/home-plugin", "s")).toEqual({ ok: false, error: expect.stringContaining('without a leading "/" or "~"') });
    expect(parseAgyIncludeSubpath("../sibling", "s")).toEqual({ ok: false, error: 's must not contain ".." segments' });
    expect(parseAgyIncludeSubpath("a/../b/c", "s")).toEqual({ ok: false, error: 's must not contain ".." segments' });
    expect(parseAgyIncludeSubpath("nested\\plugin", "s")).toEqual({ ok: false, error: "s must not contain backslashes" });
    expect(parseAgyIncludeSubpath(".", "s")).toEqual({ ok: false, error: "s must name at least one path segment" });
    expect(parseAgyIncludeSubpath("./.", "s")).toEqual({ ok: false, error: "s must name at least one path segment" });
    expect(parseAgyIncludeSubpath(" nested/p ", "s")).toEqual({ ok: false, error: "s must be a trimmed non-empty string" });
  });
});

describe("parseAgyPluginsManifest", () => {
  it("treats empty text and {} as an empty manifest", () => {
    for (const text of ["", " \n ", "{}"]) {
      expect(parseAgyPluginsManifest(text)).toEqual({ ok: true, value: { inherits: [], entries: [] } });
    }
  });

  it("parses valid inherits, entries, include_only, and exclude fields", () => {
    const parsed = parseAgyPluginsManifest(JSON.stringify({
      exclude: ["disabled-plugin"],
      inherits: [{ path: "~/shared/plugins.json", include_only: ["team-a"], exclude: ["legacy"] }],
      entries: [
        { path: "/opt/plugins", include_only: ["team/sub-plugin", "./a/./b"] },
        { path: "~//extra-plugins" },
      ],
    }));
    expect(parsed).toEqual({
      ok: true,
      value: {
        inherits: [{ path: { kind: "home", relativeSegments: ["shared", "plugins.json"] } }],
        entries: [
          { path: { kind: "absolute", path: "/opt/plugins" }, includeOnly: [["team", "sub-plugin"], ["a", "b"]] },
          { path: { kind: "home", relativeSegments: ["extra-plugins"] }, includeOnly: [] },
        ],
      },
    });
  });

  it("fails closed on invalid JSON, duplicate keys, unknown keys, relative paths, and bad field shapes", () => {
    expect(parseAgyPluginsManifest("{")).toEqual({ ok: false, error: "invalid JSON" });
    expect(parseAgyPluginsManifest('{"entries":[{"path":"/a"}],"entries":[]}')).toEqual({
      ok: false,
      error: 'duplicate JSON key "entries"',
    });
    expect(parseAgyPluginsManifest("[]")).toEqual({ ok: false, error: "root value must be a JSON object" });
    expect(parseAgyPluginsManifest('{"plugins":[]}')).toEqual({ ok: false, error: "unrecognized top-level key(s): plugins" });
    expect(parseAgyPluginsManifest('{"exclude":"a"}')).toEqual({ ok: false, error: "exclude must be a JSON array" });
    expect(parseAgyPluginsManifest('{"exclude":[123]}')).toEqual({ ok: false, error: "exclude[0] must be a trimmed non-empty string" });
    expect(parseAgyPluginsManifest('{"inherits":"bad"}')).toEqual({ ok: false, error: "inherits must be a JSON array" });
    expect(parseAgyPluginsManifest('{"inherits":[42]}')).toEqual({ ok: false, error: "inherits[0] must be a JSON object" });
    expect(parseAgyPluginsManifest('{"inherits":[{"path":"~/a.json","include_only":"bad"}]}')).toEqual({
      ok: false,
      error: "inherits[0].include_only must be a JSON array",
    });
    expect(parseAgyPluginsManifest('{"entries":"bad"}')).toEqual({ ok: false, error: "entries must be a JSON array" });
    expect(parseAgyPluginsManifest('{"entries":[{}]}')).toEqual({ ok: false, error: "entries[0].path must be a trimmed non-empty string" });
    expect(parseAgyPluginsManifest('{"entries":[{"path":123}]}')).toEqual({ ok: false, error: "entries[0].path must be a trimmed non-empty string" });
    expect(parseAgyPluginsManifest('{"entries":[{"path":"relative-dir"}]}')).toEqual({
      ok: false,
      error: expect.stringContaining("must be an absolute or ~/ path"),
    });
    expect(parseAgyPluginsManifest('{"entries":[{"path":"/p","extra":1}]}')).toEqual({
      ok: false,
      error: "entries[0] has unrecognized key(s): extra",
    });
    expect(parseAgyPluginsManifest('{"entries":[{"path":"/p","include_only":"a"}]}')).toEqual({
      ok: false,
      error: "entries[0].include_only must be a JSON array",
    });
    expect(parseAgyPluginsManifest('{"entries":[{"path":"/p","include_only":["/abs"]}]}')).toEqual({
      ok: false,
      error: expect.stringContaining('without a leading "/" or "~"'),
    });
    expect(parseAgyPluginsManifest('{"entries":[{"path":"/p","exclude":"a"}]}')).toEqual({
      ok: false,
      error: "entries[0].exclude must be a JSON array",
    });
    expect(parseAgyPluginsManifest('{"entries":[{"path":"/p","exclude":[""]}]}')).toEqual({
      ok: false,
      error: "entries[0].exclude[0] must be a trimmed non-empty string",
    });
  });
});
