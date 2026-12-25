import { describe, expect, it } from "vitest";
import {
  verifyAgyWorkerReceipt,
  type AgyWorkerReceiptErrorKind,
  type AgyWorkerReceiptVerifyInput,
} from "../../src/core/agy-worker-receipt";

const TOKEN = "a".repeat(64);
const CONVERSATION = "conv-success";

const recordBase = (event: string, extra: Readonly<Record<string, unknown>> = {}): Readonly<Record<string, unknown>> => ({
  version: 1,
  token: TOKEN,
  event,
  conversationId: CONVERSATION,
  ...extra,
});

const lifecycle = (event: "SessionStart" | "Stop"): Readonly<Record<string, unknown>> => recordBase(event);

const preTool = (
  toolName: string,
  policy: "allow" | "deny" = "allow",
  reason: string | null = null,
): Readonly<Record<string, unknown>> => recordBase("PreToolUse", { toolName, policy, reason });

const postTool = (toolName: string, error: string | null = null): Readonly<Record<string, unknown>> =>
  recordBase("PostToolUse", { toolName, error });

const rawOf = (records: readonly unknown[]): string =>
  `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;

const verify = (
  raw: string,
  overrides: Partial<AgyWorkerReceiptVerifyInput> = {},
) => verifyAgyWorkerReceipt({
  raw,
  expectedToken: TOKEN,
  expectedConversationId: CONVERSATION,
  reportedTools: [],
  ...overrides,
});

function expectFailure(
  raw: string,
  kind: AgyWorkerReceiptErrorKind,
  text?: string,
  overrides: Partial<AgyWorkerReceiptVerifyInput> = {},
): void {
  const result = verify(raw, overrides);
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error.kind).toBe(kind);
    if (text !== undefined) expect(result.error.message).toContain(text);
  }
}

describe("agy worker hook receipt verification", () => {
  it("accepts a complete receipt with allowed read-only tool events", () => {
    const result = verify(rawOf([
      lifecycle("SessionStart"),
      preTool("read_file"),
      postTool("read_file"),
      lifecycle("Stop"),
    ]));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.records).toHaveLength(4);
  });

  it("accepts a complete receipt with no tool calls and multiple Stops", () => {
    const result = verify(rawOf([
      lifecycle("SessionStart"),
      lifecycle("Stop"),
      lifecycle("Stop"),
    ]));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.records).toHaveLength(3);
  });

  it("rejects empty receipts", () => {
    expectFailure("", "empty-receipt");
    expectFailure("\n\n", "empty-receipt");
  });

  it("rejects malformed JSON and non-object records at their line number", () => {
    expectFailure("not-json\n", "malformed-receipt", "is not valid JSON:");
    expectFailure(`${rawOf([lifecycle("SessionStart")])}not-json\n`, "malformed-receipt", "line 2");
    expectFailure(rawOf([[], lifecycle("Stop")]), "malformed-receipt", "line 1");
    expectFailure(rawOf([null, lifecycle("Stop")]), "malformed-receipt", "line 1");
  });

  it("rejects missing, surplus and mistyped fields", () => {
    const missingVersion = { token: TOKEN, event: "SessionStart", conversationId: CONVERSATION };
    expectFailure(rawOf([missingVersion, lifecycle("Stop")]), "malformed-receipt", "version is required");
    expectFailure(
      rawOf([recordBase("SessionStart", { extra: true }), lifecycle("Stop")]),
      "malformed-receipt",
      "extra is not allowed",
    );
    expectFailure(
      rawOf([{ ...lifecycle("SessionStart"), version: 2 }, lifecycle("Stop")]),
      "malformed-receipt",
      "version must be 1",
    );
    expectFailure(
      rawOf([recordBase("SessionStart", { token: "" }), lifecycle("Stop")]),
      "malformed-receipt",
      "token must be a non-empty string",
    );
    expectFailure(
      rawOf([recordBase("SessionStart", { conversationId: 4 }), lifecycle("Stop")]),
      "malformed-receipt",
      "conversationId must be a string or null",
    );
  });

  it("rejects unknown event names and malformed event payloads", () => {
    expectFailure(rawOf([recordBase("Mystery"), lifecycle("Stop")]), "malformed-receipt", "not recognized");
    expectFailure(
      rawOf([recordBase("PreToolUse", { toolName: "read_file", policy: "maybe", reason: null }), lifecycle("Stop")]),
      "malformed-receipt",
      "policy must be",
    );
    expectFailure(
      rawOf([recordBase("PreToolUse", { toolName: "", policy: "allow", reason: null }), lifecycle("Stop")]),
      "malformed-receipt",
      "toolName must be a non-empty string",
    );
    expectFailure(
      rawOf([recordBase("PreToolUse", { toolName: "read_file", policy: "allow", reason: "unexpected" }), lifecycle("Stop")]),
      "malformed-receipt",
      'reason must be null when policy is "allow"',
    );
    expectFailure(
      rawOf([recordBase("PreToolUse", { toolName: "read_file", policy: "deny", reason: null }), lifecycle("Stop")]),
      "malformed-receipt",
      'reason must be a non-empty string when policy is "deny"',
    );
    expectFailure(
      rawOf([recordBase("PreToolUse", { toolName: "read_file", policy: "deny", reason: "" }), lifecycle("Stop")]),
      "malformed-receipt",
      "reason must be a non-empty string",
    );
    expectFailure(
      rawOf([recordBase("PostToolUse", { toolName: "", error: null }), lifecycle("Stop")]),
      "malformed-receipt",
      "toolName must be a non-empty string",
    );
    expectFailure(
      rawOf([recordBase("PostToolUse", { toolName: "read_file", error: true }), lifecycle("Stop")]),
      "malformed-receipt",
      "error must be a string or null",
    );
    expectFailure(
      rawOf([recordBase("HookError", { message: "" }), lifecycle("Stop")]),
      "malformed-receipt",
      "message must be a non-empty string",
    );
  });

  it("rejects a token from another spawn", () => {
    expectFailure(
      rawOf([
        recordBase("SessionStart", { token: "b".repeat(64) }),
        recordBase("Stop", { token: "b".repeat(64) }),
      ]),
      "token-mismatch",
      "does not match this worker spawn",
    );
  });

  it("rejects a later record with a different token or conversation id", () => {
    expectFailure(
      rawOf([
        lifecycle("SessionStart"),
        recordBase("PreToolUse", {
          token: "b".repeat(64),
          toolName: "read_file",
          policy: "allow",
          reason: null,
        }),
        lifecycle("Stop"),
      ]),
      "token-mismatch",
      "does not match this worker spawn",
    );
    expectFailure(
      rawOf([
        lifecycle("SessionStart"),
        recordBase("Stop", { conversationId: "conv-other" }),
      ]),
      "conversation-mismatch",
      "conv-other",
    );
  });

  it("accepts a run in which the hook denied a tool, which then never ran", () => {
    const raw = rawOf([lifecycle("SessionStart"), preTool("write_file", "deny", "blocked by gate"), lifecycle("Stop")]);
    expect(verify(raw, { reportedTools: ["write_file"] }).ok).toBe(true);
  });

  it("rejects a call agy reported and the hook did not record", () => {
    const raw = rawOf([lifecycle("SessionStart"), preTool("read_file"), postTool("read_file"), lifecycle("Stop")]);
    expect(verify(raw, { reportedTools: ["read_file"] }).ok).toBe(true);
    expectFailure(raw, "unrecorded-tool", "2 calls of read_file and its hook recorded 1", { reportedTools: ["read_file", "read_file"] });
    expectFailure(raw, "unrecorded-tool", "run_command", { reportedTools: ["read_file", "run_command"] });
  });

  it("rejects a denied tool that ran all the same", () => {
    expectFailure(
      rawOf([lifecycle("SessionStart"), preTool("write_file", "deny", "blocked by gate"), postTool("write_file"), lifecycle("Stop")]),
      "disallowed-tool",
      "write_file",
    );
  });

  it("rejects hook errors and disallowed tools", () => {
    expectFailure(
      rawOf([
        lifecycle("SessionStart"),
        recordBase("HookError", { message: "simulated worker hook failure" }),
        lifecycle("Stop"),
      ]),
      "hook-error",
      "simulated worker hook failure",
    );
    expectFailure(
      rawOf([lifecycle("SessionStart"), preTool("write_file", "allow"), lifecycle("Stop")]),
      "disallowed-tool",
      "write_file",
    );
    expectFailure(
      rawOf([lifecycle("SessionStart"), postTool("run_command"), lifecycle("Stop")]),
      "disallowed-tool",
      "run_command",
    );
  });

  it("rejects records from another conversation or with no conversation id", () => {
    expectFailure(
      rawOf([
        recordBase("SessionStart", { conversationId: "conv-other" }),
        lifecycle("Stop"),
      ]),
      "conversation-mismatch",
      "conv-other",
    );
    expectFailure(
      rawOf([
        recordBase("SessionStart", { conversationId: null }),
        lifecycle("Stop"),
      ]),
      "conversation-mismatch",
      "null",
    );
  });

  it("rejects receipts missing SessionStart or Stop", () => {
    expectFailure(rawOf([preTool("read_file"), lifecycle("Stop")]), "missing-session-start", "SessionStart");
    expectFailure(rawOf([lifecycle("SessionStart"), preTool("read_file")]), "missing-stop", "Stop");
  });

  it("rejects records out of lifecycle order", () => {
    expectFailure(
      rawOf([preTool("read_file"), lifecycle("SessionStart"), lifecycle("Stop")]),
      "lifecycle-order",
      "SessionStart must be first",
    );
    expectFailure(
      rawOf([lifecycle("SessionStart"), lifecycle("Stop"), preTool("read_file")]),
      "lifecycle-order",
      "no tool events may follow Stop",
    );
    expectFailure(
      rawOf([lifecycle("SessionStart"), lifecycle("Stop"), lifecycle("SessionStart")]),
      "lifecycle-order",
      "Stop must be last",
    );
    expectFailure(
      rawOf([lifecycle("SessionStart"), lifecycle("Stop"), preTool("read_file"), lifecycle("Stop")]),
      "lifecycle-order",
      "no tool events may follow Stop",
    );
  });

  it("rejects an empty expected token or conversation id", () => {
    const raw = rawOf([lifecycle("SessionStart"), lifecycle("Stop")]);
    expectFailure(raw, "invalid-expectation", "token", { expectedToken: "" });
    expectFailure(raw, "invalid-expectation", "conversation id", { expectedConversationId: "" });
  });
});
