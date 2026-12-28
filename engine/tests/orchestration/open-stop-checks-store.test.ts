/** The Open Stop Checks store on real files (ADR-0171), under a re-pointed runtime directory. */

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { STILL_FAILED, undecided, type OpenStopCheck } from "../../src/core/open-stop-checks";
import { keepOpenStopChecks, openStopChecksPath, readKeptStopChecks, readOpenStopChecks, restateOpenStopCheck } from "../../src/orchestration/open-stop-checks-store";
import { attemptDigest } from "../fixtures/attempt-code-root";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { task } from "../fixtures/contract-status-fixtures";
import { semanticAttemptReceipt } from "../fixtures/implementation-settlement";
import { frozenDocument } from "../fixtures/manifest-documents";
import { graphFixture, taskFixture } from "../fixtures/task-lifecycle";

const ATTEMPT = attemptDigest("a");
const OPEN: readonly OpenStopCheck[] = [{ check: "affected", standing: STILL_FAILED }, { check: "mutation", standing: undecided("it never ran") }];
const saved = process.env.LOOM_SUBAGENT_DIR;
let root = "";

beforeEach(() => {
  root = canonicalTempDir("loom-open-stop-checks-");
  process.env.LOOM_SUBAGENT_DIR = root;
});
afterEach(() => {
  if (saved === undefined) delete process.env.LOOM_SUBAGENT_DIR;
  else process.env.LOOM_SUBAGENT_DIR = saved;
  rmSync(root, { recursive: true, force: true });
});

describe("the Open Stop Checks store", () => {
  it("reads an attempt that left nothing as nothing open, before the store exists", () => {
    expect(readOpenStopChecks(ATTEMPT)).toEqual({ ok: true, value: [] });
    expect(keepOpenStopChecks(ATTEMPT, [], "went-ahead")).toBeNull();
    expect(existsSync(dirname(openStopChecksPath(ATTEMPT)))).toBe(false);
  });

  it("keeps what the last stop left, for that attempt alone, and drops the file once nothing is open", () => {
    expect(keepOpenStopChecks(ATTEMPT, OPEN, "went-ahead")).toBeNull();
    const bytes = readFileSync(openStopChecksPath(ATTEMPT));
    expect(keepOpenStopChecks(ATTEMPT, OPEN, "went-ahead")).toBeNull();
    expect(readFileSync(openStopChecksPath(ATTEMPT)).equals(bytes)).toBe(true);
    expect(readOpenStopChecks(ATTEMPT)).toEqual({ ok: true, value: OPEN });
    expect(readOpenStopChecks(attemptDigest("b"))).toEqual({ ok: true, value: [] });
    expect(keepOpenStopChecks(ATTEMPT, [], "went-ahead")).toBeNull();
    expect(existsSync(openStopChecksPath(ATTEMPT))).toBe(false);
  });

  it("counts each stop that held the agent, and keeps the count once nothing is open", () => {
    expect(keepOpenStopChecks(ATTEMPT, OPEN, "held")).toBeNull();
    expect(keepOpenStopChecks(ATTEMPT, OPEN, "held")).toBeNull();
    expect(readKeptStopChecks(ATTEMPT)).toEqual({ ok: true, value: { open: OPEN, holds: 2 } });
    expect(keepOpenStopChecks(ATTEMPT, [], "went-ahead")).toBeNull();
    expect(readKeptStopChecks(ATTEMPT)).toEqual({ ok: true, value: { open: [], holds: 2 } });
    expect(readKeptStopChecks(attemptDigest("b"))).toEqual({ ok: true, value: { open: [], holds: 0 } });
  });

  it("replaces a damaged record with what the stop left, its count begun again", () => {
    keepOpenStopChecks(ATTEMPT, OPEN, "held");
    writeFileSync(openStopChecksPath(ATTEMPT), "{");
    expect(keepOpenStopChecks(ATTEMPT, OPEN, "held")).toBeNull();
    expect(readKeptStopChecks(ATTEMPT)).toEqual({ ok: true, value: { open: OPEN, holds: 1 } });
  });

  it("returns an unreadable, damaged or foreign record as a failure naming its file, never as nothing open", () => {
    const path = openStopChecksPath(ATTEMPT);
    expect(keepOpenStopChecks(attemptDigest("b"), OPEN, "went-ahead")).toBeNull();
    const foreign = readFileSync(openStopChecksPath(attemptDigest("b")), "utf8");
    for (const [text, cause] of [["{ not json", "is not JSON"], [foreign, "another attempt's"]] as const) {
      writeFileSync(path, text);
      expect(readOpenStopChecks(ATTEMPT)).toEqual({ ok: false, error: expect.stringMatching(new RegExp(`^${path}.*${cause}`)) });
    }
    rmSync(path);
    symlinkSync(path, path);
    expect(readOpenStopChecks(ATTEMPT)).toEqual({ ok: false, error: expect.stringMatching(new RegExp(`^${path}: .*ELOOP`)) });
  });

  it("returns why a record could not be written or dropped", () => {
    const path = openStopChecksPath(ATTEMPT);
    mkdirSync(path, { recursive: true });
    expect(keepOpenStopChecks(ATTEMPT, OPEN, "went-ahead")).toContain(path);
    expect(keepOpenStopChecks(ATTEMPT, [], "went-ahead")).toContain(path);
  });
});

