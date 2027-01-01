/** Who answered an attempt (ADR-0195): what each harness reports, and the record's round trip. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  agyAttemptBackend, attemptBackendPath, backendLabel, claudeAttemptBackend, parseAttemptBackend, piAttemptBackend, serializeAttemptBackend, unknownBackend,
  type AttemptBackend,
} from "../../src/core/attempt-backend";
import { parseAttemptSpawn, type AttemptSpawn } from "../../src/core/request-attempt";
import { agentRequestAuthority } from "../fixtures/agent-request-authority";

const child = (harness: "pi" | "claude" | "agy", nativeId: string): AttemptSpawn => {
  const parsed = parseAttemptSpawn(harness, nativeId);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
};
const REQUEST = agentRequestAuthority("run.backend");
const CHILD = child("pi", "roster-1");
const known = (provider: string, model: string): AttemptBackend => ({ kind: "known", model: { provider, model } });
const assistant = (provider?: unknown, model?: unknown) => ({ role: "assistant", provider, model, content: [] });

describe("piAttemptBackend", () => {
  it("takes the model of the last answer that names one, before the one it was launched with", () => {
    expect(piAttemptBackend("local/planned:high", [
      assistant("local", "first"), assistant("openai-codex", "gpt-6-luna"), assistant(), { role: "user", provider: "x", model: "y" },
    ])).toEqual(known("openai-codex", "gpt-6-luna"));
  });

  it.each([
    ["claude/sonnet", known("claude", "sonnet")],
    ["agy/gemini-3.5-pro:high", known("agy", "gemini-3.5-pro")],
    ["openrouter/vendor/model:free", known("openrouter", "vendor/model:free")],
  ])("reads %s as launched where the transcript names none", (launched, expected) => {
    expect(piAttemptBackend(launched, [assistant()])).toEqual(expected);
  });

  it("runs nothing of a transcript nobody has judged yet: a getter names no model", () => {
    const trap = (field: string) => Object.defineProperty(assistant("openai-codex", "gpt-6-luna"), field, { get: () => { throw new Error("ran"); } });
    const list = Object.defineProperty([assistant("openai-codex", "gpt-6-luna")], 0, { get: () => { throw new Error("ran"); } });
    expect(piAttemptBackend("local/planned", list)).toEqual(known("local", "planned"));
    for (const field of ["role", "provider", "model"]) expect(piAttemptBackend("local/planned", [trap(field)])).toEqual(known("local", "planned"));
  });

  it.each([undefined, null, 7, "", "bare", "/model", "provider/", "a b/c", "a/b\u0007", `a/${"m".repeat(300)}`])("does not guess from %j", (launched) => {
    expect(piAttemptBackend(launched, "not messages")).toEqual({ kind: "unknown", reason: "the launcher named no model" });
  });
});

describe("claudeAttemptBackend", () => {
  it("takes the last model named, and not the text Claude Code wrote in its place", () => {
    expect(claudeAttemptBackend(["claude-haiku-5-5", "claude-sonnet-5-6", undefined, "<synthetic>"])).toEqual(known("anthropic", "claude-sonnet-5-6"));
    expect(claudeAttemptBackend(["<synthetic>", 4])).toEqual({ kind: "unknown", reason: "the transcript names no model" });
  });
});

describe("agyAttemptBackend", () => {
  it("takes the last non-empty model named and returns unknown when none is present", () => {
    expect(agyAttemptBackend(["gemini-4-carbon-high", "gemini-4-neon-high", undefined, ""])).toEqual(known("agy", "gemini-4-neon-high"));
    expect(agyAttemptBackend([undefined, 4, ""])).toEqual({ kind: "unknown", reason: "the transcript names no model" });
  });
});

describe("the record", () => {
  const name = fc.stringMatching(/^[A-Za-z0-9._:/-]{1,40}$/);
  const backend: fc.Arbitrary<AttemptBackend> = fc.oneof(fc.tuple(name, name).map(([provider, model]) => known(provider, model)), fc.string().map(unknownBackend));
  const spawn = fc.tuple(fc.constantFrom("pi" as const, "claude" as const, "agy" as const), fc.string({ minLength: 1 })).map(([harness, nativeId]) => child(harness, nativeId));

  it("reads back what was written, for the child it was written for alone", () => {
    fc.assert(fc.property(spawn, spawn, backend, (writer, reader, value) => {
      const raw: unknown = JSON.parse(serializeAttemptBackend(REQUEST, writer, value));
      const same = writer.harness === reader.harness && writer.nativeId === reader.nativeId;
      expect(parseAttemptBackend(raw, REQUEST, writer)).toEqual({ ok: true, value });
      expect(parseAttemptBackend(raw, REQUEST, reader).ok).toBe(same);
      expect(attemptBackendPath(REQUEST, writer) === attemptBackendPath(REQUEST, reader)).toBe(same);
    }));
  });

  it("is another attempt's under another request", () => {
    const raw: unknown = JSON.parse(serializeAttemptBackend(REQUEST, CHILD, known("a", "b")));
    expect(parseAttemptBackend(raw, { ...REQUEST, requestId: agentRequestAuthority("r", { requestId: "request:other:1" }).requestId }, CHILD))
      .toEqual({ ok: false, error: "the record of its backend is another attempt's" });
  });

  it.each([
    ["nothing", null], ["a field too many", { extra: 1 }], ["another version", { schemaVersion: 2 }], ["another kind", { kind: "other" }],
    ["no backend", { backend: null }], ["an unknown kind of backend", { backend: { kind: "guess", model: { provider: "a", model: "b" } } }],
    ["a model without a provider", { backend: { kind: "known", model: { model: "b" } } }], ["a model that is no name", { backend: { kind: "known", model: { provider: "a", model: "b c" } } }],
    ["no model", { backend: { kind: "known" } }], ["no reason", { backend: { kind: "unknown" } }],
  ])("refuses a record with %s", (_case, change) => {
    const raw = JSON.parse(serializeAttemptBackend(REQUEST, CHILD, known("a", "b"))) as Record<string, unknown>;
    expect(parseAttemptBackend(change === null ? null : { ...raw, ...change }, REQUEST, CHILD)).toEqual({ ok: false, error: "the record of its backend is malformed" });
  });
});

it("labels both kinds", () => {
  expect(backendLabel(known("claude", "sonnet"))).toBe("claude/sonnet");
  expect(backendLabel(unknownBackend("no name"))).toBe("unknown (no name)");
});
