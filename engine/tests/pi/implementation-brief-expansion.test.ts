/**
 * Pi expansion of implementation brief markers over a batch's selected mode.
 * A batch that selects no mode never reaches an expander
 * (spawn-marker-expansion.test.ts).
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { expandImplementationBriefMarkers } from "../../../pi/implementation-brief-expansion";
import type { RenderTaskBrief } from "../../src/core/implementation-brief";
import { livePiSpawnEntry, selectPiSpawnMode, type PiSpawnMode } from "../../src/core/pi-spawn-input";

const briefs: Readonly<Record<string, { agent: string; prompt: string }>> = {
  T5: { agent: "code-implementer-agent", prompt: "**Task ID:** T5 rendered brief" },
  T6: { agent: "ts-test-agent", prompt: "**Task ID:** T6 rendered brief" },
};

const render: RenderTaskBrief = ({ taskId, operatorNotes }) => {
  const brief = briefs[taskId];
  return brief === undefined
    ? { ok: false, error: `Task ${taskId} is not owed a dispatch` }
    : {
        ok: true,
        value: {
          taskId,
          agent: brief.agent,
          dispatch: { kind: "initial-implementation", taskId, semanticAttempt: 1, promptAppendix: null },
          prompt: operatorNotes.length === 0 ? brief.prompt : `${brief.prompt}\nnotes: ${operatorNotes.join(" | ")}`,
        },
      };
};

/** `raw`'s selected mode; every batch here selects one. */
const modeOf = (raw: unknown): PiSpawnMode => {
  const mode = selectPiSpawnMode(raw);
  if (mode === null) throw new Error(`no spawn mode selected from ${JSON.stringify(raw)}`);
  return mode;
};

/** The brief expansion of `raw`'s selected mode. */
const expansionOf = (raw: unknown) => expandImplementationBriefMarkers(modeOf(raw), render);

/** The rewrite of `raw`'s entry at `slot` to `task`. */
const rewrite = (raw: unknown, slot: number, task: string) => ({ address: modeOf(raw).entries[slot]!.address, task });

