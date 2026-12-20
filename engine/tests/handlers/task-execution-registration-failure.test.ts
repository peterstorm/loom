/**
 * What a spawn's block says when its locked registration fails (loom#399,
 * ADR-0155): contention is named as such, because it reserved nothing and the
 * spawn can simply be sent again.
 */

import { describe, expect, it } from "vitest";
import { registrationFailureMessage } from "../../src/handlers/task-execution";
import { LockContentionError } from "../../src/utils/lock-contention";

describe("registrationFailureMessage", () => {
  it("names a contended TaskGraph lock, says nothing was reserved and that the spawn can be resent", () => {
    const contended = new LockContentionError(".task_graph", { kind: "stalled", holder: "4242:1:x", stalledMs: 10_000, waitedMs: 11_000 }, "anchored lock");
    expect(registrationFailureMessage(contended)).toBe(
      "BLOCKED: The TaskGraph lock stayed contended, so nothing was reserved and this spawn can be sent again: " +
        'Could not acquire anchored lock .task_graph: holder "4242:1:x" kept it for 10.0s without handing it on (waited 11.0s)',
    );
  });

  it("keeps every other failure the generic registration refusal", () => {
    expect(registrationFailureMessage(new Error("cannot release anchored lock .task_graph: EIO")))
      .toBe("BLOCKED: Cannot atomically register implementation attempts: cannot release anchored lock .task_graph: EIO");
    expect(registrationFailureMessage("not an error")).toBe("BLOCKED: Cannot atomically register implementation attempts: not an error");
  });
});
