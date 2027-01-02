/**
 * Pi child stop-check receipt (loom#624): grant-derived HMAC key, receipt
 * signing/verification, record parsing, child minting with before/after tree
 * and ledger drift checks, and parent verification that skips re-running the
 * test runners unless the receipt is missing, invalid, or drifted.
 */

import fc from "fast-check";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPiChildHold, type PiChildHoldPorts } from "../../../pi/child-hold";
import {
  CHILD_STOP_RECEIPT_VERSION,
  childStopKey,
  childStopPath,
  keepChildStop,
  ledgerDigestOf,
  parseChildStop,
  readChildStop,
  signChildStopReceipt,
  stopCheckReportPaths,
  verifyChildStopReceipt,
  type ChildStop,
  type ChildStopCheckReceipt,
  type ChildStopReceiptExpectation,
  type ReceiptMac,
} from "../../../pi/child-stop-record";
import { createPiChildWriteGrants, type ActiveChildWriteGrant } from "../../../pi/child-write-grant";
import { piEpochEvidence } from "../../../pi/evidence-recorder";
import { settleImplementationStopChecks } from "../../../pi/subagent-stop";
import {
  consumePiWriteGrant,
  deriveStopReceiptKey,
  injectPiWriteGrant,
  issuePiWriteGrant,
  type StopReceiptKey,
} from "../../../pi/write-grant";
import { NO_HOLDS } from "../../src/core/open-stop-checks";
import { parseArtifactDigest, type ArtifactDigest } from "../../src/core/orchestration-contract";
import { success } from "../../src/core/orchestration-contract/identity";
import type { LedgerObservation } from "../../src/core/red-then-green-types";
import { freezeVerificationManifest } from "../../src/core/verification-manifest";
import { type StopCheckShellPorts } from "../../src/handlers/subagent-stop/acceptance-stop-check";
import { epochOf, fsSessionRegistry, type SessionTaskGraphPointerBinding } from "../../src/machine";
import type { TaskGraph } from "../../src/types";
import {
  parseCanonicalRepositoryRoot,
  type CanonicalRepositoryRoot,
  type WorkspaceDigestObservation,
  type WorkspaceDigestResult,
} from "../../src/utils/workspace-digest";
import { attemptDigest, attemptRootAt } from "../fixtures/attempt-code-root";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { contract, frozenPaths, surface, task } from "../fixtures/contract-status-fixtures";
import { heldReservation, holding } from "../fixtures/graph-agents";
import { i6RunnerManifest } from "../fixtures/i6-runner-manifest";
import { agentIdOf, IMPLEMENTER_TYPE, sessionIdOf } from "../fixtures/machine-identities";
import { i6Graph, OWED_ERA, requiredTask } from "../fixtures/red-then-green-status-fixtures";
import { recordingStopCheckPorts } from "../fixtures/stop-check-runners";

const TOKEN_A = "a".repeat(64);
const TOKEN_B = "b".repeat(64);
const KEY_A = (() => {
  const key = deriveStopReceiptKey(TOKEN_A);
  if (key === null) throw new Error("expected valid key");
  return key;
})();
const KEY_B = (() => {
  const key = deriveStopReceiptKey(TOKEN_B);
  if (key === null) throw new Error("expected valid key");
  return key;
})();

const digestOf = (hexDigit: string): ArtifactDigest => {
  const parsed = parseArtifactDigest(hexDigit.repeat(64));
  if (!parsed.ok) throw new Error("digest fixture");
  return parsed.value;
};

const ATTEMPT_1 = attemptDigest("1");
const ATTEMPT_2 = attemptDigest("2");
const MANIFEST_1 = digestOf("3");
const MANIFEST_2 = digestOf("4");
const WORKSPACE_1 = digestOf("5");
const WORKSPACE_2 = digestOf("6");
const LEDGER_1 = digestOf("7");
const LEDGER_2 = digestOf("8");

const EXPECTATION: ChildStopReceiptExpectation = Object.freeze({
  taskId: "T1",
  attempt: ATTEMPT_1,
  manifestDigest: MANIFEST_1,
  workspaceDigest: WORKSPACE_1,
  ledgerDigest: LEDGER_1,
});

const savedSubagentDir = process.env.LOOM_SUBAGENT_DIR;
let root: CanonicalRepositoryRoot;

beforeEach(() => {
  const parsed = parseCanonicalRepositoryRoot(canonicalTempDir("loom-pi-stop-receipt-"));
  if (!parsed.ok) throw new Error("root fixture");
  root = parsed.value;
  process.env.LOOM_SUBAGENT_DIR = join(root, "subagents");
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedSubagentDir === undefined) delete process.env.LOOM_SUBAGENT_DIR;
  else process.env.LOOM_SUBAGENT_DIR = savedSubagentDir;
  rmSync(root, { recursive: true, force: true });
});

