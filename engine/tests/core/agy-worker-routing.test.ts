import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AGY_EFFORT_LEVELS,
  DEFAULT_AGY_EFFORT,
  DEFAULT_AGY_MODEL,
  resolveAgyWorkerRoute,
} from "../../src/core/agy-worker-routing";

describe("resolveAgyWorkerRoute", () => {
  it("defaults to the low-tier model and effort when the spawn names neither", () => {
    expect(resolveAgyWorkerRoute({})).toEqual({
      ok: true,
      value: { model: "gemini-4-hydrogen-low", effort: "low" },
    });
    expect(resolveAgyWorkerRoute({ model: "", effort: "  " })).toEqual({
      ok: true,
      value: { model: DEFAULT_AGY_MODEL, effort: DEFAULT_AGY_EFFORT },
    });
  });

  it("accepts every documented effort level and trims explicit spawn fields", () => {
    for (const effort of AGY_EFFORT_LEVELS) {
      expect(resolveAgyWorkerRoute({ model: "  gemini-test  ", effort: ` ${effort} ` })).toEqual({
        ok: true,
        value: { model: "gemini-test", effort },
      });
    }
  });

  it("refuses an unknown effort before any worker process starts", () => {
    expect(resolveAgyWorkerRoute({ effort: "turbo" })).toEqual({
      ok: false,
      error: {
        kind: "invalid-effort",
        message: 'effort must be one of none, low, medium, high, xhigh, max, got "turbo"',
      },
    });
  });

  it("property: every non-level effort string is refused with the documented vocabulary", () => {
    fc.assert(fc.property(
      fc.string().filter((value) => value.trim() !== "" && !(AGY_EFFORT_LEVELS as readonly string[]).includes(value.trim())),
      (effort) => {
        const resolved = resolveAgyWorkerRoute({ effort });
        expect(resolved.ok).toBe(false);
        if (!resolved.ok) {
          expect(resolved.error.kind).toBe("invalid-effort");
          expect(resolved.error.message).toContain(AGY_EFFORT_LEVELS.join(", "));
        }
      },
    ));
  });
});
