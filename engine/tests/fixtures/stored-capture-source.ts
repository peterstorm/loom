/** The capture-source records a run holds for one request, read as files: what a test looks at beside the engine's own reader. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RunDirHandle } from "../../src/orchestration/run-directory-handle";

export function storedCaptureSourceFiles(handle: RunDirHandle, requestId: string): readonly string[] {
  const directory = join(handle.runDirectory, "artifacts", "capture-sources", requestId);
  return existsSync(directory) ? readdirSync(directory).map((name) => join(directory, name)) : [];
}

/** The one record of `requestId`, or null when it has none; a request with more fails the test. */
export function storedCaptureSource(handle: RunDirHandle, requestId: string): unknown {
  const files = storedCaptureSourceFiles(handle, requestId);
  if (files.length > 1) throw new Error(`request ${requestId} has ${files.length} capture-source records`);
  return files[0] === undefined ? null : JSON.parse(readFileSync(files[0], "utf8"));
}