describe("deriveStopReceiptKey and grant consumption", () => {
  it("derives a deterministic 64-hex key distinct from the raw token and rejects malformed tokens", () => {
    expect(KEY_A).toMatch(/^[0-9a-f]{64}$/);
    expect(KEY_A).not.toBe(TOKEN_A);
    expect(deriveStopReceiptKey(TOKEN_A)).toBe(KEY_A);
    expect(KEY_B).not.toBe(KEY_A);
    for (const bad of ["", "a".repeat(63), "a".repeat(65), "A".repeat(64), "g".repeat(64), `${TOKEN_A}\n`]) {
      expect(deriveStopReceiptKey(bad), bad).toBeNull();
    }
  });

  it("exposes the derived stopReceiptKey on ConsumedWriteGrant", () => {
    const graphPath = join(root, ".pi/state/active_task_graph.json");
    mkdirSync(dirname(graphPath), { recursive: true });
    writeFileSync(graphPath, "{}");
    const issued = issuePiWriteGrant({ agent: "code-implementer-agent", taskId: "T1", cwd: root, taskGraphPath: graphPath });
    const consumed = consumePiWriteGrant(injectPiWriteGrant("Task ID: T1", issued), root, "code-implementer-agent");
    expect(consumed?.stopReceiptKey).toBe(deriveStopReceiptKey(issued.token));
    expect(consumed?.stopReceiptKey).not.toBe(issued.token);
  });
});

describe("stopCheckReportPaths and ledgerDigestOf", () => {
  it("returns sorted deduplicated report paths across acceptance, affected, and toolchain runners", () => {
    const emptyGraph = { current_phase: "execute", phase_artifacts: {}, skipped_phases: [], spec_file: null, plan_file: null, tasks: [], wave_gates: {} } as TaskGraph;
    expect(stopCheckReportPaths(emptyGraph)).toEqual([]);

    const manifest = freezeVerificationManifest(new TextEncoder().encode(JSON.stringify({
      schemaVersion: 2,
      kind: "loom-verification-manifest",
      checks: [],
      acceptanceRunner: { executable: "vitest", args: ["run", "{files}"], cwd: ".", timeoutMs: 60_000, report: { kind: "required-file", path: ".loom/completion-reports/b-acc.xml" } },
      affectedRunner: { executable: "vitest", args: ["related", "{files}"], cwd: ".", timeoutMs: 60_000, report: { kind: "required-file", path: ".loom/completion-reports/a-aff.xml" } },
      toolchains: [{
        directory: "web",
        testFileSuffixes: [".test.ts"],
        affectedRunner: { executable: "vitest", args: ["related", "{files}"], cwd: "web", timeoutMs: 60_000, report: { kind: "required-file", path: ".loom/completion-reports/c-web.xml" } },
      }],
    })));
    if (!manifest.ok) throw new Error(manifest.error.errors.join("; "));
    expect(stopCheckReportPaths({ ...emptyGraph, verification_manifest: manifest.value })).toEqual([
      ".loom/completion-reports/a-aff.xml",
      ".loom/completion-reports/b-acc.xml",
      ".loom/completion-reports/c-web.xml",
    ]);
  });

  it("digests readable epochs deterministically and returns null for unreadable epochs", () => {
    const empty: LedgerObservation = { kind: "read", events: [] };
    const oneWrite: LedgerObservation = { kind: "read", events: [{ kind: "FileWrite", path: "/repo/a.ts", via: "tool" }] };
    const unreadable: LedgerObservation = { kind: "unreadable", reason: "ENOENT" };
    const d1 = ledgerDigestOf(empty);
    const d2 = ledgerDigestOf(oneWrite);
    expect(d1).toMatch(/^[0-9a-f]{64}$/);
    expect(d2).toMatch(/^[0-9a-f]{64}$/);
    expect(d1).not.toBe(d2);
    expect(ledgerDigestOf(empty)).toBe(d1);
    expect(ledgerDigestOf(unreadable)).toBeNull();
  });
});

