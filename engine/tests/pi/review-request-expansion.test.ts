/**
 * Pi expansion of review request markers (loom#258, slice 3): every item of a
 * spawn batch's selected mode whose whole task is `LOOM_REVIEW_REQUEST: <id>`
 * is replaced by the text the engine issued for that request, or the whole
 * batch is refused with the expansion's own words. The expansion is driven
 * here through a fake of the engine's `expandReviewRequest` port; the real
 * port, over real runs, is driven in review-request-marker-spawn.test.ts, and
 * a batch that selects no mode never reaches an expander
 * (spawn-marker-expansion.test.ts).
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { expandReviewRequestMarkers, type ExpandReviewRequest } from "../../../pi/review-request-expansion";
import { parseRequestId, type RequestId } from "../../src/core/orchestration-contract/identity";
import { selectPiSpawnMode, type PiSpawnMode } from "../../src/core/pi-spawn-input";
import { parseReviewRequestMarker, renderReviewRequestMarker } from "../../src/core/review-request-marker";
import {
  describeReviewRequestRefusal,
  type ReviewRequestExpansion,
  type ReviewRequestRefusal,
} from "../../src/handlers/helpers/programs/review-request";
import { catalogAuthority } from "../fixtures/reviewer-request";
import { value } from "../fixtures/parse-result";

const RUN = Object.freeze({ runsRoot: "/runs", runDirectory: "/runs/run.marker" });
const id = (raw: string): RequestId => value(parseRequestId(raw));

/** The text the engine issued for `requestId`, as the fake run recomposes it. */
const issued = (requestId: RequestId): string => `LOOM_REQUEST_ID: ${requestId}\nReview the issued request ${requestId}.`;

/** A fake of the engine's expansion: `none` for an ordinary task, the issued
 *  text for a marker, or the refusal `refusals` names for its request. */
function fakeExpansion(refusals: Readonly<Record<string, ReviewRequestRefusal>> = {}): Readonly<{
  expand: ExpandReviewRequest;
  calls: readonly Readonly<{ task: string; agent: string | null }>[];
}> {
  const calls: { task: string; agent: string | null }[] = [];
  const expand: ExpandReviewRequest = async (task, agent) => {
    calls.push({ task, agent });
    const parsed = parseReviewRequestMarker(task);
    if (parsed.kind === "none") return { kind: "none" };
    if (parsed.kind === "malformed") return { kind: "refused", refusal: { kind: "malformed", reason: parsed.reason } };
    const refusal = refusals[parsed.requestId];
    if (refusal !== undefined) return { kind: "refused", refusal };
    const authority = catalogAuthority({ role: "code-reviewer", program: "wave-gate", requestId: parsed.requestId, runId: "run.marker" });
    return { kind: "expanded", run: RUN, authority, task: issued(parsed.requestId) } satisfies ReviewRequestExpansion;
  };
  return { expand, calls };
}

const marker = (raw: string): string => renderReviewRequestMarker(id(raw));
const reviewer = (task: string) => ({ agent: "code-reviewer", task });

/** `raw`'s selected mode; every input here selects one. */
const modeOf = (raw: unknown): PiSpawnMode => {
  const mode = selectPiSpawnMode(raw);
  if (mode === null) throw new Error(`no spawn mode selected from ${JSON.stringify(raw)}`);
  return mode;
};

/** The expansion of `raw`'s selected mode. */
const expansionOf = (raw: unknown, expand: ExpandReviewRequest) => expandReviewRequestMarkers(modeOf(raw), expand);

/** The rewrite of `raw`'s entry at `slot` to the issued text of `request`. */
const rewrite = (raw: unknown, slot: number, request: string) =>
  ({ address: modeOf(raw).entries[slot]!.address, task: issued(id(request)) });

