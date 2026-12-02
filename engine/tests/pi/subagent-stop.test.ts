/**
 * `tool_result` settlement against a reservation held in memory, outside
 * orchestration (no task graph, no run directory), over a temporary roster
 * directory: the reservation is parsed against the session that owns the
 * batch before any stage reads it, so roster entries are removed under one
 * session — and a reservation naming another session is refused as a
 * processing error rather than released under the wrong one.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { engineRevisionOf } from "../../src/core/engine-revision-pin";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import {
  inertEmissionLaunchBridge,
  parentSessionsHoldingActive,
  reviewerReservationNaming,
  settleEmptyBatch,
} from "../fixtures/held-spawn-batch";
import { fsSessionRegistry } from "../../src/machine";
import { dispatchPiSubagentStop, issuedGrantTokens, type PiSubagentStopPorts } from "../../../pi/subagent-stop";
import { createPiParentSessions, type PiSpawnReservation } from "../../../pi/spawn-reservation";
import { createTrustedReviewWitnesses } from "../../../pi/trusted-review-witness";
import { piDurableClaimReleasePorts } from "../../../pi/spawn-claim-shell";
import { agentIdOf, sessionIdOf } from "../fixtures/machine-identities";

const ENV_KEYS = ["LOOM_SUBAGENT_DIR", "LOOM_ORCHESTRATION_RUNS_ROOT", "LOOM_ORCHESTRATION_RUN_DIR"] as const;
let root: string;
let previous: ReadonlyArray<readonly [string, string | undefined]>;

beforeEach(() => {
  root = canonicalTempDir("loom-pi-subagent-stop-");
  previous = ENV_KEYS.map((key) => [key, process.env[key]] as const);
  process.env.LOOM_SUBAGENT_DIR = join(root, "subagents");
  delete process.env.LOOM_ORCHESTRATION_RUNS_ROOT;
  delete process.env.LOOM_ORCHESTRATION_RUN_DIR;
});

afterEach(() => {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

const owner = sessionIdOf("subagent-stop-owner");
const otherSession = sessionIdOf("subagent-stop-other");
const toolCallId = "call-stop-1";
const rosterId = agentIdOf("pi-subagent-stop-roster-0");

/** An ad-hoc reservation of one reviewer slot with no Task identity, naming
 *  `sessionId`: nothing in it is gate-owned, so settlement only releases. */
const reservationNaming = (sessionId: typeof owner): PiSpawnReservation =>
  reviewerReservationNaming(sessionId, [rosterId], null);

/** The owner session holding `reservation` (and one grant) for the tool
 *  call, with its roster entry marked active under the owner. */
const ownerHolding = async (reservation: PiSpawnReservation) => {
  const parentSessions = await parentSessionsHoldingActive(owner, toolCallId, reservation);
  const ports: PiSubagentStopPorts = {
    parentSessions,
    emissionLaunchBridge: inertEmissionLaunchBridge,
    reviewWitnesses: createTrustedReviewWitnesses(),
    durableClaimReleases: piDurableClaimReleasePorts,
  };
  return { parentSessions, ports };
};

const settle = (ports: PiSubagentStopPorts) => settleEmptyBatch(owner, toolCallId, ports);

describe("dispatchPiSubagentStop — the reservation is owned before it is settled", () => {
  it("settles a reservation naming its owner, removing its roster entry under the owner and owing nothing", async () => {
    const { parentSessions, ports } = await ownerHolding(reservationNaming(owner));
    expect(await settle(ports)).toBeUndefined();
    expect(fsSessionRegistry.readActiveRoster(owner)).toEqual([]);
    expect(parentSessions.get(owner)).toBeUndefined();
  });

  it("refuses a reservation naming another session, releasing only its grants and keeping it as session debt", async () => {
    const divergent = reservationNaming(otherSession);
    const { parentSessions, ports } = await ownerHolding(divergent);
    expect(await settle(ports)).toEqual({
      content: [{
        type: "text",
        text: "Loom Pi subagent evidence processing failed:\n" +
          `- Pi spawn reservation names session ${otherSession}, not its owner session ${owner}`,
      }],
      isError: true,
    });
    // Nothing of the divergent reservation was released under the owner: its
    // roster entry stays active, and the reservation stays for shutdown.
    expect(fsSessionRegistry.readActiveRoster(owner)).toEqual([rosterId]);
    expect(parentSessions.get(owner)?.spawnReservations.get(toolCallId)).toBe(divergent);
    // Revoking a grant is owed whatever the reservation says.
    expect(parentSessions.get(owner)?.issuedWriteGrants.has(toolCallId)).toBe(false);
  });
});

