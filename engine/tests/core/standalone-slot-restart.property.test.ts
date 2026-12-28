/** Which slot of a standalone review is in force after its restarts (ADR-0204). */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  baseIdentity, bySlotAttempt, isLaterAttempt, mintAgentRosterSlot, parseExactRoster, restartedIdentity, slotAttemptOrder, slotRestarts,
  type AgentRosterSlot, type ExactRoster,
} from "../../src/core/orchestration-contract";
import { buildContextPacket, encodeByteSection, type ContextPacket } from "../../src/core/context-packets";
import {
  describeRestartedSlots,
  MAX_RUN_RESTARTS,
  MAX_SLOT_RESTARTS,
  parseRestartedSlots,
  parseSlotRestart,
  restartCommand,
  restartOfSlot,
  restartedSlotIdentities,
  restartedSlots,
  withSlotRestart,
  withSlotRestarts,
  type SlotRestart,
} from "../../src/core/standalone-slot-restart";
import { agentRequestIdentity } from "../fixtures/agent-request-identity";
import { value } from "../fixtures/parse-result";
import { restartedOver, storedRestart } from "../fixtures/slot-restart";

const RUN = "run.restart";
const hex = (seed: number): string => seed.toString(16).padStart(64, "0");
const ROLES = ["code-reviewer", "silent-failure-hunter", "comment-analyzer"] as const;
const TOO_OFTEN = "slot slot:code-reviewer was restarted 16 times, the most one run allows; start a new review";

const slotOf = (role: (typeof ROLES)[number], seed: number, slotId = `slot:${role}`): AgentRosterSlot => value(mintAgentRosterSlot(
  agentRequestIdentity(role, 1, { runId: RUN, slotId, contextDigest: hex(seed) }),
  agentRequestIdentity(role, 2, { runId: RUN, slotId, contextDigest: hex(seed + 1) }),
));
const roster = (): ExactRoster => value(parseExactRoster(ROLES.map((role, index) => slotOf(role, index * 2 + 1))));

/** `slot` restarted, its two packets under digests no other slot has. */
const restarted = (slot: AgentRosterSlot, seed: number): SlotRestart => restartedOver(slot, [hex(seed), hex(seed + 1)]);

/** `from` with its slot at each index of `picks` restarted, in that order, each time as it then stands. */
function restartInOrder(from: ExactRoster, picks: readonly number[]): readonly SlotRestart[] {
  return picks.reduce<readonly SlotRestart[]>((records, pick, index) =>
    [...records, restarted(value(withSlotRestarts(from, records)).orderedSlots[pick]!, 100 + index * 2)], []);
}

/** A restart of a verifier of the run's panel. */
const verifierRestart = (): SlotRestart => {
  const verifier = { runId: RUN, slotId: "slot:verifier", program: "refutation-panel" } as const;
  return restarted(value(mintAgentRosterSlot(
    agentRequestIdentity("review-verifier-agent", 1, { ...verifier, contextDigest: hex(51) }),
    agentRequestIdentity("review-verifier-agent", 2, { ...verifier, contextDigest: hex(52) }),
  )), 60);
};

describe("a slot's identity across restarts", () => {
  it("is its base identity and how often it was restarted", () => {
    expect([baseIdentity("slot:a"), slotRestarts("slot:a")]).toEqual(["slot:a", 0]);
    expect([baseIdentity("slot:a:restart-12"), slotRestarts("slot:a:restart-12")]).toEqual(["slot:a", 12]);
  });

  it("is counted on from the base identity, whatever the id said before", () => {
    expect([restartedIdentity("slot:a", 1), restartedIdentity("slot:a:restart-1", 2)]).toEqual(["slot:a:restart-1", "slot:a:restart-2"]);
  });

  it.each(["slot:a:restart-", "slot:a:restart-0", "slot:a:restart-01", "slot:a:restart-1:b", "slot:a-restart-1", "slot:a:restart-100"])("leaves %s as it is", (id) => {
    expect([baseIdentity(id), slotRestarts(id)]).toEqual([id, 0]);
  });

  const inOrder = [["s", 1], ["s", 2], ["s:restart-1", 1], ["s:restart-1", 2], ["s:restart-2", 1], ["s:restart-10", 1]]
    .map(([slotId, attempt]) => ({ slotId: String(slotId), attempt: Number(attempt) }));

  it("orders every attempt of a slot before those of its restart, and attempt 1 before attempt 2", () => {
    expect([...inOrder].reverse().sort(bySlotAttempt)).toEqual(inOrder);
    expect(new Set(inOrder.map(slotAttemptOrder)).size).toBe(inOrder.length);
  });

  it("says of two attempts of one slot which is later, and nothing of two slots", () => {
    const [first, , fresh] = inOrder;
    expect([isLaterAttempt(fresh!, first!), isLaterAttempt(first!, fresh!), isLaterAttempt(first!, first!)]).toEqual([true, false, false]);
    expect(isLaterAttempt({ slotId: "other", attempt: 2 }, first!)).toBe(false);
  });
});

