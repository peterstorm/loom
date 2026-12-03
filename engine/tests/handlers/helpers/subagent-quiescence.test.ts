import { describe, expect, it } from "vitest";
import { assertQuiescentUnderLock, subagentActiveRefusal } from "../../../src/handlers/helpers/subagent-quiescence";
import { FAKE_HOLDERS, appearsUnderTheLock, heldActivity, quiescentActivity } from "../../fixtures/subagent-activity";

describe("subagent quiescence — refuse before the lock, re-check under it", () => {
  it("refuses an operation while a subagent is active, naming what holds the graph", () => {
    expect(subagentActiveRefusal(quiescentActivity, "graph.json", "spec trace upgrade")).toBeNull();
    expect(subagentActiveRefusal(heldActivity, "graph.json", "spec trace upgrade")).toBe(
      `Spec trace upgrade refused while a subagent is active for this TaskGraph (${FAKE_HOLDERS}); wait for the exact roster to settle and retry`,
    );
    expect(subagentActiveRefusal(heldActivity, "graph.json", "engine revision adoption")).toBe(
      `Engine revision adoption refused while a subagent is active for this TaskGraph (${FAKE_HOLDERS}); wait for it to settle and retry`,
    );
  });

  it("decides and explains from one observation, so the two can never disagree", () => {
    const { probe, observations } = appearsUnderTheLock();
    expect(subagentActiveRefusal(probe, "graph.json", "Contract Revision")).toBeNull();
    expect(observations()).toBe(1);
    expect(subagentActiveRefusal(probe, "graph.json", "Contract Revision")).toContain(FAKE_HOLDERS);
    expect(observations()).toBe(2);
  });

  it("aborts the locked update when a subagent appears after the pre-lock check, naming it", () => {
    const { probe, observations } = appearsUnderTheLock();
    expect(subagentActiveRefusal(probe, "graph.json", "Contract Revision")).toBeNull();
    expect(() => assertQuiescentUnderLock(probe, "graph.json", "Contract Revision"))
      .toThrow(`A subagent became active before the Contract Revision could commit (${FAKE_HOLDERS})`);
    expect(observations()).toBe(2);
    expect(() => assertQuiescentUnderLock(quiescentActivity, "graph.json", "Contract Revision")).not.toThrow();
  });
});