describe("signChildStopReceipt and verifyChildStopReceipt", () => {
  const signed = (reportLine: string | null = "stop checks: every check passes", manifestDigest: ArtifactDigest | null = MANIFEST_1) =>
    signChildStopReceipt(KEY_A, { ...EXPECTATION, manifestDigest, reportLine });

  it("verifies a matching receipt with non-null or null reportLine and manifestDigest", () => {
    expect(verifyChildStopReceipt(KEY_A, signed("ok"), EXPECTATION)).toEqual({ kind: "verified", reportLine: "ok" });
    expect(verifyChildStopReceipt(KEY_A, signed(null, null), { ...EXPECTATION, manifestDigest: null })).toEqual({ kind: "verified", reportLine: null });
  });

  it("rejects wrong key, tampered MAC, tampered reportLine, and every mismatched binding field", () => {
    const valid = signed("passes");
    expect(verifyChildStopReceipt(KEY_B, valid, EXPECTATION)).toEqual({ kind: "rejected", reason: "receipt MAC mismatch" });
    expect(verifyChildStopReceipt(KEY_A, { ...valid, mac: "0".repeat(64) as ReceiptMac }, EXPECTATION)).toEqual({ kind: "rejected", reason: "receipt MAC mismatch" });
    expect(verifyChildStopReceipt(KEY_A, { ...valid, reportLine: "forged" }, EXPECTATION)).toEqual({ kind: "rejected", reason: "receipt MAC mismatch" });
    expect(verifyChildStopReceipt(KEY_A, valid, { ...EXPECTATION, taskId: "T2" })).toEqual({ kind: "rejected", reason: "receipt Task T1 does not match T2" });
    expect(verifyChildStopReceipt(KEY_A, valid, { ...EXPECTATION, attempt: ATTEMPT_2 })).toEqual({ kind: "rejected", reason: "receipt attempt authority does not match" });
    expect(verifyChildStopReceipt(KEY_A, valid, { ...EXPECTATION, manifestDigest: MANIFEST_2 })).toEqual({ kind: "rejected", reason: "verification manifest changed since child stop check" });
    expect(verifyChildStopReceipt(KEY_A, valid, { ...EXPECTATION, workspaceDigest: WORKSPACE_2 })).toEqual({ kind: "rejected", reason: "workspace digest drifted since child stop check" });
    expect(verifyChildStopReceipt(KEY_A, valid, { ...EXPECTATION, ledgerDigest: LEDGER_2 })).toEqual({ kind: "rejected", reason: "child ledger changed since child stop check" });
  });

  it("rejects tampering any bound receipt field even when expected matches the forged value", () => {
    const valid = signed("passes");
    const tamperedCases: readonly [string, ChildStopCheckReceipt, ChildStopReceiptExpectation][] = [
      ["version", { ...valid, version: 2 as unknown as typeof CHILD_STOP_RECEIPT_VERSION }, EXPECTATION],
      ["taskId", { ...valid, taskId: "T2" }, { ...EXPECTATION, taskId: "T2" }],
      ["attempt", { ...valid, attempt: ATTEMPT_2 }, { ...EXPECTATION, attempt: ATTEMPT_2 }],
      ["manifestDigest", { ...valid, manifestDigest: MANIFEST_2 }, { ...EXPECTATION, manifestDigest: MANIFEST_2 }],
      ["workspaceDigest", { ...valid, workspaceDigest: WORKSPACE_2 }, { ...EXPECTATION, workspaceDigest: WORKSPACE_2 }],
      ["ledgerDigest", { ...valid, ledgerDigest: LEDGER_2 }, { ...EXPECTATION, ledgerDigest: LEDGER_2 }],
    ];
    for (const [label, forgedReceipt, matchingExpectation] of tamperedCases) {
      expect(verifyChildStopReceipt(KEY_A, forgedReceipt, matchingExpectation), label).toEqual({ kind: "rejected", reason: "receipt MAC mismatch" });
    }
  });

  it("rejects malformed, short, uppercase, and trailing-garbage receipt MACs without throwing", () => {
    const valid = signed("passes");
    for (const badMac of ["", "abcd", "z".repeat(64), `${valid.mac}zz`, valid.mac.toUpperCase()]) {
      expect(verifyChildStopReceipt(KEY_A, { ...valid, mac: badMac as ReceiptMac }, EXPECTATION), badMac)
        .toEqual({ kind: "rejected", reason: "receipt MAC mismatch" });
    }
  });

  it("rejects any altered reportLine without re-signing (property)", () => {
    fc.assert(fc.property(fc.option(fc.string(), { nil: null }), fc.option(fc.string(), { nil: null }), (original, altered) => {
      fc.pre(original !== altered);
      const receipt = signed(original);
      expect(verifyChildStopReceipt(KEY_A, { ...receipt, reportLine: altered }, EXPECTATION)).toEqual({ kind: "rejected", reason: "receipt MAC mismatch" });
    }));
  });
});