describe("withSlotRestarts", () => {
  it("is the frozen roster while nothing was restarted", () => {
    const frozen = roster();
    expect(value(withSlotRestarts(frozen, []))).toBe(frozen);
  });

  it("keeps the order, the role and the base identity of every slot, and counts each one's restarts", () => {
    fc.assert(fc.property(fc.array(fc.nat({ max: ROLES.length - 1 }), { maxLength: 6 }), (picks) => {
      const frozen = roster();
      const inForce = value(withSlotRestarts(frozen, restartInOrder(frozen, picks)));
      expect(inForce.orderedSlots.map(({ slotId }) => baseIdentity(slotId))).toEqual(frozen.orderedSlots.map(({ slotId }) => slotId));
      expect(inForce.orderedSlots.map(({ attempts: [{ role }] }) => role)).toEqual(ROLES);
      expect(inForce.orderedSlots.map(({ slotId }) => slotRestarts(slotId))).toEqual(ROLES.map((_, index) => picks.filter((pick) => pick === index).length));
    }), { numRuns: 25 });
  });

  it("never changes a slot that was not restarted", () => {
    const frozen = roster();
    const inForce = value(withSlotRestarts(frozen, restartInOrder(frozen, [1, 1])));
    expect([inForce.orderedSlots[0], inForce.orderedSlots[2]]).toEqual([frozen.orderedSlots[0], frozen.orderedSlots[2]]);
  });

  it("takes a restart of another program's slot for none of its own; one asked for by itself is refused", () => {
    const frozen = roster();
    expect(value(withSlotRestarts(frozen, [verifierRestart()]))).toBe(frozen);
    expect(withSlotRestart(frozen, verifierRestart())).toEqual({ ok: false, error: "the roster has no review-verifier-agent slot slot:verifier to restart" });
  });

  it("refuses a restart of a slot that is not in force", () => {
    const frozen = roster();
    const once = restartInOrder(frozen, [0]);
    expect(withSlotRestarts(frozen, [...once, ...once])).toEqual({ ok: false, error: "the roster has no code-reviewer slot slot:code-reviewer to restart" });
  });

  it("refuses a fresh slot of another role than the one it replaces", () => {
    const misnamed = restarted(slotOf("code-reviewer", 1, "slot:silent-failure-hunter"), 100);
    expect(withSlotRestarts(roster(), [misnamed])).toEqual({ ok: false, error: "the roster has no code-reviewer slot slot:silent-failure-hunter to restart" });
  });

  it("refuses a restarted slot whose packet another slot has", () => {
    expect(withSlotRestarts(roster(), [restarted(slotOf("code-reviewer", 1), 3)])).toEqual({
      ok: false, error: "the restart of slot:code-reviewer breaks the roster: duplicate-context, duplicate-context",
    });
  });
});

