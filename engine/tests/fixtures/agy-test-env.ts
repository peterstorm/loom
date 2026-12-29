import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliMachine } from "../../src/core/backend-availability";

/** A machine on which either program can do all it is for. */
export const READY_MACHINE: CliMachine = Object.freeze({ node: true, bun: true, agyCustomizations: Object.freeze({ ok: true, value: Object.freeze([]) }) });

export type AgyTestEnv = Readonly<{
  tempDir: () => string;
  setEnv: (key: string, value: string | undefined) => void;
  cleanup: () => void;
}>;

/** Per-test temp directories plus restore of every variable the test set. */
export function createAgyTestEnv(): AgyTestEnv {
  const originalEnv = new Map<string, string | undefined>();
  const temporaries: string[] = [];

  const setEnv = (key: string, value: string | undefined): void => {
    if (!originalEnv.has(key)) originalEnv.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };

  const tempDir = (): string => {
    // The temp folder of macOS is reached through a link, and a worker is always given real paths.
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "loom-agy-test-")));
    temporaries.push(dir);
    return dir;
  };

  const cleanup = (): void => {
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    originalEnv.clear();
    for (const dir of temporaries.splice(0)) rmSync(dir, { recursive: true, force: true });
  };

  return Object.freeze({ tempDir, setEnv, cleanup });
}