describe("parseChildStop with receipt", () => {
  const KEY = childStopKey(sessionIdOf("p"), agentIdOf("pi-grant-0123456789abcdef"));
  const validReceipt = signChildStopReceipt(KEY_A, { ...EXPECTATION, reportLine: "all good" });

  it("roundtrips a judged stop with a valid signed receipt", () => {
    expect(keepChildStop(KEY, { kind: "judged", holds: NO_HOLDS, receipt: validReceipt })).toBeNull();
    expect(readChildStop(KEY)).toEqual({ kind: "judged", holds: 0, receipt: validReceipt });
  });

  it.each<[string, unknown, RegExp]>([
    ["non-object receipt", { kind: "judged", holds: 0, receipt: "bad" }, /receipt must be an object/],
    ["extra receipt key", { kind: "judged", holds: 0, receipt: { ...validReceipt, extra: 1 } }, /unknown key\(s\)/],
    ["missing receipt key", { kind: "judged", holds: 0, receipt: { version: 1, taskId: "T1" } }, /lacks /],
    ["wrong version", { kind: "judged", holds: 0, receipt: { ...validReceipt, version: 2 } }, /version must be 1/],
    ["empty taskId", { kind: "judged", holds: 0, receipt: { ...validReceipt, taskId: "   " } }, /taskId must be a non-empty string/],
    ["bad attempt", { kind: "judged", holds: 0, receipt: { ...validReceipt, attempt: "short" } }, /attempt/],
    ["bad manifestDigest", { kind: "judged", holds: 0, receipt: { ...validReceipt, manifestDigest: "not-hex" } }, /manifestDigest is invalid/],
    ["bad workspaceDigest", { kind: "judged", holds: 0, receipt: { ...validReceipt, workspaceDigest: "not-hex" } }, /workspaceDigest is invalid/],
    ["bad ledgerDigest", { kind: "judged", holds: 0, receipt: { ...validReceipt, ledgerDigest: "not-hex" } }, /ledgerDigest is invalid/],
    ["bad reportLine", { kind: "judged", holds: 0, receipt: { ...validReceipt, reportLine: 42 } }, /reportLine must be a string or null/],
    ["bad mac", { kind: "judged", holds: 0, receipt: { ...validReceipt, mac: "ABCDEF" } }, /mac must be 64 lowercase hex/],
    ["receipt on held", { kind: "held", holds: 1, receipt: validReceipt }, /unknown key\(s\)/],
    ["receipt on undecided", { kind: "undecided", holds: 0, reason: "cap", receipt: validReceipt }, /unknown key\(s\)/],
  ])("rejects %s", (_label, raw, pattern) => {
    const pureParsed = parseChildStop(raw);
    expect(pureParsed.ok).toBe(false);
    if (!pureParsed.ok) expect(pureParsed.error).toMatch(pattern);
    mkdirSync(dirname(childStopPath(KEY)), { recursive: true });
    writeFileSync(childStopPath(KEY), JSON.stringify(raw));
    const parsed = readChildStop(KEY);
    expect(parsed.kind).toBe("unreadable");
    if (parsed.kind === "unreadable") expect(parsed.reason).toMatch(pattern);
  });
});