describe("parseSlotRestart", () => {
  const replaced = slotOf("code-reviewer", 1);
  const record = () => JSON.parse(JSON.stringify(restarted(replaced, 100))) as Record<string, unknown>;

  it("reads back what was written", () => {
    expect(value(parseSlotRestart(record()))).toEqual(restarted(replaced, 100));
  });

  it("names the requests and the output of the fresh slot after it", () => {
    const { slot } = restarted(replaced, 100);
    expect(slot.slotId).toBe("slot:code-reviewer:restart-1");
    expect(slot.attempts.map(({ requestId, outputSlot }) => [requestId, outputSlot.path])).toEqual([
      ["request:code-reviewer-1:restart-1", "transcripts/slot:code-reviewer:restart-1/attempt-1.raw"],
      ["request:code-reviewer-2:restart-1", "transcripts/slot:code-reviewer:restart-1/attempt-2.raw"],
    ]);
  });

  it.each<[string, (raw: Record<string, unknown>) => unknown]>([
    ["no record", () => null],
    ["a field too many", (raw) => ({ ...raw, extra: 1 })],
    ["another version", (raw) => ({ ...raw, schemaVersion: 2 })],
    ["another kind", (raw) => ({ ...raw, kind: "other" })],
    ["a replaced slot that is no slot", (raw) => ({ ...raw, replaced: "../x" })],
    ["a slot without its attempts", (raw) => ({ ...raw, slot: { slotId: "slot:code-reviewer:restart-1" } })],
    ["one attempt", (raw) => ({ ...raw, slot: { slotId: "slot:code-reviewer:restart-1", attempts: (raw.slot as { attempts: unknown[] }).attempts.slice(0, 1) } })],
  ])("refuses %s as malformed", (_case, change) => {
    expect(parseSlotRestart(change(record()))).toEqual({ ok: false, error: expect.stringMatching(/^slot restart is malformed/u) });
  });

  it.each([
    ["another slot", "slot:other"],
    ["an earlier restart than the one before", "slot:code-reviewer:restart-1"],
    ["a later restart", "slot:code-reviewer:restart-5"],
  ])("refuses a fresh slot that does not follow %s", (_case, other) => {
    expect(parseSlotRestart({ ...record(), replaced: other })).toEqual({ ok: false, error: `slot restart does not follow ${other}` });
  });

  it("refuses a request that is not named after the fresh slot's restart", () => {
    const [first, retry] = value(restartedSlotIdentities(replaced, [hex(100), hex(101)]));
    const slot = value(mintAgentRosterSlot({ ...first, requestId: "request:code-reviewer-1" }, retry));
    expect(parseSlotRestart(storedRestart(replaced.slotId, slot))).toEqual({ ok: false, error: "slot restart does not follow slot:code-reviewer" });
  });

  it("reads a slot's last allowed restart and refuses the one after it", () => {
    const after = (restarts: number) => {
      const id = (base: string) => `${base}:restart-${restarts + 1}`;
      const fresh = { runId: RUN, slotId: id("slot:code-reviewer") };
      return parseSlotRestart(storedRestart(`slot:code-reviewer:restart-${restarts}`, value(mintAgentRosterSlot(
        agentRequestIdentity("code-reviewer", 1, { ...fresh, requestId: id("request:first") }),
        agentRequestIdentity("code-reviewer", 2, { ...fresh, requestId: id("request:retry") }),
      ))));
    };
    expect(value(after(MAX_SLOT_RESTARTS - 1)).slot.slotId).toBe("slot:code-reviewer:restart-16");
    expect(after(MAX_SLOT_RESTARTS)).toEqual({ ok: false, error: TOO_OFTEN });
  });
});

describe("restartOfSlot", () => {
  /** Each attempt's packet, issued to the request of `slot` it was asked with. */
  const askedOf = ({ attempts }: AgentRosterSlot) => attempts.map(({ requestId, role, attempt }) => value(buildContextPacket({
    requestId, role, requiredSkill: "none", outputContract: "findings", variableContext: [],
    fixedContext: [value(encodeByteSection("asked", `review the frozen bytes, attempt ${attempt}`))],
  }))) as [ContextPacket, ContextPacket];
  const named = (ids: Readonly<{ slotId?: string; first?: string; retry?: string }>): AgentRosterSlot => {
    const slotId = ids.slotId ?? "slot:code-reviewer";
    return value(mintAgentRosterSlot(
      agentRequestIdentity("code-reviewer", 1, { runId: RUN, slotId, requestId: ids.first ?? "request:first" }),
      agentRequestIdentity("code-reviewer", 2, { runId: RUN, slotId, requestId: ids.retry ?? "request:retry" }),
    ));
  };
  const recorded = (restarts: number): readonly SlotRestart[] => Array.from({ length: restarts }, verifierRestart);

  it("asks the fresh slot what the replaced one was asked, under requests of its own", () => {
    const slot = named({});
    const asked = askedOf(slot);
    const { restart, packets } = value(restartOfSlot(slot, asked, []));
    expect(value(parseSlotRestart(JSON.parse(JSON.stringify(restart))))).toEqual(restart);
    expect(restart.replaced).toBe(slot.slotId);
    expect(restart.slot.attempts.map(({ requestId, contextDigest }) => [requestId, contextDigest]))
      .toEqual([["request:first:restart-1", packets[0].digest], ["request:retry:restart-1", packets[1].digest]]);
    expect(packets.map(({ requestId }) => requestId)).toEqual(["request:first:restart-1", "request:retry:restart-1"]);
    expect(packets.map(({ fixedContext }) => fixedContext)).toEqual(asked.map(({ fixedContext }) => fixedContext));
  });

  it("gives one slot 16 fresh ones and no more", () => {
    const restart = (restarts: number) => {
      const slot = named({ slotId: `slot:code-reviewer:restart-${restarts}` });
      return restartOfSlot(slot, askedOf(slot), []);
    };
    expect(MAX_SLOT_RESTARTS).toBe(16);
    expect(value(restart(MAX_SLOT_RESTARTS - 1)).restart.slot.slotId).toBe("slot:code-reviewer:restart-16");
    expect(restart(MAX_SLOT_RESTARTS)).toEqual({ ok: false, error: TOO_OFTEN });
  });

  it("restarts 32 slots of one run and no more", () => {
    const slot = named({});
    expect(MAX_RUN_RESTARTS).toBe(32);
    expect(restartOfSlot(slot, askedOf(slot), recorded(MAX_RUN_RESTARTS - 1)).ok).toBe(true);
    expect(restartOfSlot(slot, askedOf(slot), recorded(MAX_RUN_RESTARTS)))
      .toEqual({ ok: false, error: "this run has restarted 32 slots, the most one run allows; start a new review" });
  });

  it.each([
    ["its first request's", { first: `request:${"a".repeat(180)}` }],
    ["its retry's", { retry: `request:${"a".repeat(180)}` }],
    ["the slot's", { slotId: `slot:${"a".repeat(180)}` }],
  ])("refuses a slot whose fresh one would have too long an id, %s", (_whose, ids) => {
    const slot = named(ids);
    expect(restartOfSlot(slot, askedOf(slot), [])).toEqual({ ok: false, error: expect.stringContaining("canonical authority id") });
  });

  it("refuses a packet that cannot be issued again", () => {
    const slot = named({});
    const [first, retry] = askedOf(slot);
    const damaged = { ...first, fixedContext: [] } as unknown as ContextPacket;
    expect(restartOfSlot(slot, [damaged, retry], [])).toEqual({ ok: false, error: expect.stringMatching(/\S/u) });
  });
});

