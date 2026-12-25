/** Which attempts still matter (ADR-0167): the unfinished ones a Task's next attempt continues, and with each live one, those whose worktree is kept. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { attemptsInUse, attemptsToContinue, unfinishedAttempts } from "../../src/core/attempt-predecessors";
import type { ImplementationAttemptSettlementReceipt } from "../../src/core/implementation-completion";
import type { Task } from "../../src/types";
import { attemptDigest } from "../fixtures/attempt-code-root";

type Transition = ImplementationAttemptSettlementReceipt["transition"];
const AFRESH = ["implemented", "escalation-remediated"] as const;
const UNFINISHED = ["retry-required", "escalation-required", "infrastructure-blocked"] as const;

/** The two facts the decision reads of a receipt. */
const receipt = (transition: Transition, digit: string): ImplementationAttemptSettlementReceipt =>
  ({ transition, authorityDigest: attemptDigest(digit) }) as ImplementationAttemptSettlementReceipt;

const receipts = (transitions: readonly Transition[]) =>
  fc.array(fc.tuple(fc.constantFrom(...transitions), fc.constantFrom(..."0123456789abcdef")).map(([transition, digit]) => receipt(transition, digit)), { maxLength: 6 });

/** The two facts the decisions read of a Task. */
const task = (live: string | null, history?: readonly ImplementationAttemptSettlementReceipt[]): Task => ({
  ...(live === null ? {} : { active_implementation_attempt: { authorityDigest: attemptDigest(live) } }),
  ...(history === undefined ? {} : { implementation_attempt_history: history }),
}) as Task;

describe("attemptsToContinue", () => {
  it("names the live attempt before the unfinished ones, the newest first, and nothing for a Task never attempted", () => {
    expect(attemptsToContinue(task("c", [receipt("retry-required", "a"), receipt("infrastructure-blocked", "b")]))).toEqual(["c", "b", "a"].map(attemptDigest));
    expect(attemptsToContinue(task(null, [receipt("retry-required", "a")]))).toEqual([attemptDigest("a")]);
    expect(attemptsToContinue(task(null))).toEqual([]);
  });
});

describe("attemptsInUse", () => {
  it("keeps each live attempt and those a retry would continue, of every Task, and none a Task has finished", () => {
    expect(attemptsInUse([
      task("a", [receipt("retry-required", "b")]),
      task(null, [receipt("retry-required", "c"), receipt("implemented", "d")]),
      task(null, [receipt("infrastructure-blocked", "e")]),
      task("f"),
      task(null),
    ])).toEqual(new Set(["a", "b", "e", "f"].map(attemptDigest)));
    expect(attemptsInUse([])).toEqual(new Set());
  });
});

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