describe("createPiChildHold receipt minting", () => {
  const PARENT = sessionIdOf("receipt-parent");
  const CHILD = sessionIdOf("receipt-child");
  const GRANT_AGENT = agentIdOf("pi-grant-fedcba9876543210");
  const KEY = childStopKey(PARENT, GRANT_AGENT);
  const POINTER = { directory: "/state", pointerName: "p", registryName: "r", target: "/graph.json" } as unknown as SessionTaskGraphPointerBinding;
  const TASK_FILES = ["src/one.test.ts", "src/one.ts"];
  const HELD = heldReservation("T1", "2026-12-28T00:00:00.000Z", {
    reservationId: "first", dirtySetBaseline: [], taskScopeBaseline: TASK_FILES.map((artifact) => ({ artifact, snapshot: { kind: "missing" as const } })),
  });
  const ATTEMPT = HELD.active_implementation_attempt!.authorityDigest;
  const MANIFEST = i6RunnerManifest();

  const graphPath = (): string => join(root, ".pi/state/active_task_graph.json");

  const okDigest = (digest: ArtifactDigest): WorkspaceDigestResult<WorkspaceDigestObservation> =>
    success({ repositoryRoot: root, digest, pathCount: 2, observedPaths: [] });

  const junitPass = new TextEncoder().encode(
    `<testsuites><testsuite name="s" tests="1"><testcase classname="src/one.test.ts" name="ok"/></testsuite></testsuites>`);
  const junitFail = new TextEncoder().encode(
    `<testsuites><testsuite name="s" tests="1"><testcase classname="src/one.test.ts" name="ok"><failure type="AssertionError"/></testcase></testsuite></testsuites>`);

  function setupTaskGraph(): void {
    mkdirSync(dirname(graphPath()), { recursive: true });
    writeFileSync(graphPath(), JSON.stringify({
      ...holding(i6Graph([requiredTask("T1", OWED_ERA, TASK_FILES)]), "T1", HELD),
      verification_manifest: MANIFEST,
      spec_trace_version: 2,
    }));
    fsSessionRegistry.appendEvidence(PARENT, epochOf(GRANT_AGENT, IMPLEMENTER_TYPE), [
      { kind: "FileWrite", path: join(root, "src/one.ts"), via: "tool" },
    ]);
  }

  function makeChild(options: {
    stopReceiptKey?: StopReceiptKey;
    failing?: boolean;
    digests?: readonly WorkspaceDigestResult<WorkspaceDigestObservation>[];
    onRunCheck?: () => void;
    shell?: Partial<StopCheckShellPorts>;
    ports?: Partial<PiChildHoldPorts>;
  } = {}) {
    setupTaskGraph();
    const grants = createPiChildWriteGrants();
    const grant: ActiveChildWriteGrant = {
      kind: "active",
      agentId: GRANT_AGENT,
      pointerBinding: POINTER,
      evidenceLedger: { sessionId: PARENT, agentType: IMPLEMENTER_TYPE },
      work: { kind: "task", taskId: "T1", taskGraphPath: graphPath() },
      ...(options.stopReceiptKey === undefined ? {} : { stopReceiptKey: options.stopReceiptKey }),
    };
    grants.active.set(CHILD, grant);
    let call = 0;
    const digestQueue = options.digests ?? [okDigest(WORKSPACE_1), okDigest(WORKSPACE_1)];
    const receivedOptions: (readonly string[] | undefined)[] = [];
    const notes: string[] = [];
    const { ports: baseShell } = recordingStopCheckPorts({
      root,
      report: () => {
        options.onRunCheck?.();
        return options.failing ? junitFail : junitPass;
      },
    });
    const hold = createPiChildHold(grants, {
      stopChecks: () => ({ ...baseShell, ...options.shell }),
      taskMutation: () => { throw new Error("not owed"); },
      taskOwnerCheck: () => { throw new Error("not owed"); },
      lint: () => success({ kind: "clean" }),
      observeWorkspaceDigest: (_startPath, opts) => {
        receivedOptions.push(opts?.completionReportPaths);
        return digestQueue[Math.min(call++, digestQueue.length - 1)]!;
      },
      onTermination: () => () => undefined,
      note: (line) => notes.push(line),
      ...options.ports,
    });
    const ctx = { sessionManager: { getSessionId: () => CHILD, getEntries: () => [] } };
    hold.observeAgentStart(ctx);
    const settle = () => hold.beforeSettle({ type: "agent_before_settle", entries: [], continue: false, outcome: "completed" } as never, ctx);
    return { settle, receivedOptions, notes };
  }

  it("mints a verifiable signed receipt on a clean pass and excludes manifest stop-check report paths", async () => {
    const run = makeChild({ stopReceiptKey: KEY_A });
    expect(await run.settle()).toBeUndefined();
    const record = readChildStop(KEY);
    expect(record.kind).toBe("judged");
    if (record.kind !== "judged" || record.receipt === undefined) throw new Error("expected receipt");
    expect(record.receipt.version).toBe(CHILD_STOP_RECEIPT_VERSION);
    const ledger = piEpochEvidence(PARENT, GRANT_AGENT, IMPLEMENTER_TYPE);
    const verified = verifyChildStopReceipt(KEY_A, record.receipt, {
      taskId: "T1",
      attempt: ATTEMPT,
      manifestDigest: MANIFEST.manifestDigest,
      workspaceDigest: WORKSPACE_1,
      ledgerDigest: ledgerDigestOf(ledger)!,
    });
    expect(verified).toEqual({
      kind: "verified",
      reportLine: "stop checks: every acceptance, affected-test, Task mutation, Task owner and lint check that ran for T1 passes",
    });
    expect(run.receivedOptions).toEqual([[".loom/completion-reports/affected.junit.xml"], [".loom/completion-reports/affected.junit.xml"]]);
  });

  it("omits receipt and notes the cause when workspace digest drifts during the check", async () => {
    const run = makeChild({ stopReceiptKey: KEY_A, digests: [okDigest(WORKSPACE_1), okDigest(WORKSPACE_2)] });
    expect(await run.settle()).toBeUndefined();
    expect(readChildStop(KEY)).toEqual({ kind: "judged", holds: 0 });
    expect(run.notes).toContainEqual(expect.stringContaining("workspace digest drifted during stop check"));
  });

  it("omits receipt and notes the cause when child ledger gains a write during the check", async () => {
    const run = makeChild({
      stopReceiptKey: KEY_A,
      onRunCheck: () => {
        fsSessionRegistry.appendEvidence(PARENT, epochOf(GRANT_AGENT, IMPLEMENTER_TYPE), [
          { kind: "FileWrite", path: join(root, "src/extra.ts"), via: "tool" },
        ]);
      },
    });
    expect(await run.settle()).toBeUndefined();
    expect(readChildStop(KEY)).toEqual({ kind: "judged", holds: 0 });
    expect(run.notes).toContainEqual(expect.stringContaining("child ledger changed during stop check"));
  });

  it("omits receipt and notes the cause when observeWorkspaceDigest fails before or after the check", async () => {
    const digestErr: WorkspaceDigestResult<WorkspaceDigestObservation> = {
      ok: false, error: { kind: "git-command-failed", operation: "list-paths", message: "git down" },
    };
    for (const [digests, expectedNote] of [
      [[digestErr], /omitted before checks: workspace digest unavailable/],
      [[okDigest(WORKSPACE_1), digestErr], /omitted after checks: workspace digest unavailable/],
    ] as const) {
      const run = makeChild({ stopReceiptKey: KEY_A, digests });
      expect(await run.settle()).toBeUndefined();
      expect(readChildStop(KEY)).toEqual({ kind: "judged", holds: 0 });
      expect(run.notes).toContainEqual(expect.stringMatching(expectedNote));
    }
  });

  it("omits receipt and notes the cause when the manifest changes or the graph becomes unreadable during the check", async () => {
    const manifest2 = freezeVerificationManifest(new TextEncoder().encode(JSON.stringify({
      schemaVersion: 2, kind: "loom-verification-manifest", checks: [],
      affectedRunner: { executable: "vitest", args: ["related", "{files}"], cwd: ".", timeoutMs: 45_000, report: { kind: "required-file", path: ".loom/completion-reports/affected.junit.xml" } },
    })));
    if (!manifest2.ok) throw new Error(manifest2.error.errors.join("; "));
    const changedManifest = makeChild({
      stopReceiptKey: KEY_A,
      onRunCheck: () => {
        writeFileSync(graphPath(), JSON.stringify({
          ...holding(i6Graph([requiredTask("T1", OWED_ERA, TASK_FILES)]), "T1", HELD),
          verification_manifest: manifest2.value,
          spec_trace_version: 2,
        }));
      },
    });
    expect(await changedManifest.settle()).toBeUndefined();
    expect(readChildStop(KEY)).toEqual({ kind: "judged", holds: 0 });
    expect(changedManifest.notes).toContainEqual(expect.stringContaining("verification manifest changed during stop check"));

    const brokenAfter = makeChild({
      stopReceiptKey: KEY_A,
      onRunCheck: () => writeFileSync(graphPath(), "{"),
    });
    expect(await brokenAfter.settle()).toBeUndefined();
    expect(readChildStop(KEY)).toEqual({ kind: "judged", holds: 0 });
    expect(brokenAfter.notes).toContainEqual(expect.stringMatching(/omitted after checks: task graph unreadable/));
  });

  it("mints a receipt for an informed note with zero unanswered checks and preserves its reportLine", async () => {
    const run = makeChild({
      stopReceiptKey: KEY_A,
      shell: { acquireRunner: () => ({ kind: "acquired", release: () => "lock warning" }) },
    });
    expect(await run.settle()).toBeUndefined();
    const record = readChildStop(KEY);
    expect(record.kind).toBe("judged");
    if (record.kind !== "judged" || record.receipt === undefined) throw new Error("expected receipt");
    expect(record.receipt.reportLine).toContain("lock warning");
  });

  it("omits receipt when the check holds the child or is undecided", async () => {
    const held = makeChild({ stopReceiptKey: KEY_A, failing: true });
    expect(await held.settle()).toBeDefined();
    expect(readChildStop(KEY)).toEqual({ kind: "held", holds: 1 });

    const lockHeld = makeChild({
      stopReceiptKey: KEY_A,
      shell: { acquireRunner: () => ({ kind: "held", reason: "busy" }) },
    });
    expect(await lockHeld.settle()).toBeUndefined();
    expect(readChildStop(KEY)).toMatchObject({ kind: "undecided", holds: 0 });
  });
});

