/** Which earlier attempts a Task's next attempt continues (ADR-0167): the unfinished ones since it last started afresh. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { unfinishedAttempts } from "../../src/core/attempt-predecessors";
import type { ImplementationAttemptSettlementReceipt } from "../../src/core/implementation-completion";
import { attemptDigest } from "../fixtures/attempt-code-root";

type Transition = ImplementationAttemptSettlementReceipt["transition"];
const AFRESH = ["implemented", "escalation-remediated"] as const;
const UNFINISHED = ["retry-required", "escalation-required", "infrastructure-blocked"] as const;

/** The two facts the decision reads of a receipt. */
const receipt = (transition: Transition, digit: string): ImplementationAttemptSettlementReceipt =>
  ({ transition, authorityDigest: attemptDigest(digit) }) as ImplementationAttemptSettlementReceipt;

const receipts = (transitions: readonly Transition[]) =>
  fc.array(fc.tuple(fc.constantFrom(...transitions), fc.constantFrom(..."0123456789abcdef")).map(([transition, digit]) => receipt(transition, digit)), { maxLength: 6 });

describe("unfinishedAttempts", () => {
  it("names a failed attempt and the blocked one after it, the newest first", () => {
    expect(unfinishedAttempts([receipt("retry-required", "a"), receipt("infrastructure-blocked", "b")])).toEqual([attemptDigest("b"), attemptDigest("a")]);
    expect(unfinishedAttempts([])).toEqual([]);
  });

  it.each(AFRESH)("names nothing from before the Task was %s", (transition) => {
    expect(unfinishedAttempts([receipt("escalation-required", "a"), receipt(transition, "a")])).toEqual([]);
  });

  it("property: what came before the last fresh start never matters, and everything since is named once per receipt", () => {
    fc.assert(fc.property(receipts([...AFRESH, ...UNFINISHED]), fc.constantFrom(...AFRESH), receipts(UNFINISHED), (before, transition, since) => {
      const named = unfinishedAttempts([...before, receipt(transition, "f"), ...since]);
      expect(named).toEqual(unfinishedAttempts(since));
      expect([...named].reverse()).toEqual(since.map(({ authorityDigest }) => authorityDigest));
    }));
  });
});