describe("what is said of a run's restarts", () => {
  const named = [
    { slotId: "slot:a:restart-1", role: "code-reviewer" }, { slotId: "slot:b", role: "comment-analyzer" }, { slotId: "slot:c:restart-2", role: "review-verifier-agent", lens: "intent" },
  ];

  it("names each restarted slot and how often, and nothing for the others", () => {
    const slots = restartedSlots(named);
    expect(slots).toEqual([
      { slot_id: "slot:a:restart-1", role: "code-reviewer", restarts: 1 },
      { slot_id: "slot:c:restart-2", role: "review-verifier-agent", lens: "intent", restarts: 2 },
    ]);
    expect(describeRestartedSlots(slots)).toBe("code-reviewer (once), review-verifier-agent, lens intent (2 times)");
    expect(restartedSlots([{ slotId: "slot:b", role: "comment-analyzer" }])).toEqual([]);
  });

  it("is a command a shell reads back as the two paths", () => {
    expect(restartCommand("/runs/one root", "/runs/one root/it's")).toBe(
      String.raw`helper orchestration restart --runs-root '/runs/one root' --run '/runs/one root/it'\''s'`,
    );
  });

  it("is read back from a stored result as it was written", () => {
    const slots = restartedSlots(named);
    expect(value(parseRestartedSlots(JSON.parse(JSON.stringify(slots))))).toEqual(slots);
    expect(value(parseRestartedSlots([{ slot_id: "slot:a:restart-16", role: "code-reviewer", restarts: 16 }]))).toHaveLength(1);
  });

  const once = { slot_id: "slot:a:restart-1", role: "code-reviewer", restarts: 1 };
  const EACH_ONCE = "restarted slots must name at least one slot, and each slot once";
  it.each<[string, unknown, unknown]>([
    ["no list", {}, expect.stringContaining("restarted slots")],
    ["no slot at all", [], EACH_ONCE],
    ["one slot twice", [once, { ...once, slot_id: "slot:a:restart-2", restarts: 2 }], EACH_ONCE],
    ["a field too many", [{ ...once, extra: 1 }], expect.stringContaining("restarted slot")],
    ["an id that is no slot", [{ ...once, slot_id: "../x" }], expect.stringMatching(/\S/u)],
    ["a blank role", [{ ...once, role: " " }], "restarted slot slot:a:restart-1 names no role or no lens"],
    ["a role that is no text", [{ ...once, role: 1 }], "restarted slot slot:a:restart-1 names no role or no lens"],
    ["a blank lens", [{ ...once, lens: "" }], "restarted slot slot:a:restart-1 names no role or no lens"],
    ["another count than its id has", [{ ...once, restarts: 2 }], "restarted slot slot:a:restart-1 does not say how often it was restarted"],
    ["a slot that was not restarted", [{ ...once, slot_id: "slot:a", restarts: 0 }], "restarted slot slot:a does not say how often it was restarted"],
    ["more restarts than a slot is given", [{ ...once, slot_id: "slot:a:restart-17", restarts: 17 }], "restarted slot slot:a:restart-17 does not say how often it was restarted"],
  ])("is refused in a stored result with %s", (_case, raw, error) => {
    expect(parseRestartedSlots(raw)).toEqual({ ok: false, error });
  });
});
