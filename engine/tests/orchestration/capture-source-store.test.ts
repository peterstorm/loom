/** The run directory's capture-source records, over a real run directory. */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { captureSourcePath, EXTRACTION_SOURCE } from "../../src/core/accepted-source";
import { parseFinalPayload, type FinalPayload } from "../../src/core/harness-capture";
import { publishCaptureSource, readCaptureSource } from "../../src/orchestration/capture-source-store";
import { createRunDirectory, type RunDirHandle } from "../../src/orchestration/run-directory-handle";
import { emissionSource } from "../fixtures/accepted-source";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { value } from "../fixtures/parse-result";
import { catalogAuthority } from "../fixtures/reviewer-request";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function runDirectory(): RunDirHandle {
  const root = canonicalTempDir("loom-capture-source-");
  roots.push(root);
  return value(createRunDirectory(root, "run.capture-source"));
}

const REQUEST = catalogAuthority({ role: "review-verifier-agent", program: "refutation-panel", requestId: "request:source-1", runId: "run.capture-source" });
const payloadOf = (text: string): FinalPayload => value(parseFinalPayload([{ origin: "content[0].text", text }]));
const captured = (text: string): Uint8Array => new TextEncoder().encode(text);

/** Put `content` where the record of the answer `text` belongs. */
const storeRaw = (handle: RunDirHandle, text: string, content: string): void => {
  const path = join(handle.runDirectory, "artifacts", captureSourcePath(REQUEST.requestId, payloadOf(text).digest));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

describe("capture-source records", () => {
  it("reads back the source published for exactly the captured bytes", async () => {
    const handle = runDirectory();
    const source = emissionSource("call-1");
    expect((await publishCaptureSource(handle, REQUEST, "pi", source, payloadOf("{}"))).ok).toBe(true);
    expect(readCaptureSource(handle, REQUEST, captured("{}"))).toEqual({ ok: true, value: source });
  });

  it("reads an attempt without a record as extraction", () => {
    expect(readCaptureSource(runDirectory(), REQUEST, captured("{}"))).toEqual({ ok: true, value: EXTRACTION_SOURCE });
  });

  it("refuses a damaged record instead of calling it extraction", () => {
    for (const content of ["{ not json", "null", "{}"]) {
      const handle = runDirectory();
      storeRaw(handle, "{}", content);
      expect(readCaptureSource(handle, REQUEST, captured("{}")), content).toMatchObject({ ok: false, error: expect.stringContaining(REQUEST.requestId) });
    }
  });

  it("refuses a record of other bytes put in the place of these", async () => {
    const other = runDirectory();
    value(await publishCaptureSource(other, REQUEST, "pi", emissionSource("call-1"), payloadOf("[]")));
    const handle = runDirectory();
    storeRaw(handle, "{}", readFileSync(join(other.runDirectory, "artifacts", captureSourcePath(REQUEST.requestId, payloadOf("[]").digest)), "utf8"));
    expect(readCaptureSource(handle, REQUEST, captured("{}"))).toMatchObject({ ok: false, error: expect.stringContaining("payloadDigest") });
  });

  it("keeps the first record of the same bytes, and never rewrites a damaged one", async () => {
    const handle = runDirectory();
    const publish = (toolCallId: string, into = handle) => publishCaptureSource(into, REQUEST, "pi", emissionSource(toolCallId), payloadOf("{}"));
    for (const toolCallId of ["call-1", "call-1", "call-2"]) expect(await publish(toolCallId)).toEqual({ ok: true, value: true });
    expect(readCaptureSource(handle, REQUEST, captured("{}"))).toEqual({ ok: true, value: emissionSource("call-1") });

    const damaged = runDirectory();
    storeRaw(damaged, "{}", "{ not json");
    expect(await publish("call-1", damaged)).toMatchObject({ ok: false, error: expect.stringContaining("is not JSON") });
  });

  it("neither writes nor reads a record over its bound", async () => {
    const handle = runDirectory();
    expect(await publishCaptureSource(handle, REQUEST, "pi", emissionSource("c".repeat(16_384)), payloadOf("{}")))
      .toEqual({ ok: false, error: "capture-source record exceeds the 16384-byte publication bound" });
    expect(readCaptureSource(handle, REQUEST, captured("{}"))).toEqual({ ok: true, value: EXTRACTION_SOURCE });
    storeRaw(handle, "{}", " ".repeat(16_385));
    expect(readCaptureSource(handle, REQUEST, captured("{}"))).toMatchObject({ ok: false, error: expect.stringContaining("16384") });
  });

  it("leaves a later child of the attempt free of the record an ended one left behind", async () => {
    // The ended child's bytes were never stored: its record was written first.
    const handle = runDirectory();
    value(await publishCaptureSource(handle, REQUEST, "pi", emissionSource("call-ended"), payloadOf('{"answer":1}')));

    // A child without the tool, or the submit helper, writes no record of its own.
    expect(readCaptureSource(handle, REQUEST, captured('{"answer":2}'))).toEqual({ ok: true, value: EXTRACTION_SOURCE });
    value(await publishCaptureSource(handle, REQUEST, "pi", emissionSource("call-later"), payloadOf('{"answer":3}')));
    expect(readCaptureSource(handle, REQUEST, captured('{"answer":3}'))).toEqual({ ok: true, value: emissionSource("call-later") });
  });
});
