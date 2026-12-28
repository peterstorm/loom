/** Slot restarts (ADR-0204) as a run records them, read through the record's own parser. */
import { mintAgentRosterSlot, type AgentRosterSlot } from "../../src/core/orchestration-contract";
import { parseSlotRestart, restartedSlotIdentities, type SlotRestart } from "../../src/core/standalone-slot-restart";
import { value } from "./parse-result";

/** The stored record that `slot` replaced `replaced`, before it is read. */
export const storedRestart = (replaced: string, slot: AgentRosterSlot) =>
  ({ schemaVersion: 1, kind: "standalone-slot-restart", replaced, slot });

/** `slot` restarted once more, over two packets with these digests. */
export const restartedOver = (slot: AgentRosterSlot, contexts: readonly [string, string]): SlotRestart =>
  value(parseSlotRestart(storedRestart(slot.slotId, value(mintAgentRosterSlot(...value(restartedSlotIdentities(slot, contexts)))))));
