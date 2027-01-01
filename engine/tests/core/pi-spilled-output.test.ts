/**
 * Pi's spill of a large Bash result (the twin of Claude Code's
 * persistedBashOutput, loom#241): over its inline budget (2000 lines or
 * 50 KiB, probed in Pi 1.10) Pi keeps the tail of the output in the tool
 * result text and writes the whole combined output to
 * `details.fullOutputPath`, `truncation.totalBytes` bytes long. A helper's
 * receipt is the last line of the whole output, so for a long run only that
 * file holds it.
 *
 * `piPersistedBashOutput` reads the spill marker; `withPersistedPiBashOutput`
 * restores the whole output only when it is exactly what the event's own
 * spill reported.
 */

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  piPersistedBashOutput,
  piToolCall,
  piTruncatedOutputSaveError,
  withPersistedPiBashOutput,
  type PiToolResultEvent,
} from "../../src/core/harness-tool-call";

const PATH = "/tmp/pi-bash-0123456789abcdef.log";
const RECEIPT = 'LOOM_TEST_RUN_RECEIPT {"schemaVersion":3}';
const WHOLE = `${"[ERROR] cannot find symbol\n".repeat(1_600)}${RECEIPT}\n`;
const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");

/**
 * The kept tail Pi 1.10 reports in `truncation.content`: the last 50 KiB of the
 * output with the empty line after a final newline dropped.
 */
const piTail = (whole: string): string => (whole.endsWith("\n") ? whole.slice(0, -1) : whole).slice(-50 * 1024);
const TAIL = piTail(WHOLE);

/** The tool_result event Pi sends for one spilled Bash output: the display tail plus Pi's truncation notice. */
function spilled(whole: string, tail = piTail(whole), overrides: Readonly<Record<string, unknown>> = {}): PiToolResultEvent {
  return {
    type: "tool_result",
    toolName: "bash",
    toolCallId: "call-bash",
    input: { command: "bun cli.ts helper run-tests --files a.test.ts" },
    content: [{ type: "text", text: `${tail}\n\n[Showing last 50KB of line 1601 (line is 51KB). Full output: ${PATH}]` }],
    isError: false,
    details: {
      truncation: {
        truncated: true, truncatedBy: "bytes", totalLines: 1601, totalBytes: utf8Bytes(whole),
        outputLines: 1600, outputBytes: utf8Bytes(tail), lastLinePartial: false, maxLines: 2000, maxBytes: 50 * 1024,
        content: tail,
      },
      fullOutputPath: PATH,
      ...overrides,
    },
  };
}

describe("piPersistedBashOutput — the spill marker", () => {
  it("reads the path, the byte size and the tail Pi kept", () => {
    expect(piPersistedBashOutput(spilled(WHOLE))).toEqual({ path: PATH, bytes: utf8Bytes(WHOLE), tail: TAIL });
  });

  it("is null for inline output, a failure, another tool, or a malformed marker", () => {
    const inline: PiToolResultEvent = { toolName: "bash", input: { command: "echo ok" }, content: [{ type: "text", text: "ok" }], isError: false };
    expect(piPersistedBashOutput(inline)).toBeNull();
    expect(piPersistedBashOutput({ ...spilled(WHOLE), isError: true })).toBeNull();
    expect(piPersistedBashOutput({ ...spilled(WHOLE), toolName: "read" })).toBeNull();
    expect(piPersistedBashOutput({ ...spilled(WHOLE), toolName: "constructor" })).toBeNull();
    expect(piPersistedBashOutput(spilled(WHOLE, TAIL, { fullOutputPath: "" }))).toBeNull();
    expect(piPersistedBashOutput(spilled(WHOLE, TAIL, { truncation: {} }))).toBeNull();
    expect(piPersistedBashOutput(spilled(WHOLE, TAIL, { truncation: "not a record" }))).toBeNull();
    expect(piPersistedBashOutput(spilled(WHOLE, TAIL, { truncation: undefined }))).toBeNull();
    expect(piPersistedBashOutput(spilled(WHOLE, TAIL, { truncation: { truncated: false, totalBytes: 1, content: TAIL } }))).toBeNull();
    expect(piPersistedBashOutput(spilled(WHOLE, TAIL, { truncation: { truncated: true, totalBytes: "41799", content: TAIL } }))).toBeNull();
    expect(piPersistedBashOutput(spilled(WHOLE, TAIL, { truncation: { truncated: true, totalBytes: 0, content: TAIL } }))).toBeNull();
    expect(piPersistedBashOutput(spilled(WHOLE, TAIL, { truncation: { truncated: true, totalBytes: 1.5, content: TAIL } }))).toBeNull();
    expect(piPersistedBashOutput(spilled(WHOLE, TAIL, { truncation: { truncated: true, totalBytes: 100, content: "" } }))).toBeNull();
    expect(piPersistedBashOutput(spilled(WHOLE, TAIL, { truncation: { truncated: true, totalBytes: 100, content: 7 } }))).toBeNull();
  });
});