describe("a record check that ran again after the stop", () => {
  const SETTLED = semanticAttemptReceipt("T1", 1, []);
  const DIGEST = SETTLED.authorityDigest;
  const graph = graphFixture([
    { ...taskFixture(task("T1", 1, ["src/a.ts"])), implementation_attempt_history: [SETTLED] },
    taskFixture(task("T2", 1, ["src/b.ts"])),
  ]);
  const open = () => readOpenStopChecks(DIGEST);

  it("holds no agent, so it leaves the count of holds as it was", () => {
    keepOpenStopChecks(DIGEST, OPEN, "held");
    expect(restateOpenStopCheck(graph, "T1", "mutation", { kind: "passed" })).toBeNull();
    expect(readKeptStopChecks(DIGEST)).toEqual({ ok: true, value: { open: [OPEN[0]], holds: 1 } });
  });

  it("restates its own entry of the latest attempt, then closes it", () => {
    keepOpenStopChecks(DIGEST, OPEN, "went-ahead");
    expect(restateOpenStopCheck(graph, "T1", "mutation", { kind: "undecided", reason: "the baseline is red" })).toBeNull();
    expect(open()).toEqual({ ok: true, value: [OPEN[0], { check: "mutation", standing: undecided("the baseline is red") }] });
    expect(restateOpenStopCheck(graph, "T1", "mutation", { kind: "passed" })).toBeNull();
    expect(open()).toEqual({ ok: true, value: [OPEN[0]] });
  });

  it("opens nothing the stop had answered, and writes nothing then", () => {
    keepOpenStopChecks(DIGEST, OPEN, "went-ahead");
    const written = statSync(openStopChecksPath(DIGEST)).ino;
    expect(restateOpenStopCheck(graph, "T1", "owner", { kind: "undecided", reason: "x" })).toBeNull();
    expect(open()).toEqual({ ok: true, value: OPEN });
    expect(statSync(openStopChecksPath(DIGEST)).ino).toBe(written);
  });

  it("has nothing to update for a Task never attempted or not in the TaskGraph", () => {
    for (const taskId of ["T2", "T9"]) expect(restateOpenStopCheck(graph, taskId, "mutation", { kind: "passed" })).toBeNull();
    expect(existsSync(dirname(openStopChecksPath(DIGEST)))).toBe(false);
  });

  it("keeps the entry of an isolated attempt that was never installed, and says what the run read instead", () => {
    keepOpenStopChecks(DIGEST, OPEN, "went-ahead");
    const isolated = { ...graph, verification_manifest: frozenDocument({ attemptWorktrees: { use: "on", ignoredFiles: [] } }) };
    expect(restateOpenStopCheck(isolated, "T1", "mutation", { kind: "passed" }))
      .toBe("Status may still show the earlier result: this run read the main tree, and the files of T1's last attempt were never installed there\n");
    expect(restateOpenStopCheck(isolated, "T1", "owner", { kind: "passed" })).toBeNull();
    expect(open()).toEqual({ ok: true, value: OPEN });
  });

  it("says in one line that status may be out of date when the record cannot be read", () => {
    keepOpenStopChecks(DIGEST, OPEN, "went-ahead");
    writeFileSync(openStopChecksPath(DIGEST), "{");
    expect(restateOpenStopCheck(graph, "T1", "mutation", { kind: "passed" }))
      .toMatch(/^Status may still show the earlier result: .* is not JSON: .*\n$/);
  });
});