describe("issuedGrantTokens — each result slot's ledger address, read before the grants are released", () => {
  it("maps every slot the owner's call issued a grant for to that grant's token, by slot, not by array position", () => {
    const parentSessions = createPiParentSessions();
    parentSessions.runtimeFor(owner).issuedWriteGrants.set(toolCallId, Object.freeze([
      Object.freeze({ slot: 0, token: "a".repeat(64) }),
      Object.freeze({ slot: 2, token: "c".repeat(64) }),
    ]));
    parentSessions.runtimeFor(owner).issuedWriteGrants.set("another-call", Object.freeze([Object.freeze({ slot: 1, token: "b".repeat(64) })]));

    const tokens = issuedGrantTokens({ sessionId: owner, toolCallId }, parentSessions);

    expect([...tokens]).toEqual([[0, "a".repeat(64)], [2, "c".repeat(64)]]);
    // A slot that holds no grant reads no token, so its ledger read is named unreadable, never empty.
    expect(tokens.get(1)).toBeUndefined();
  });

  it("is empty for a batch with no owner, an owner holding no session, or a call that issued no grant", () => {
    const parentSessions = createPiParentSessions();
    expect(issuedGrantTokens(null, parentSessions).size).toBe(0);
    expect(issuedGrantTokens({ sessionId: owner, toolCallId }, parentSessions).size).toBe(0);
    parentSessions.runtimeFor(otherSession).issuedWriteGrants.set(toolCallId, Object.freeze([Object.freeze({ slot: 0, token: "a".repeat(64) })]));
    expect(issuedGrantTokens({ sessionId: owner, toolCallId }, parentSessions).size).toBe(0);
  });
});

describe("dispatchPiSubagentStop — a batch its dispatch guard refused (loom#226)", () => {
  const ADMITTED = engineRevisionOf(`sha256:${"a".repeat(64)}`);
  const MOVED = engineRevisionOf(`sha256:${"b".repeat(64)}`);
  const refusalLine = "Loom subagent launch was refused: checkout moved: admitted at …";
  const refusedResult = Object.freeze({
    agent: "code-reviewer",
    task: "review",
    exitCode: 1,
    stopReason: "error",
    errorMessage: refusalLine,
    messages: [],
  });

  it("names the one cause once, before settlement removes the staged batch, in place of a guess per child", async () => {
    const rosterIds = [agentIdOf("pi-refused-roster-0"), agentIdOf("pi-refused-roster-1")];
    const parentSessions = await parentSessionsHoldingActive(owner, toolCallId, reviewerReservationNaming(owner, rosterIds, null));
    const calls: string[] = [];
    const refusal = Object.freeze({
      move: Object.freeze({ kind: "checkout-moved" as const, admittedAt: ADMITTED, now: MOVED }),
      slots: Object.freeze([{ kind: "parallel" as const, index: 0 }, { kind: "parallel" as const, index: 1 }]),
    });
    const ports: PiSubagentStopPorts = {
      parentSessions,
      emissionLaunchBridge: {
        ...inertEmissionLaunchBridge,
        dispatchRefusal: (_session, call) => {
          calls.push(`dispatchRefusal:${call}`);
          return refusal;
        },
        removeToolCall: (_session, call) => { calls.push(`removeToolCall:${call}`); },
      },
      reviewWitnesses: createTrustedReviewWitnesses(),
      durableClaimReleases: piDurableClaimReleasePorts,
    };
    const stderr: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
    try {
      const response = await dispatchPiSubagentStop(
        {
          toolName: "subagent",
          toolCallId,
          input: {},
          content: [],
          details: { mode: "parallel", results: [refusedResult, refusedResult] },
          isError: true,
        } as unknown as ToolResultEvent,
        { sessionManager: { getSessionId: () => owner } },
        ports,
      );
      const text = JSON.stringify(response);
      const headline = `Loom refused 2 of 2 children of this batch before launch: checkout moved: admitted at ${ADMITTED}, now ${MOVED} — /reload and resume`;
      expect(text.split(headline)).toHaveLength(2);
      expect(text).toContain("adopt-engine-revision");
      // No per-child "absent or unusable", and no generic shared-fault guess.
      expect(text).not.toContain("absent or unusable");
      expect(stderr.join("")).not.toContain("slots in this batch failed");
      expect(stderr.join("")).toContain("code-reviewer[1] was refused before launch for the batch's checkout move");
    } finally {
      spy.mockRestore();
    }
    expect(calls).toEqual([`dispatchRefusal:${toolCallId}`, `removeToolCall:${toolCallId}`]);
    expect(fsSessionRegistry.readActiveRoster(owner)).toEqual([]);
  });
});
