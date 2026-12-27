import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  chosenBackends,
  chosenName,
  layeredEntries,
  NO_SESSION_BACKENDS,
  parseSessionBackends,
  picksFor,
  type BackendPick,
  type SessionBackends,
} from "../../src/core/session-backends";
import { isWorkKind, WORK_KINDS } from "../../src/core/model-profiles";

const NONE = { off: [], everything: null, work: {}, agents: {} };
const row = (only: boolean, ...backends: readonly unknown[]) => ({ only, backends });
const parse = (over: object): SessionBackends => parseSessionBackends(JSON.stringify({ ...NONE, ...over }));

const pick = (only: boolean, head: string, ...rest: readonly string[]): BackendPick =>
  ({ only, backends: [{ kind: "named", name: head }, ...rest.map((name) => ({ kind: "named" as const, name }))] });
const order = (picks: readonly BackendPick[], listed: readonly string[]): readonly string[] =>
  layeredEntries(picks, listed.map((name) => ({ name })), (backend) => ({ name: chosenName(backend) })).map(({ name }) => name);

describe("the session's choice, as the launcher writes it", () => {
  it("reads every part of a choice", () => {
    expect(parse({
      off: ["gemini"],
      everything: row(true, "local"),
      work: { review: row(false, { model: "github-copilot/gpt-6", thinkingLevel: "high" }, "parent") },
      agents: { "code-reviewer": row(false, "claude") },
    })).toEqual({
      off: ["gemini"],
      everything: { only: true, backends: [{ kind: "named", name: "local" }] },
      work: { review: { only: false, backends: [
        { kind: "model", ref: { provider: "github-copilot", model: "gpt-6" }, thinking: "high" }, { kind: "named", name: "parent" },
      ] } },
      agents: { "code-reviewer": { only: false, backends: [{ kind: "named", name: "claude" }] } },
    });
    expect(parse({})).toEqual(NO_SESSION_BACKENDS);
    for (const work of WORK_KINDS) expect(Object.keys(parse({ work: { [work]: row(true, "local") } }).work)).toEqual([work]);
  });

  const good = { everything: row(true, "local") };
  it.each([
    ["an unset variable", undefined],
    ["an empty one", ""],
    ["text that is not JSON", "local"],
    ["JSON that is no object", "[]"],
    ["the shape before rows", JSON.stringify({ first: "local", off: [] })],
    ["a missing field", JSON.stringify({ off: [], everything: good.everything, work: {} })],
    ["an unknown field", JSON.stringify({ ...NONE, ...good, extra: 1 })],
    ["an off that is no list", JSON.stringify({ ...NONE, ...good, off: "local" })],
    ["an off that is no name", JSON.stringify({ ...NONE, ...good, off: [""] })],
    ["a row for everything that is none", JSON.stringify({ ...NONE, everything: "local" })],
    ["a row without backends", JSON.stringify({ ...NONE, everything: row(true) })],
    ["a row whose backends are no list", JSON.stringify({ ...NONE, everything: { only: true, backends: "local" } })],
    ["a row that does not say whether it is an only", JSON.stringify({ ...NONE, everything: { backends: ["local"] } })],
    ["a row whose only is no boolean", JSON.stringify({ ...NONE, everything: { only: "yes", backends: ["local"] } })],
    ["a row that names a backend twice", JSON.stringify({ ...NONE, everything: row(true, "local", "local") })],
    ["a row that names a model twice at two levels", JSON.stringify({ ...NONE, everything: row(true, { model: "a/b", thinkingLevel: "low" }, { model: "a/b", thinkingLevel: "high" }) })],
    ["a model without a level", JSON.stringify({ ...NONE, everything: row(true, { model: "a/b" }) })],
    ["a model at an unknown level", JSON.stringify({ ...NONE, everything: row(true, { model: "a/b", thinkingLevel: "huge" }) })],
    ["a model that names no provider", JSON.stringify({ ...NONE, everything: row(true, "local", { model: "b", thinkingLevel: "high" }) })],
    ["a model that is no text", JSON.stringify({ ...NONE, everything: row(true, { model: 7, thinkingLevel: "high" }) })],
    ["a kind of work that is none", JSON.stringify({ ...NONE, ...good, work: { cook: row(true, "local") } })],
    ["a bad row for a kind of work", JSON.stringify({ ...NONE, ...good, work: { review: row(true) } })],
    ["rows that are no map", JSON.stringify({ ...NONE, ...good, work: [] })],
    ["a bad row for an agent", JSON.stringify({ ...NONE, ...good, agents: { scout: null } })],
    ["an agent without a name", JSON.stringify({ ...NONE, ...good, agents: { "": row(true, "local") } })],
  ])("is no choice for %s", (_label, raw) => {
    expect(parseSessionBackends(raw)).toBe(NO_SESSION_BACKENDS);
  });

  it("is total over any text (property)", () => {
    fc.assert(fc.property(fc.oneof(fc.string(), fc.json()), (raw) => {
      expect(() => parseSessionBackends(raw)).not.toThrow();
    }));
  });

  it("knows the kinds of work and nothing else", () => {
    expect(WORK_KINDS.every(isWorkKind)).toBe(true);
    for (const other of ["everything", "", undefined, 1]) expect(isWorkKind(other)).toBe(false);
  });
});