describe("piTruncatedOutputSaveError — the spill that could not be written", () => {
  it("reads Pi's fullOutputError when a truncated bash result has no spill file", () => {
    const failedSave = spilled(WHOLE, TAIL, { fullOutputPath: undefined, fullOutputError: "EACCES" });
    expect(piTruncatedOutputSaveError(failedSave)).toBe("EACCES");
    expect(piTruncatedOutputSaveError(spilled(WHOLE))).toBeNull();
    expect(piTruncatedOutputSaveError(spilled(WHOLE, TAIL, { fullOutputError: "EACCES" }))).toBeNull();
    expect(piTruncatedOutputSaveError({ ...failedSave, isError: true })).toBeNull();
    expect(piTruncatedOutputSaveError({ ...failedSave, toolName: "read" })).toBeNull();
    expect(piTruncatedOutputSaveError(spilled(WHOLE, TAIL, { fullOutputPath: undefined, fullOutputError: "EACCES", truncation: { truncated: false, content: TAIL, totalBytes: 10 } }))).toBeNull();
  });
});

describe("withPersistedPiBashOutput — restoring the whole output", () => {
  it("replaces the truncated tail with the whole output, so the receipt is the last line again", () => {
    const restored = withPersistedPiBashOutput(spilled(WHOLE), WHOLE);
    expect(restored).not.toBeNull();
    const call = piToolCall(restored!, "/repo");
    expect(call.tool === "Bash" && call.outcome).toEqual({ kind: "exited", exit: 0, stdout: WHOLE });
    expect(WHOLE.trimEnd().split("\n").at(-1)).toBe(RECEIPT);
  });

  it("restores a Pi 1.10 spill whose kept tail omits the trailing newline of the file", () => {
    const event = spilled(WHOLE);
    expect(WHOLE.endsWith("\n")).toBe(true);
    expect(piTail(WHOLE).endsWith("\n")).toBe(false);
    const restored = withPersistedPiBashOutput(event, WHOLE);
    expect(restored).not.toBeNull();
    const call = piToolCall(restored!, "/repo");
    expect(call.tool === "Bash" && call.outcome).toEqual({ kind: "exited", exit: 0, stdout: WHOLE });
  });

  it("refuses an event that spilled nothing", () => {
    const inline: PiToolResultEvent = { toolName: "bash", input: { command: "echo ok" }, content: [{ type: "text", text: "ok" }], isError: false };
    expect(withPersistedPiBashOutput(inline, "ok")).toBeNull();
  });

  it("refuses a file that is not exactly the reported size", () => {
    const event = spilled(WHOLE);
    expect(withPersistedPiBashOutput(event, `${WHOLE}appended\n`)).toBeNull();
    expect(withPersistedPiBashOutput(event, WHOLE.slice(0, -2))).toBeNull();
  });

  it("refuses a file of the reported size that does not end with the tail the harness kept", () => {
    const swapped = `${WHOLE.slice(0, -2)}X\n`;
    expect(utf8Bytes(swapped)).toBe(utf8Bytes(WHOLE));
    expect(withPersistedPiBashOutput(spilled(WHOLE), swapped)).toBeNull();
  });

  it("counts the size in UTF-8 bytes, as Pi reports it", () => {
    const whole = `${"é".repeat(30_000)}\n${RECEIPT}\n`;
    const event = spilled(whole);
    expect(piPersistedBashOutput(event)!.bytes).toBeGreaterThan(whole.length);
    expect(withPersistedPiBashOutput(event, whole)).not.toBeNull();
  });

  it("restores exactly the whole output for any spilled text, and nothing that differs from it", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 200 }),
        fc.string({ minLength: 1, maxLength: 50 }),
        (body, tail) => {
          const whole = `${body}${tail}`;
          const event: PiToolResultEvent = {
            toolName: "bash",
            input: { command: "echo" },
            content: [{ type: "text", text: tail }],
            isError: false,
            details: { truncation: { truncated: true, totalBytes: utf8Bytes(whole), content: tail }, fullOutputPath: PATH },
          };
          const restored = withPersistedPiBashOutput(event, whole);
          expect(restored).not.toBeNull();
          const call = piToolCall(restored!, "/repo");
          expect(call.tool === "Bash" && call.outcome).toEqual({ kind: "exited", exit: 0, stdout: whole });
          expect(withPersistedPiBashOutput(event, `${whole}!`)).toBeNull();
          // Pi's tail truncation drops the empty line after a final newline.
          if (whole.endsWith("\n")) {
            const stripped = { ...event, details: { truncation: { truncated: true, totalBytes: utf8Bytes(whole), content: whole.slice(0, -1) }, fullOutputPath: PATH } };
            const withNewline = withPersistedPiBashOutput(stripped, whole);
            expect(withNewline).not.toBeNull();
            const strippedCall = piToolCall(withNewline!, "/repo");
            expect(strippedCall.tool === "Bash" && strippedCall.outcome).toEqual({ kind: "exited", exit: 0, stdout: whole });
          }
        },
      ),
    );
  });
});
