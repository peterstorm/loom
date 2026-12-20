import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FIXED_ENV_KEYS = [
  "AGY_BIN",
  "FAKE_AGY_MODE",
  "FAKE_AGY_LOG",
  "FAKE_AGY_RESPONSE",
  "FAKE_AGY_RECEIPT_MODE",
  "HOME",
] as const;

export type AgyTestEnv = Readonly<{
  tempDir: () => string;
  setEnv: (key: string, value: string | undefined) => void;
  cleanup: () => void;
}>;

/** Per-test temp directories plus restore of the fake-agy environment keys. */
export function createAgyTestEnv(): AgyTestEnv {
  const originalEnv = new Map<string, string | undefined>();
  const temporaries: string[] = [];

  const setEnv = (key: string, value: string | undefined): void => {
    if (!originalEnv.has(key)) originalEnv.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };

  const tempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "loom-agy-test-"));
    temporaries.push(dir);
    return dir;
  };

  const cleanup = (): void => {
    for (const key of FIXED_ENV_KEYS) {
      const value = originalEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    originalEnv.clear();
    for (const dir of temporaries.splice(0)) rmSync(dir, { recursive: true, force: true });
  };

  return Object.freeze({ tempDir, setEnv, cleanup });
}
