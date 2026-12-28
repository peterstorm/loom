/** The run directory's capture-source records, over a real run directory. */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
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

const storeRaw = (handle: RunDirHandle, content: string): void => {
  const path = join(handle.runDirectory, "artifacts", captureSourcePath(REQUEST.requestId));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

describe("capture-source records", () => {
  it("reads back the source published for exactly the captured bytes", async () => {
    const handle = runDirectory();
    const source = emissionSource("call-1");
    expect((await publishCaptureSource(handle, REQUEST, "pi", source, payloadOf("{}"))).ok).toBe(true);
    expect(readCaptureSource(handle, REQUEST, captured("{}"))).toEqual({ ok: true, value: source });
    expect(readCaptureSource(handle, REQUEST, captured("{ }"))).toMatchObject({ ok: false, error: expect.stringContaining("payloadDigest") });
  });

  it("reads an attempt without a record as extraction", () => {
    expect(readCaptureSource(runDirectory(), REQUEST, captured("{}"))).toEqual({ ok: true, value: EXTRACTION_SOURCE });
  });

  it("refuses a damaged record instead of calling it extraction", () => {
    for (const content of ["{ not json", "null", "{}"]) {
      const handle = runDirectory();
      storeRaw(handle, content);
      expect(readCaptureSource(handle, REQUEST, captured("{}")), content).toMatchObject({ ok: false, error: expect.stringContaining(REQUEST.requestId) });
    }
  });

  it("accepts an exact replay and never rewrites a recorded selection", async () => {
    const handle = runDirectory();
    const publish = (toolCallId: string) => publishCaptureSource(handle, REQUEST, "pi", emissionSource(toolCallId), payloadOf("{}"));
    expect((await publish("call-1")).ok).toBe(true);
    expect((await publish("call-1")).ok).toBe(true);
    expect(await publish("call-2")).toMatchObject({ ok: false, error: expect.stringContaining("never rewritten") });
    expect(readCaptureSource(handle, REQUEST, captured("{}"))).toEqual({ ok: true, value: emissionSource("call-1") });
  });
});