describe("picksFor", () => {
  const session: SessionBackends = {
    off: [], everything: pick(false, "a"), work: { review: pick(false, "b") }, agents: { "code-reviewer": pick(false, "c") },
  };

  it("gives the rows that apply to a child, the most specific first", () => {
    const names = (agent: string, work: "review" | "plan" | null) => picksFor(session, { agent, work }).map(({ backends }) => chosenName(backends[0]));
    expect(names("code-reviewer", "review")).toEqual(["c", "b", "a"]);
    expect(names("comment-analyzer", "review")).toEqual(["b", "a"]);
    expect(names("scout", "plan")).toEqual(["a"]);
    expect(names("fixture", null)).toEqual(["a"]);
    expect(names("toString", null)).toEqual(["a"]);
    expect(picksFor(NO_SESSION_BACKENDS, { agent: "code-reviewer", work: "review" })).toEqual([]);
  });

  it("lists every backend any row names", () => {
    expect(chosenBackends(session).map(chosenName)).toEqual(["a", "b", "c"]);
    expect(chosenBackends(NO_SESSION_BACKENDS)).toEqual([]);
  });
});

describe("layeredEntries", () => {
  it("puts each row's backends before the ones below, or in their place", () => {
    expect(order([], ["a", "b"])).toEqual(["a", "b"]);
    expect(order([pick(false, "b")], ["a", "b", "c"])).toEqual(["b", "a", "c"]);
    expect(order([pick(true, "b")], ["a", "b", "c"])).toEqual(["b"]);
    expect(order([pick(false, "d"), pick(true, "b", "a")], ["a", "b", "c"])).toEqual(["d", "b", "a"]);
    expect(order([pick(true, "d"), pick(false, "b")], ["a"])).toEqual(["d"]);
  });

  const names = fc.uniqueArray(fc.constantFrom("a", "b", "c", "d", "e"), { minLength: 1, maxLength: 4 });
  const picks = fc.array(fc.tuple(fc.boolean(), names).map(([only, [head = "a", ...rest]]) => pick(only, head, ...rest)), { maxLength: 3 });

  it("tries no entry twice, starts with the topmost row, and never goes past an only (property)", () => {
    fc.assert(fc.property(picks, names, (rows, listed) => {
      const tried = order(rows, listed);
      expect(new Set(tried).size).toBe(tried.length);
      const top = rows[0]?.backends.map(chosenName) ?? listed;
      expect(tried.slice(0, top.length)).toEqual(top);
      const last = rows.findIndex(({ only }) => only);
      const reachable = last < 0 ? [...rows.flatMap(({ backends }) => backends.map(chosenName)), ...listed] : rows.slice(0, last + 1).flatMap(({ backends }) => backends.map(chosenName));
      expect([...tried].sort()).toEqual([...new Set(reachable)].sort());
    }));
  });
});
