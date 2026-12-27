/** What the kernel's answers to `kill` mean for a process group and its leader, with `process.kill` faked (loom#544). */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  observeClosedProcessGroup,
  probeLeaderAlive,
  probeProcessGroup,
  signalProcessGroup,
} from "../../src/orchestration/process-group-probe";

afterEach(() => { vi.restoreAllMocks(); });

const errno = (code: unknown): Error => Object.assign(new Error(`kill ${String(code)}`), { code });

type Thrown = Readonly<{ thrown: unknown }>;
const [SENT, GONE, FORBIDDEN, INVALID]: readonly (Thrown | null)[] = [null, { thrown: errno("ESRCH") }, { thrown: errno("EPERM") }, { thrown: errno("EINVAL") }];
/** Only an Error with a `code` of its own tells an errno. */
const NO_ERROR = { thrown: { code: "ESRCH", toString: () => "not an Error" } };
const NO_CODE = { thrown: new Error("no code") };

/** Let `kill` answer for the group 55 and for its leader. The list gets every signal asked for. */
function kernel(group: Thrown | null | undefined, leader: Thrown | null | undefined = null): unknown[] {
  const asked: unknown[] = [];
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    asked.push([pid, signal]);
    const answer = pid < 0 ? group : leader;
    if (answer) throw answer.thrown;
    return true;
  });
  return asked;
}

describe("a process group", () => {
  it.each([
    ["present", SENT, { kind: "present" }],
    ["gone", GONE, { kind: "gone" }],
    ["one we may not signal", FORBIDDEN, { kind: "eperm" }],
    ["unknown for another errno", INVALID, { kind: "error", message: "process-group 55 existence check failed: kill EINVAL" }],
    ["unknown for an error without a code", NO_CODE, { kind: "error", message: "process-group 55 existence check failed: no code" }],
    ["unknown for what is no Error", NO_ERROR, { kind: "error", message: "process-group 55 existence check failed: not an Error" }],
  ])("is %s", (_what, answer, probe) => {
    const asked = kernel(answer);
    expect(probeProcessGroup(55)).toEqual(probe);
    expect(asked).toEqual([[-55, 0]]);
  });
});

describe("the leader of a group", () => {
  it.each([
    ["present", SENT, { kind: "present" }],
    ["gone", GONE, { kind: "gone" }],
    ["unknown when we may not signal it", FORBIDDEN, { kind: "error", message: "process-group 55 leader check failed: kill EPERM" }],
    ["unknown for what is no Error", NO_ERROR, { kind: "error", message: "process-group 55 leader check failed: not an Error" }],
  ])("is %s", (_what, answer, probe) => {
    const asked = kernel(null, answer);
    expect(probeLeaderAlive(55)).toEqual(probe);
    expect(asked).toEqual([[55, 0]]);
  });
});

describe("a group whose leader has ended", () => {
  const [ASKED_GROUP, ASKED_BOTH] = [[[-55, 0]], [[-55, 0], [55, 0]]];

  it.each([
    ["is gone when nobody is in it", GONE, SENT, { kind: "gone", reason: "absent" }, ASKED_GROUP],
    ["is unknown when it cannot be asked for", INVALID, SENT, { kind: "error", message: "process-group 55 existence check failed: kill EINVAL" }, ASKED_GROUP],
    ["is unknown when its leader cannot be asked for", SENT, INVALID, { kind: "error", message: "process-group 55 leader check failed: kill EINVAL" }, ASKED_BOTH],
    ["is gone when a later process has the number", SENT, SENT, { kind: "gone", reason: "recycled-leader" }, ASKED_BOTH],
    ["is gone when a later process has the number and we may not signal the group", FORBIDDEN, SENT, { kind: "gone", reason: "recycled-leader" }, ASKED_BOTH],
    ["survives in others", SENT, GONE, { kind: "surviving-descendants" }, ASKED_BOTH],
    ["is not known to be gone when we may not signal it", FORBIDDEN, GONE, { kind: "unconfirmed", reason: "foreign-eperm" }, ASKED_BOTH],
  ])("%s", (_what, group, leader, observation, expected) => {
    const asked = kernel(group, leader);
    expect(observeClosedProcessGroup(55)).toEqual(observation);
    expect(asked).toEqual(expected);
  });
});

describe("a signal to a group", () => {
  it.each([
    ["was sent", "SIGTERM", SENT, null],
    ["finds nobody left", "SIGKILL", GONE, null],
    ["is refused", "SIGTERM", FORBIDDEN, "process-group 55 SIGTERM failed: kill EPERM"],
    ["fails with what is no Error", "SIGKILL", NO_ERROR, "process-group 55 SIGKILL failed: not an Error"],
  ] as const)("%s", (_what, signal, answer, failed) => {
    const asked = kernel(answer);
    expect(signalProcessGroup(55, signal)).toBe(failed);
    expect(asked).toEqual([[-55, signal]]);
  });
});