describe("expandReviewRequestMarkers", () => {
  it("returns one rewrite per marker in a parallel batch, skipping ordinary tasks and leaving the payload untouched", async () => {
    const input = { tasks: [reviewer(marker("request:a:1")), reviewer("Review T4."), reviewer(marker("request:b:1"))] };
    const { expand, calls } = fakeExpansion();

    expect(await expansionOf(input, expand)).toEqual({
      ok: true,
      rewrites: [rewrite(input, 0, "request:a:1"), rewrite(input, 2, "request:b:1")],
    });
    expect(input.tasks.map(({ task }) => task)).toEqual([marker("request:a:1"), "Review T4.", marker("request:b:1")]);
    expect(calls.map(({ agent }) => agent)).toEqual(["code-reviewer", "code-reviewer", "code-reviewer"]);
  });

  it("addresses a single spawn as its one entry, and a chain step on its own entry", async () => {
    const { expand } = fakeExpansion();
    const single = { ...reviewer(marker("request:a:1")), agentScope: "user" };
    expect(await expansionOf(single, expand)).toEqual({ ok: true, rewrites: [rewrite(single, 0, "request:a:1")] });
    const chain = { chain: [reviewer("Review first."), reviewer(marker("request:b:1"))] };
    expect(await expansionOf(chain, expand)).toEqual({ ok: true, rewrites: [rewrite(chain, 1, "request:b:1")] });
  });

  // The schema's optional fields come back empty beside the populated mode;
  // the expansion reads the mode Pi dispatches, as the admission parses it.
  it("expands the mode Pi dispatches when the other modes are echoed empty", async () => {
    const { expand } = fakeExpansion();
    const single = { ...reviewer(marker("request:a:1")), tasks: [], chain: [] };
    expect(await expansionOf(single, expand)).toEqual({ ok: true, rewrites: [rewrite(single, 0, "request:a:1")] });
    const chain = { agent: "", task: "", tasks: [], chain: [reviewer(marker("request:b:1"))] };
    expect(await expansionOf(chain, expand)).toEqual({ ok: true, rewrites: [rewrite(chain, 0, "request:b:1")] });
  });

  const requestId = id("request:refused:1");
  const refusals: readonly ReviewRequestRefusal[] = [
    { kind: "malformed", reason: "the marker carries 1 other line(s) beside it" },
    { kind: "unknown", requestId, reason: "no Pi session run binding issued request request:refused:1" },
    { kind: "ambiguous", requestId, runs: [RUN, { runsRoot: "/runs", runDirectory: "/runs/run.other" }], reason: "2 Pi session run bindings issued it" },
    { kind: "unresolvable", requestId, reason: "the session binding registry is unreadable" },
    { kind: "unsettled", requestId, reason: "its text cannot be recomposed: the registration is unreadable" },
    { kind: "duplicate", requestId, duplicate: { kind: "captured", spawn: null }, reason: "duplicate spawn refused: issued request request:refused:1 attempt 1 is already captured" },
    { kind: "agent-mismatch", requestId, role: "code-reviewer", agent: "silent-failure-hunter", harness: "pi" },
    { kind: "unlicensed", requestId, reason: "request request:refused:1 (attempt 2) carries a spec-check-retry appendix" },
    { kind: "incoherent", requestId, reason: "the recomposed text binds request:other:1@x, not request:refused:1@y" },
  ];

  it.each(refusals)("refuses the whole batch, with no rewrite, on a $kind refusal, in that refusal's own words", async (refusal) => {
    const input = { tasks: [reviewer(marker("request:a:1")), reviewer(marker("request:refused:1"))] };
    const { expand } = fakeExpansion({ [requestId]: refusal });

    expect(await expansionOf(input, expand)).toEqual({
      ok: false,
      reason: `BLOCKED: spawn item 2 (code-reviewer): ${describeReviewRequestRefusal(refusal)}`,
    });
    expect(input.tasks.map(({ task }) => task)).toEqual([marker("request:a:1"), marker("request:refused:1")]);
  });

  it("hands the expansion no agent, never a blank one, for an item that names none, and says so when it refuses", async () => {
    const refusal: ReviewRequestRefusal = { kind: "agent-mismatch", requestId, role: "code-reviewer", agent: null, harness: "pi" };
    const input = { tasks: [{ task: marker("request:refused:1") }] };
    const { expand, calls } = fakeExpansion({ [requestId]: refusal });

    expect(await expansionOf(input, expand)).toEqual({
      ok: false,
      reason: `BLOCKED: spawn item 1 (no agent): ${describeReviewRequestRefusal(refusal)}`,
    });
    expect(calls.map(({ agent }) => agent)).toEqual([null]);
  });

  it("gives every refusal kind its own message", () => {
    expect(new Set(refusals.map(describeReviewRequestRefusal)).size).toBe(refusals.length);
  });

  it("refuses a batch that names one request in two items: a request is spawned once", async () => {
    const { expand } = fakeExpansion();
    const input = { tasks: [reviewer(marker("request:a:1")), reviewer("Review T4."), reviewer(marker("request:a:1"))] };
    expect(await expansionOf(input, expand)).toEqual({
      ok: false,
      reason: "BLOCKED: spawn items 1 and 3 both name review request request:a:1; a request is spawned once, so spawn it in one item",
    });
  });

  it("refuses a marker in a top-level task Pi does not dispatch, rather than leaving it in the payload", async () => {
    const { expand, calls } = fakeExpansion();
    const input = { agent: "", task: marker("request:a:1"), tasks: [reviewer("Review T4.")] };
    expect(await expansionOf(input, expand)).toEqual({
      ok: false,
      reason: "BLOCKED: the spawn's top-level task claims the review request marker, but this parallel batch dispatches only its items; " +
        "put the marker in the item that spawns the request",
    });
    expect(calls).toEqual([]);
  });

  it("rewrites exactly the marker entries, in order, each with its own request's issued text", async () => {
    const task = fc.oneof(
      fc.integer({ min: 0, max: 99 }).map((n) => marker(`request:p${n}:1`)),
      fc.constantFrom("Review T1.", "LOOM_IMPLEMENTATION_BRIEF: T2", "Summarize."),
    );
    await fc.assert(fc.asyncProperty(fc.array(task, { minLength: 1, maxLength: 8 }), async (tasks) => {
      const input = { tasks: tasks.map(reviewer) };
      const result = await expansionOf(input, fakeExpansion().expand);
      const markers = tasks.flatMap((text, slot) => {
        const parsed = parseReviewRequestMarker(text);
        return parsed.kind === "marker" ? [{ slot, requestId: parsed.requestId }] : [];
      });
      const distinct = new Set(markers.map(({ requestId: named }) => named)).size === markers.length;
      expect(result.ok).toBe(distinct);
      if (!result.ok) return;
      expect(result.rewrites).toEqual(markers.map(({ slot, requestId: named }) => rewrite(input, slot, named)));
      expect(input.tasks.map(({ task: text }) => text)).toEqual(tasks);
    }));
  });
});
