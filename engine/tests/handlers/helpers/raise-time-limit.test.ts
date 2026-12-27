/**
 * `helper orchestration raise-time-limit` as a shell (ADR-0200, loom#257), over
 * a real State File: what it refuses without touching state, what a raise
 * stores and says, and that a repeat changes nothing.
 */

import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isRecord } from "../../../src/core/plain-record";
import { ORCHESTRATION_OPERATIONS } from "../../../src/handlers/helpers/orchestration-operations";
import { raiseTimeLimitOperation } from "../../../src/handlers/helpers/raise-time-limit";
import { StateManager } from "../../../src/state-manager";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { stateFileJson, task, writeStateFile } from "../../fixtures/contract-status-fixtures";
import { frozenDocument } from "../../fixtures/manifest-documents";

const savedStatePath = process.env.LOOM_STATE_PATH;
const temporary: string[] = [];

afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true });
  if (savedStatePath === undefined) delete process.env.LOOM_STATE_PATH;
  else process.env.LOOM_STATE_PATH = savedStatePath;
  vi.restoreAllMocks();
});

/** An execute graph whose manifest declares one check with a limit of 1000 ms; its State File path is the helper's. */
function graph(): string {
  const root = canonicalTempDir("loom-raise-time-limit-");
  temporary.push(root);
  const raw: unknown = JSON.parse(stateFileJson([task("T1", 1, ["src/a.ts"])]));
  if (!isRecord(raw)) throw new Error("a State File is a JSON object");
  const manifest = frozenDocument({ checks: [
    { id: "project:slow", scope: "wave", executable: "npm", args: ["test"], cwd: ".", timeoutMs: 1_000, report: { kind: "not-required" } },
  ] });
  const statePath = writeStateFile(root, JSON.stringify({ ...raw, verification_manifest: manifest }));
  process.env.LOOM_STATE_PATH = statePath;
  return statePath;
}

const flags = (to: string, reason = "a passing suite takes 1.5 s") => ["--check", "project:slow", "--timeout-ms", to, "--reason", reason];

/** The operation's answer beside what it printed. */
async function run(args: readonly string[]) {
  const written: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((text) => { written.push(String(text)); return true; });
  const result = await raiseTimeLimitOperation(args);
  return { result, out: written.join("") };
}

describe("raise-time-limit", () => {
  it("is an operation no subagent may call", () => {
    expect(ORCHESTRATION_OPERATIONS["raise-time-limit"]).toEqual({ input: "flags", runtimeSkew: "handshake-required", subagent: "parent-only" });
  });

  it.each<[string, readonly string[], string]>([
    ["no --timeout-ms", ["--check", "project:slow", "--reason", "why"], "raise-time-limit: missing --timeout-ms"],
    ["a limit that is no whole number", flags("2e3"), "raise-time-limit: the new time limit must be an integer from 1 through 86400000"],
    ["a lower limit", flags("999"),
      "raise-time-limit: refused without changing state: project:slow has a time limit of 1000 ms, and a limit can only be raised"],
  ])("refuses %s without touching state", async (_label, args, message) => {
    const statePath = graph();
    const before = readFileSync(statePath, "utf8");
    const { result, out } = await run(args);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining(message) });
    expect(out).toBe("");
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("refuses where there is no TaskGraph", async () => {
    const root = canonicalTempDir("loom-raise-time-limit-");
    temporary.push(root);
    const absent = join(root, "active_task_graph.json");
    process.env.LOOM_STATE_PATH = absent;
    expect((await run(flags("2000"))).result).toEqual({ kind: "error", message: `raise-time-limit: No task graph at ${absent}` });
  });

  it("stores each raise with its reason, says what to do next, and changes nothing on a repeat", async () => {
    const statePath = graph();
    expect(await run(flags("2000"))).toEqual({
      result: { kind: "allow" },
      out: "project:slow may run for 2000 ms instead of 1000 ms for the rest of the run. Resume the Wave Gate run it blocked.\n",
    });
    await run(flags("3000", "it grew again"));
    expect(new StateManager(statePath).load().completion_time_limits).toEqual([
      { checkId: "project:slow", from: 1_000, to: 2_000, reason: "a passing suite takes 1.5 s" },
      { checkId: "project:slow", from: 2_000, to: 3_000, reason: "it grew again" },
    ]);
    const after = readFileSync(statePath, "utf8");
    expect(await run(flags("3000", "again"))).toEqual({
      result: { kind: "allow" }, out: "project:slow has a time limit of 3000 ms already; nothing changed.\n",
    });
    expect(readFileSync(statePath, "utf8")).toBe(after);
  });
});
