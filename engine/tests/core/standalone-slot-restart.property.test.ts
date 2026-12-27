/** Which slot of a standalone review is in force after its restarts (ADR-0204). */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { mintAgentRosterSlot, parseExactRoster, type AgentRosterSlot, type ExactRoster } from "../../src/core/orchestration-contract";
import { buildContextPacket, encodeByteSection, type ContextPacket } from "../../src/core/context-packets";
import {
  baseIdentity,
  describeRestartedSlots,
  MAX_SLOT_RESTARTS,
  parseSlotRestart,
  restartCommand,
  restartOfSlot,
  restartedSlotIdentities,
  restartedSlots,
  slotAttemptOrder,
  slotRestartRecord,
  slotRestarts,
  withSlotRestarts,
  type SlotRestart,
} from "../../src/core/standalone-slot-restart";
import { agentRequestIdentity } from "../fixtures/agent-request-identity";
import { value } from "../fixtures/parse-result";

const RUN = "run.restart";
const hex = (seed: number): string => seed.toString(16).padStart(64, "0");
const ROLES = ["code-reviewer", "silent-failure-hunter", "comment-analyzer"] as const;

const slotOf = (role: (typeof ROLES)[number], seed: number, runId = RUN): AgentRosterSlot => value(mintAgentRosterSlot(
  agentRequestIdentity(role, 1, { runId, slotId: `slot:${role}`, contextDigest: hex(seed) }),
  agentRequestIdentity(role, 2, { runId, slotId: `slot:${role}`, contextDigest: hex(seed + 1) }),
));
const roster = (): ExactRoster => value(parseExactRoster(ROLES.map((role, index) => slotOf(role, index * 2 + 1))));

/** `slot` restarted, its two packets under digests no other slot has. */
const restarted = (slot: AgentRosterSlot, seed: number): SlotRestart =>
  value(parseSlotRestart(slotRestartRecord(slot, value(mintAgentRosterSlot(...value(restartedSlotIdentities(slot, [hex(seed), hex(seed + 1)])))))));

/** `from` with its slot at each index of `picks` restarted, in that order, each time as it then stands. */
function restartInOrder(from: ExactRoster, picks: readonly number[]): readonly SlotRestart[] {
  return picks.reduce<readonly SlotRestart[]>((records, pick, index) =>
    [...records, restarted(value(withSlotRestarts(from, records)).orderedSlots[pick]!, 100 + index * 2)], []);
}

describe("a slot's identity across restarts", () => {
  it("is its base identity and how often it was restarted", () => {
    expect([baseIdentity("slot:a"), slotRestarts("slot:a")]).toEqual(["slot:a", 0]);
    expect([baseIdentity("slot:a:restart-12"), slotRestarts("slot:a:restart-12")]).toEqual(["slot:a", 12]);
  });

  it.each(["slot:a:restart-", "slot:a:restart-0", "slot:a:restart-01", "slot:a:restart-1:b", "slot:a-restart-1", "slot:a:restart-100"])("leaves %s as it is", (id) => {
    expect([baseIdentity(id), slotRestarts(id)]).toEqual([id, 0]);
  });

  it("orders every attempt of a slot before those of its restart, and attempt 1 before attempt 2", () => {
    const order = [["s", 1], ["s", 2], ["s:restart-1", 1], ["s:restart-1", 2], ["s:restart-2", 1], ["s:restart-10", 1]] as const;
    const ranks = order.map(([slotId, attempt]) => slotAttemptOrder({ slotId, attempt }));
    expect(ranks).toEqual([...new Set(ranks)].sort((left, right) => left - right));
  });
});

