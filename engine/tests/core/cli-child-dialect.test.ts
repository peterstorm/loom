import { describe, expect, it } from "vitest";
import { JUDGED_WORK } from "../../src/core/cli-backend";
import { outsideWork } from "../../src/core/cli-child-dialect";

describe("outsideWork", () => {
  it("refuses each work the tools it was not given, and no other", () => {
    const refused = (toolName: string) => JUDGED_WORK.flatMap((work) => {
      const reason = outsideWork({ type: "tool_call", toolName, toolCallId: "call-1", input: {} }, work);
      return reason === null ? [] : [[work, reason]];
    });
    for (const writing of ["edit", "write"]) expect(refused(writing)).toEqual([["read", "this Agent only reads"]]);
    expect(refused("bash")).toEqual([["document-from-files", "this Agent runs no commands"]]);
    expect(refused("AskUserQuestion")).toEqual(JUDGED_WORK.filter((work) => work !== "interview").map((work) => [work, "this Agent asks the user nothing"]));
    for (const looking of ["read", "grep", "find"]) expect(refused(looking)).toEqual([]);
  });
});