describe("settleImplementationStopChecks (parent receipt verification)", () => {
  const SURFACE = surface("payload");
  const REPORT = ".loom/completion-reports/acceptance.junit.xml";
  const NAME = "AS-001: one valid call wins";
  const failingReport = new TextEncoder().encode(
    `<testsuites><testsuite name="s" tests="1"><testcase classname="${SURFACE.acceptance}" name="${NAME}">` +
    `<failure type="AssertionError"/></testcase></testsuite></testsuites>`);

  const manifest = (() => {
    const parsed = freezeVerificationManifest(new TextEncoder().encode(JSON.stringify({
      schemaVersion: 2, kind: "loom-verification-manifest", checks: [],
      acceptanceRunner: { executable: "vitest", args: ["run", "{files}"], cwd: ".", timeoutMs: 60_000, report: { kind: "required-file", path: REPORT } },
    })));
    if (!parsed.ok) throw new Error(parsed.error.errors.join("; "));
    return parsed.value;
  })();

  const testGraph = (): TaskGraph => ({
    current_phase: "execute", phase_artifacts: {}, skipped_phases: [], spec_file: null, plan_file: "plan.md", wave_gates: {},
    tasks: [task("T1", 1, [SURFACE.types, SURFACE.acceptance]), task("T2", 2, ["src/payload.ts"], ["AS-001"])],
    acceptance_contracts: [contract({
      id: "CT-1", surface: SURFACE, anchors: ["AS-001"],
      freeze: { state: "frozen", wave: 1, paths: frozenPaths(SURFACE, "a"), roster: [{ file: SURFACE.acceptance, name: NAME, anchors: ["AS-001"] }] as never },
    })],
    verification_manifest: manifest,
  });

  const NO_WRITES: LedgerObservation = { kind: "read", events: [] };
  const NO_WRITES_DIGEST = ledgerDigestOf(NO_WRITES)!;
  const ENDED = { taskId: "T2", attempt: ATTEMPT_1 } as const;
  const okDigest = (digest: ArtifactDigest): WorkspaceDigestResult<WorkspaceDigestObservation> =>
    success({ repositoryRoot: root, digest, pathCount: 1, observedPaths: [] });

  const validReceipt = (reportLine: string | null = "stop checks: every check passes"): ChildStopCheckReceipt =>
    signChildStopReceipt(KEY_A, {
      taskId: "T2",
      attempt: ATTEMPT_1,
      manifestDigest: manifest.manifestDigest,
      workspaceDigest: WORKSPACE_1,
      ledgerDigest: NO_WRITES_DIGEST,
      reportLine,
    });

  it("skips re-running stop checks when a valid receipt matches live workspace, manifest, and ledger digests", async () => {
    const { ports, launches } = recordingStopCheckPorts({ root, report: () => failingReport });
    const lines: string[] = [];
    const rejections: string[] = [];
    const digestCalls: [string, readonly string[] | undefined][] = [];
    const note = await settleImplementationStopChecks({
      manager: { load: testGraph, getPath: () => join(root, ".pi/state/active_task_graph.json") },
      ended: ENDED,
      ledger: NO_WRITES,
      codeRoot: attemptRootAt(root),
      childStop: { kind: "judged", holds: NO_HOLDS, receipt: validReceipt("stop checks: T2 passed") },
      grantToken: TOKEN_A,
      ports,
      notifyOperator: (line) => lines.push(line),
      logRejection: (line) => rejections.push(line),
      observeDigest: (startPath, options) => {
        digestCalls.push([startPath, options?.completionReportPaths]);
        return okDigest(WORKSPACE_1);
      },
    });
    expect(launches).toHaveLength(0);
    expect(note).toEqual({ taskId: "T2", message: "stop checks: T2 passed" });
    expect(lines).toEqual(["stop checks: T2 passed"]);
    expect(rejections).toEqual([]);
    expect(digestCalls).toEqual([[attemptRootAt(root), [REPORT]]]);
  });

  it("skips re-running and returns null without notifying when verified receipt has null reportLine", async () => {
    const { ports, launches } = recordingStopCheckPorts({ root, report: () => failingReport });
    const lines: string[] = [];
    const note = await settleImplementationStopChecks({
      manager: { load: testGraph, getPath: () => join(root, ".pi/state/active_task_graph.json") },
      ended: ENDED,
      ledger: NO_WRITES,
      codeRoot: attemptRootAt(root),
      childStop: { kind: "judged", holds: NO_HOLDS, receipt: validReceipt(null) },
      grantToken: TOKEN_A,
      ports,
      notifyOperator: (line) => lines.push(line),
      logRejection: () => undefined,
      observeDigest: () => okDigest(WORKSPACE_1),
    });
    expect(launches).toHaveLength(0);
    expect(note).toBeNull();
    expect(lines).toEqual([]);
  });

  const alternateManifest = (() => {
    const parsed = freezeVerificationManifest(new TextEncoder().encode(JSON.stringify({
      schemaVersion: 2, kind: "loom-verification-manifest", checks: [],
      acceptanceRunner: { executable: "vitest", args: ["run", "{files}"], cwd: ".", timeoutMs: 45_000, report: { kind: "required-file", path: REPORT } },
    })));
    if (!parsed.ok) throw new Error(parsed.error.errors.join("; "));
    return parsed.value;
  })();

  it.each<[string, {
    grantToken?: string;
    ledger?: LedgerObservation;
    childStop?: ChildStop | null;
    digest?: WorkspaceDigestResult<WorkspaceDigestObservation>;
    graph?: () => TaskGraph;
    ended?: { taskId: string; attempt: typeof ATTEMPT_1 };
    expectedRejection: RegExp | null;
    expectedRuns?: number;
  }]>([
    ["workspace digest drifted", { grantToken: TOKEN_A, digest: okDigest(WORKSPACE_2), expectedRejection: /workspace digest drifted/ }],
    ["ledger changed", { grantToken: TOKEN_A, ledger: { kind: "read", events: [{ kind: "FileWrite", path: "/x", via: "tool" }] }, expectedRejection: /child ledger changed/ }],
    ["unreadable ledger epoch", { grantToken: TOKEN_A, ledger: { kind: "unreadable", reason: "ENOENT" }, expectedRejection: /child ledger epoch unreadable/ }],
    ["wrong grant token (MAC mismatch)", { grantToken: TOKEN_B, expectedRejection: /receipt MAC mismatch/ }],
    ["missing grant token", { grantToken: undefined, expectedRejection: /grant token unavailable/ }],
    ["malformed grant token", { grantToken: "not-hex", expectedRejection: /grant token unavailable/ }],
    ["digest observation failed", { grantToken: TOKEN_A, digest: { ok: false, error: { kind: "workspace-file-drift", path: "a.ts" } }, expectedRejection: /workspace digest unavailable/ }],
    ["manifest changed", { grantToken: TOKEN_A, graph: () => ({ ...testGraph(), verification_manifest: alternateManifest }), expectedRejection: /verification manifest changed/ }],
    ["manifest absent", { grantToken: TOKEN_A, graph: () => ({ ...testGraph(), verification_manifest: undefined }), expectedRejection: /verification manifest changed/, expectedRuns: 0 }],
    ["ended taskId mismatch", { grantToken: TOKEN_A, ended: { taskId: "T1", attempt: ATTEMPT_1 }, expectedRejection: /receipt Task T2 does not match T1/, expectedRuns: 0 }],
    ["ended attempt mismatch", { grantToken: TOKEN_A, ended: { taskId: "T2", attempt: ATTEMPT_2 }, expectedRejection: /receipt attempt authority does not match/ }],
    ["unreadable child stop record", { grantToken: TOKEN_A, childStop: { kind: "unreadable", reason: "bad json" }, expectedRejection: /child stop record unreadable: bad json/ }],
    ["child judged without receipt", { grantToken: TOKEN_A, childStop: { kind: "judged", holds: NO_HOLDS }, expectedRejection: null }],
    ["child was undecided", { grantToken: TOKEN_A, childStop: { kind: "undecided", holds: NO_HOLDS, reason: "cap" }, expectedRejection: null }],
  ])("re-runs stop checks when %s", async (_label, scenario) => {
    const { ports, launches } = recordingStopCheckPorts({ root, report: () => failingReport });
    const lines: string[] = [];
    const rejections: string[] = [];
    const note = await settleImplementationStopChecks({
      manager: { load: scenario.graph ?? testGraph, getPath: () => join(root, ".pi/state/active_task_graph.json") },
      ended: scenario.ended ?? ENDED,
      ledger: scenario.ledger ?? NO_WRITES,
      codeRoot: attemptRootAt(root),
      childStop: scenario.childStop === undefined ? { kind: "judged", holds: NO_HOLDS, receipt: validReceipt() } : scenario.childStop,
      grantToken: scenario.grantToken,
      ports,
      notifyOperator: (line) => lines.push(line),
      logRejection: (line) => rejections.push(line),
      observeDigest: () => scenario.digest ?? okDigest(WORKSPACE_1),
    });
    const expectedRuns = scenario.expectedRuns ?? 1;
    expect(launches).toHaveLength(expectedRuns);
    if (expectedRuns > 0) expect(note?.message).toContain(NAME);
    if (scenario.expectedRejection !== null) {
      expect(rejections).toHaveLength(1);
      expect(rejections[0]).toMatch(scenario.expectedRejection);
    } else {
      expect(rejections).toEqual([]);
    }
  });

  it("re-runs stop checks cleanly when manager.load throws or ended attempt is null", async () => {
    const { ports, launches } = recordingStopCheckPorts({ root, report: () => failingReport });
    const rejections: string[] = [];
    const crashed = await settleImplementationStopChecks({
      manager: { load: () => { throw new Error("corrupt graph"); }, getPath: () => join(root, ".pi/state/active_task_graph.json") },
      ended: ENDED,
      ledger: NO_WRITES,
      codeRoot: attemptRootAt(root),
      childStop: { kind: "judged", holds: NO_HOLDS, receipt: validReceipt() },
      grantToken: TOKEN_A,
      ports,
      notifyOperator: () => undefined,
      logRejection: (line) => rejections.push(line),
      observeDigest: () => okDigest(WORKSPACE_1),
    });
    expect(crashed?.message).toContain("corrupt graph");
    expect(rejections).toContainEqual(expect.stringContaining("task graph unreadable: corrupt graph"));

    const noAttempt = await settleImplementationStopChecks({
      manager: { load: testGraph, getPath: () => join(root, ".pi/state/active_task_graph.json") },
      ended: { taskId: "T2", attempt: null },
      ledger: NO_WRITES,
      codeRoot: attemptRootAt(root),
      childStop: { kind: "judged", holds: NO_HOLDS, receipt: validReceipt() },
      grantToken: TOKEN_A,
      ports,
      notifyOperator: () => undefined,
      logRejection: (line) => rejections.push(line),
      observeDigest: () => okDigest(WORKSPACE_1),
    });
    expect(launches).toHaveLength(1);
    expect(noAttempt?.message).toContain(NAME);
  });
});