describe("expandImplementationBriefMarkers", () => {
  it("returns one rewrite per marker in a parallel batch, leaving the payload untouched", () => {
    const input = {
      tasks: [
        { agent: "code-implementer-agent", task: "LOOM_IMPLEMENTATION_BRIEF: T5" },
        { agent: "ts-test-agent", task: "LOOM_IMPLEMENTATION_BRIEF: T6", cwd: "/repo" },
      ],
    };
    expect(expansionOf(input)).toEqual({
      ok: true,
      rewrites: [rewrite(input, 0, "**Task ID:** T5 rendered brief"), rewrite(input, 1, "**Task ID:** T6 rendered brief")],
    });
    expect(input.tasks.map(({ task }) => task)).toEqual(["LOOM_IMPLEMENTATION_BRIEF: T5", "LOOM_IMPLEMENTATION_BRIEF: T6"]);
  });

  it("addresses a single-shape spawn as its one entry and skips ordinary task text", () => {
    const single = { agent: "code-implementer-agent", task: "LOOM_IMPLEMENTATION_BRIEF: T5", agentScope: "user" };
    expect(expansionOf(single)).toEqual({ ok: true, rewrites: [rewrite(single, 0, "**Task ID:** T5 rendered brief")] });
    expect(single.task).toBe("LOOM_IMPLEMENTATION_BRIEF: T5");

    const ordinary = { tasks: [{ agent: "code-reviewer", task: "LOOM_REQUEST_ID: r1\nReview Task T5." }] };
    expect(expansionOf(ordinary)).toEqual({ ok: true, rewrites: [] });
  });

  it("keeps each rewrite on its own entry when markers sit between ordinary chain steps", () => {
    const chain = {
      chain: [
        { agent: "code-reviewer", task: "Review first." },
        { agent: "ts-test-agent", task: "LOOM_IMPLEMENTATION_BRIEF: T6" },
      ],
    };
    expect(expansionOf(chain)).toEqual({ ok: true, rewrites: [rewrite(chain, 1, "**Task ID:** T6 rendered brief")] });
  });

  it("refuses the whole batch, with no rewrite, when one marker cannot render", () => {
    const input = {
      tasks: [
        { agent: "code-implementer-agent", task: "LOOM_IMPLEMENTATION_BRIEF: T5" },
        { agent: "code-implementer-agent", task: "LOOM_IMPLEMENTATION_BRIEF: T9" },
      ],
    };
    expect(expansionOf(input)).toEqual({
      ok: false,
      reason: "BLOCKED: spawn item 2 cannot expand its implementation brief: Task T9 is not owed a dispatch",
    });
    expect(input.tasks.map(({ task }) => task)).toEqual(["LOOM_IMPLEMENTATION_BRIEF: T5", "LOOM_IMPLEMENTATION_BRIEF: T9"]);
  });

  it("refuses a marker spawned under an agent other than the Task's", () => {
    const input = { tasks: [{ agent: "security-agent", task: "LOOM_IMPLEMENTATION_BRIEF: T5" }] };
    expect(expansionOf(input)).toEqual({
      ok: false,
      reason: "BLOCKED: spawn item 1 names agent security-agent but T5 is assigned to code-implementer-agent",
    });
    expect(input.tasks[0]!.task).toBe("LOOM_IMPLEMENTATION_BRIEF: T5");
  });

  it("renders a marker's operator notes into its brief (#119)", () => {
    const input = { tasks: [{ agent: "code-implementer-agent", task: "LOOM_IMPLEMENTATION_BRIEF: T5\nLOOM_OPERATOR_NOTE: touch handler-routes.ts" }] };
    expect(expansionOf(input)).toEqual({
      ok: true,
      rewrites: [rewrite(input, 0, "**Task ID:** T5 rendered brief\nnotes: touch handler-routes.ts")],
    });
  });

  it("refuses the whole batch for a malformed marker, naming the channel's grammar (#119)", () => {
    const input = { tasks: [{ agent: "code-implementer-agent", task: "LOOM_IMPLEMENTATION_BRIEF: T5\nalso touch handler-routes.ts" }] };
    const expansion = expansionOf(input);
    expect(expansion).toMatchObject({ ok: false, reason: expect.stringContaining("spawn item 1 has a malformed implementation brief marker") });
    if (!expansion.ok) expect(expansion.reason).toContain("LOOM_OPERATOR_NOTE: <text>");
  });

  describe("invariants over arbitrary batches", () => {
    type Entry = Readonly<{ agent: string; task: string }>;
    const entry: fc.Arbitrary<Entry> = fc.oneof(
      fc.constantFrom("T5", "T6", "T9").chain((taskId) =>
        fc.constantFrom("code-implementer-agent", "ts-test-agent", "security-agent").map((agent) => ({
          agent,
          task: `LOOM_IMPLEMENTATION_BRIEF: ${taskId}`,
        }))),
      fc.string().map((task) => ({ agent: "code-reviewer", task })),
    );
    // Only a batch that selects a mode reaches an expander.
    const batch = fc.oneof(
      fc.array(entry, { maxLength: 8 }).map((tasks) => ({ tasks })),
      fc.array(entry, { maxLength: 8 }).map((chain) => ({ chain })),
      entry.map((single) => ({ ...single })),
    ).filter((raw) => selectPiSpawnMode(raw) !== null);
    const entriesOf = (raw: unknown): readonly Entry[] => modeOf(raw).entries.map(({ value }) => value as Entry);

    it("never mutates the batch it reads", () => {
      fc.assert(fc.property(batch, (raw) => {
        const before = structuredClone(raw);
        expansionOf(raw);
        expect(raw).toEqual(before);
      }));
    });

    it("rewrites exactly the marker entries, in order, or refuses at the first unrenderable one", () => {
      fc.assert(fc.property(batch, (raw) => {
        const entries = entriesOf(raw);
        const markerSlots = entries.flatMap((candidate, slot) =>
          /^LOOM_IMPLEMENTATION_BRIEF: T\d+$/.test(candidate.task.trim()) ? [slot] : []);
        const firstRefused = markerSlots.find((slot) => {
          const taskId = entries[slot]!.task.trim().slice("LOOM_IMPLEMENTATION_BRIEF: ".length);
          return briefs[taskId]?.agent !== entries[slot]!.agent;
        });
        const expansion = expansionOf(raw);
        if (firstRefused === undefined) {
          expect(expansion.ok).toBe(true);
          if (expansion.ok) expect(expansion.rewrites.map(({ address }) => address.index)).toEqual(markerSlots);
        } else {
          expect(expansion).toEqual({ ok: false, reason: expect.stringContaining(`spawn item ${firstRefused + 1} `) });
        }
      }));
    });

    it("is idempotent: an applied expansion contains no marker left to expand", () => {
      fc.assert(fc.property(batch, (raw) => {
        const expansion = expansionOf(raw);
        if (!expansion.ok) return;
        const applied = structuredClone(raw);
        for (const { address, task } of expansion.rewrites) livePiSpawnEntry(applied, address)!.task = task;
        expect(expansionOf(applied)).toEqual({ ok: true, rewrites: [] });
      }));
    });
  });
});