describe("withSlotRestarts", () => {
  it("is the frozen roster while nothing was restarted", () => {
    const frozen = roster();
    expect(value(withSlotRestarts(frozen, []))).toEqual(frozen);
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

  it("takes a restart of another program's slot for none of its own", () => {
    const frozen = roster();
    const identities = [1, 2].map((attempt) => agentRequestIdentity("review-verifier-agent", attempt as 1 | 2, { runId: RUN, slotId: "slot:verifier", program: "refutation-panel", contextDigest: hex(50 + attempt) }));
    const verifier = value(mintAgentRosterSlot(identities[0] as never, identities[1] as never));
    expect(value(withSlotRestarts(frozen, [restarted(verifier, 60)]))).toEqual(frozen);
  });

  it("refuses a restart of a slot that is not in force", () => {
    const frozen = roster();
    const once = restartInOrder(frozen, [0]);
    expect(withSlotRestarts(frozen, [...once, ...once])).toEqual({ ok: false, error: "slot restart 2 replaces slot:code-reviewer, which is no code-reviewer slot of the roster" });
  });

  it("refuses a fresh slot of another role than the one it replaces", () => {
    const [restart] = restartInOrder(roster(), [0]);
    expect(withSlotRestarts(roster(), [{ ...restart!, replaced: roster().orderedSlots[1]!.slotId }])).toEqual({
      ok: false, error: "slot restart 1 replaces slot:silent-failure-hunter, which is no code-reviewer slot of the roster",
    });
  });

  it("refuses a restarted slot whose packet another slot has", () => {
    expect(withSlotRestarts(roster(), [restarted(slotOf("code-reviewer", 1), 3)])).toEqual({ ok: false, error: "slot restart 1 breaks the roster: duplicate-context, duplicate-context" });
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

  it.each<[string, SlotRestart["replaced"] | string]>([
    ["another slot", "slot:other"],
    ["an earlier restart than the one before", "slot:code-reviewer:restart-1"],
    ["a later restart", "slot:code-reviewer:restart-5"],
  ])("refuses a fresh slot that does not follow %s", (_case, other) => {
    expect(parseSlotRestart({ ...record(), replaced: other })).toEqual({ ok: false, error: `slot restart does not follow ${other}` });
  });

  it("refuses a request that is not named after the fresh slot's restart", () => {
    const [first, retry] = value(restartedSlotIdentities(replaced, [hex(100), hex(101)]));
    const slot = value(mintAgentRosterSlot({ ...first, requestId: "request:code-reviewer-1" }, retry));
    expect(parseSlotRestart(slotRestartRecord(replaced, slot))).toEqual({ ok: false, error: "slot restart does not follow slot:code-reviewer" });
  });
});

describe("restartedSlotIdentities", () => {
  it("gives a slot a fresh one so many times and no more", () => {
    const at = (restarts: number) => {
      const slot = slotOf("code-reviewer", 1);
      const slotId = `${slot.slotId}:restart-${restarts}` as AgentRosterSlot["slotId"];
      return restartedSlotIdentities({ ...slot, slotId }, [hex(100), hex(101)]);
    };
    expect(at(MAX_SLOT_RESTARTS - 1).ok).toBe(true);
    expect(at(MAX_SLOT_RESTARTS)).toEqual({ ok: false, error: `slot slot:code-reviewer was restarted ${MAX_SLOT_RESTARTS} times, the most one run allows; start a new review` });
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

  it("asks the fresh slot what the replaced one was asked, under requests of its own", () => {
    const slot = named({});
    const asked = askedOf(slot);
    const { restart, packets } = value(restartOfSlot(slot, asked));
    expect(value(parseSlotRestart(JSON.parse(JSON.stringify(restart))))).toEqual(restart);
    expect(restart.replaced).toBe(slot.slotId);
    expect(restart.slot.attempts.map(({ requestId, contextDigest }) => [requestId, contextDigest]))
      .toEqual([["request:first:restart-1", packets[0].digest], ["request:retry:restart-1", packets[1].digest]]);
    expect(packets.map(({ requestId }) => requestId)).toEqual(["request:first:restart-1", "request:retry:restart-1"]);
    expect(packets.map(({ fixedContext }) => fixedContext)).toEqual(asked.map(({ fixedContext }) => fixedContext));
  });

  it("refuses a slot that was restarted as often as one run allows", () => {
    const slot = named({ slotId: `slot:code-reviewer:restart-${MAX_SLOT_RESTARTS}` });
    expect(restartOfSlot(slot, askedOf(slot))).toEqual({ ok: false, error: expect.stringContaining("the most one run allows") });
  });

  it.each([
    ["its first request's", { first: `request:${"a".repeat(180)}` }],
    ["its retry's", { retry: `request:${"a".repeat(180)}` }],
    ["the slot's", { slotId: `slot:${"a".repeat(180)}` }],
  ])("refuses a slot whose fresh one would have too long an id, %s", (_whose, ids) => {
    const slot = named(ids);
    expect(restartOfSlot(slot, askedOf(slot))).toEqual({ ok: false, error: expect.stringContaining("canonical authority id") });
  });

  it("refuses a packet that cannot be issued again", () => {
    const slot = named({});
    const [first, retry] = askedOf(slot);
    const damaged = { ...first, fixedContext: [] } as unknown as ContextPacket;
    expect(restartOfSlot(slot, [damaged, retry])).toEqual({ ok: false, error: expect.stringMatching(/\S/u) });
  });
});

describe("what is said of a run's restarts", () => {
  it("names each restarted slot and how often, and nothing for the others", () => {
    const restarted = restartedSlots([
      { slotId: "slot:a:restart-1", role: "code-reviewer" }, { slotId: "slot:b", role: "comment-analyzer" }, { slotId: "slot:c:restart-2", role: "review-verifier-agent", lens: "intent" },
    ]);
    expect(restarted).toEqual([
      { slot_id: "slot:a:restart-1", role: "code-reviewer", restarts: 1 },
      { slot_id: "slot:c:restart-2", role: "review-verifier-agent", lens: "intent", restarts: 2 },
    ]);
    expect(describeRestartedSlots(restarted)).toBe("code-reviewer (once), review-verifier-agent, lens intent (2 times)");
    expect(restartedSlots([{ slotId: "slot:b", role: "comment-analyzer" }])).toEqual([]);
  });

  it("is a command a shell reads back as the two paths", () => {
    expect(restartCommand("/runs/one root", "/runs/one root/it's")).toBe(
      String.raw`helper orchestration restart --runs-root '/runs/one root' --run '/runs/one root/it'\''s'`,
    );
  });
});
