import { MAX_OUTAGE_MS } from "../../src/core/backend-availability";
import { describe, expect, it } from "vitest";
import {
  CLI_ANSWER_ROLES,
  CLI_BACKENDS,
  CLI_OUTAGE_HOLD,
  cliEffort,
  heldOutage,
  isCliBackend,
  issuedCliRefusal,
  JUDGED_WORK,
  outageUntil,
  WORK_ALLOWS,
} from "../../src/core/cli-backend";
import { AGENT_CATALOG } from "../../src/core/model-profiles";

const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

describe("the CLI backends", () => {
  it("are exactly agy and claude", () => {
    expect([...CLI_BACKENDS, "openai-codex", "anthropic", "", "toString"].filter(isCliBackend)).toEqual(["agy", "claude"]);
  });

  it("settle an issued request for the roles that owe nothing but an answer, and for reviewers, whose commands prove what they read", () => {
    const reading = Object.entries(AGENT_CATALOG).filter(([, { kind }]) => kind.kind === "reviewer" || kind.kind === "spec-check").map(([agent]) => agent);
    expect(Object.keys(AGENT_CATALOG).filter((agent) => issuedCliRefusal(agent) === null).sort()).toEqual([...CLI_ANSWER_ROLES, ...reading].sort());
    expect(reading).toContain("code-reviewer");
    expect(issuedCliRefusal("security-hunter-agent")).toBe("it returns only a final answer, and security-hunter-agent must also prove what it read or wrote");
  });

  it("write for a Task and for a document only, and run commands for all but an Agent that has files alone", () => {
    expect(JUDGED_WORK.filter((work) => WORK_ALLOWS[work].writes)).toEqual(["implement", "document", "document-from-files", "interview"]);
    expect(JUDGED_WORK.filter((work) => WORK_ALLOWS[work].commands)).toEqual(["implement", "read", "document", "interview"]);
  });

  it("ask the user in an interview alone", () => {
    expect(JUDGED_WORK.filter((work) => WORK_ALLOWS[work].asks)).toEqual(["interview"]);
  });

  it("take the nearest effort each program accepts", () => {
    expect(LEVELS.map((level) => cliEffort("agy", level))).toEqual(["low", "low", "low", "medium", "high", "xhigh", "xhigh"]);
    expect(LEVELS.map((level) => cliEffort("claude", level))).toEqual(["low", "low", "low", "medium", "high", "xhigh", "max"]);
    for (const level of [undefined, "turbo", "toString"]) expect(cliEffort("agy", level)).toBe("medium");
  });
});

describe("an outage", () => {
  it("lasts its hold when nobody dated it, and until the reset when somebody did", () => {
    expect(heldOutage("rate limited", 1_000)).toEqual({ reason: "rate limited", until: 1_000 + CLI_OUTAGE_HOLD["rate limited"], scope: "backend" });
    expect(outageUntil("usage limit reached", 5_000, "model", 1_000)).toEqual({ reason: "usage limit reached", until: 5_000, scope: "model" });
  });

  it("does not believe a reset that no quota window reaches", () => {
    const far = 1_000 + MAX_OUTAGE_MS;
    expect(outageUntil("usage limit reached", far, "backend", 1_000).until).toBe(far);
    expect(outageUntil("usage limit reached", far + 1, "backend", 1_000)).toEqual(heldOutage("usage limit reached", 1_000));
  });

  it("never ends in the past", () => {
    for (const until of [null, 0, 999, 1_000]) expect(outageUntil("usage limit reached", until, "backend", 1_000).until).toBeGreaterThan(1_000);
  });
});
