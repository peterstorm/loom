/**
 * What a spawn's block says when its locked registration fails (loom#399,
 * ADR-0155): contention is named as such, because it reserved nothing; a
 * resend is advised at once only when the lock was still moving.
 */

import { describe, expect, it } from "vitest";
import { LockedRegistrationRefusal, registrationFailureMessage } from "../../src/handlers/task-execution";
import { LockContentionError } from "../../src/utils/lock-contention";

const TASK_GRAPH = { kind: "anchored", leaf: ".task_graph" } as const;

describe("registrationFailureMessage", () => {
  it("a ceiling: the lock kept moving, nothing was reserved, send the spawn again", () => {
    const contended = new LockContentionError(TASK_GRAPH, { kind: "ceiling", holder: "17:1:b", waitedMs: 30_000 });
    expect(registrationFailureMessage(contended)).toBe(
      "BLOCKED: The TaskGraph lock kept changing hands but stayed contended, so nothing was reserved; send this spawn again: " +
        'Could not acquire anchored lock .task_graph: it kept changing hands but stayed contended for the whole 30.0s wait ceiling (last holder "17:1:b")',
    );
  });

  it("a stall: nothing was reserved, and a holder that never finishes must be cleared before a resend helps", () => {
    const stalled = new LockContentionError(TASK_GRAPH, { kind: "stalled", holder: "", stalledMs: 10_000, waitedMs: 11_000 });
    const message = registrationFailureMessage(stalled);
    expect(message).toMatch(/^BLOCKED: One holder kept the TaskGraph lock without progress, so nothing was reserved\. /);
    expect(message).toContain("must be stopped or removed first");
    expect(message).toContain('Could not acquire anchored lock .task_graph: holder "" kept it for 10.0s without handing it on (waited 11.0s)');
  });

  it("a locked refusal is the whole block, with no generic prefix", () => {
    expect(registrationFailureMessage(new LockedRegistrationRefusal("Task T3 is escalated")))
      .toBe("BLOCKED: Task T3 is escalated");
  });

  it("keeps every other failure the generic registration refusal", () => {
    expect(registrationFailureMessage(new Error("cannot release anchored lock .task_graph: EIO")))
      .toBe("BLOCKED: Cannot atomically register implementation attempts: cannot release anchored lock .task_graph: EIO");
    expect(registrationFailureMessage("not an error")).toBe("BLOCKED: Cannot atomically register implementation attempts: not an error");
  });
});
