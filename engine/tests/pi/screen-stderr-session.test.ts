/** The real Pi extension keeps stderr off the screen from the start of a session to its end (ADR-0231). */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { withEnvOverlay } from "../fixtures/env-overlay";
import { piProcess } from "../fixtures/fake-pi";

const SESSION = "019fca39-f989-7510-8e62-50dadbcae131";
let temp: string;
const own = { write: process.stderr.write, isTTY: process.stderr.isTTY, isRaw: process.stdin.isRaw };

beforeEach(() => {
  temp = canonicalTempDir("loom-pi-screen-stderr-");
  process.stderr.isTTY = true;
  process.stdin.isRaw = true;
});
afterEach(() => {
  process.stderr.write = own.write;
  process.stderr.isTTY = own.isTTY;
  process.stdin.isRaw = own.isRaw;
  rmSync(temp, { recursive: true, force: true });
});

const inTemp = (run: () => Promise<void>): Promise<void> =>
  withEnvOverlay({ PI_CODING_AGENT_DIR: temp, LOOM_SUBAGENT_DIR: join(temp, "subagents") }, run);

const sessionOf = (getSessionId: () => string) => ({
  cwd: temp, hasUI: true, mode: "tui", sessionManager: { getSessionId },
  ui: { notify: () => {}, setStatus: () => {} },
});

describe("the Pi extension's session", () => {
  it("logs what is written while it runs, and gives stderr back at its end", () => inTemp(async () => {
    const pi = piProcess();
    const session = sessionOf(() => SESSION);
    await pi.emit("session_start", {}, session);
    process.stderr.write("over the input box\n");
    expect(readFileSync(join(temp, "loom-stderr.log"), "utf8")).toContain("over the input box\n");
    await pi.emit("session_shutdown", {}, session);
    expect(process.stderr.write).toBe(own.write);
  }));

  it("gives stderr back when its cleanup fails", () => inTemp(async () => {
    const pi = piProcess();
    await pi.emit("session_start", {}, sessionOf(() => SESSION));
    expect(process.stderr.write).not.toBe(own.write);
    await pi.emit("session_shutdown", {}, sessionOf(() => { throw new Error("no session"); })).catch(() => {});
    expect(process.stderr.write).toBe(own.write);
  }));
});
