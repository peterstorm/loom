#!/usr/bin/env bun
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { match } from "ts-pattern";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateTaskProof, NO_CONTRACT_TASK_OBSERVATION } from "../engine/src/core/proof-obligations";
import { parseContextPacket, type ContextPacket } from "../engine/src/core/context-packets";
import { CONTEXT_PACKET_BOUNDS, readStoredContextPacketFile } from "../engine/src/orchestration/stored-context-packets";
import { readWaveReviewContext } from "../engine/src/core/wave-review-authority";
import type { ReviewerDraftV2 } from "../engine/src/core/reviewer-contract";
import { captureLoomRuntimeIdentity, PI_EXTENSION_RUNTIME_ROOT_ENV, PI_EXTENSION_RUNTIME_REVISION_ENV } from "../engine/src/runtime-compatibility";
import { PI_AGENT_DIRECTORY_VARIABLE } from "../engine/src/core/pi-agent-directory";
import { DESKTOP_VLLM_ROUTE } from "../engine/src/core/model-profiles";
import { startRouteStub } from "./route-stub";
import { parseIssuedTaskIdentity } from "../engine/src/core/spawn-task-text";
import { parseReviewRequestMarker } from "../engine/src/core/review-request-marker";
import { preI6DefaultVerificationManifest } from "../engine/src/core/verification-manifest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "engine", "src", "cli.ts");
const PI_EXPANSION = join(ROOT, "scripts", "pi-review-request-expansion.ts");
const runtimeIdentity = captureLoomRuntimeIdentity(ROOT);
const PASSING_SPEC_CHECK_FOOTER = [
  "SPEC_CHECK_WAVE: 1",
  "SPEC_CHECK_CRITICAL_COUNT: 0",
  "SPEC_CHECK_HIGH_COUNT: 0",
  "SPEC_CHECK_MEDIUM_COUNT: 0",
  "SPEC_CHECK_VERDICT: PASSED",
].join("\n");
// A Pi parent's spawn batches pass the route gate (ADR-0023), which reads the
// provider endpoint from Pi's models.json and probes `GET {baseUrl}/models`.
// The smoke owns both edges: its own agent directory, and a stub route server
// (route-stub.ts). Nothing is inherited from the operator's ~/.pi, and no
// vLLM host has to be reachable. The stub starts first, so a stub that fails
// to announce its port fails the smoke before anything else is created.
const routeStub = await startRouteStub(DESKTOP_VLLM_ROUTE.model);
const temporaryRoots: string[] = [];
process.on("exit", () => {
  routeStub.stop();
  for (const path of temporaryRoots) rmSync(path, { recursive: true, force: true });
});
const transportRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "loom-facade-smoke-transport-")));
temporaryRoots.push(transportRoot);
const piAgentDir = realpathSync.native(mkdtempSync(join(tmpdir(), "loom-facade-smoke-pi-agent-")));
temporaryRoots.push(piAgentDir);
/** Where the smokes keep their Change Gate receipts, review records and compiler cache, away from the operator's own. */
const changeGateRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "loom-facade-smoke-change-gate-")));
temporaryRoots.push(changeGateRoot);
writeFileSync(join(piAgentDir, "models.json"), `${JSON.stringify({
  providers: { [DESKTOP_VLLM_ROUTE.provider]: { baseUrl: routeStub.baseUrl } },
}, null, 2)}\n`);

type Authority = Readonly<{
  requestId: string;
  slotId: string;
  attempt: 1 | 2;
  role: string;
  contextDigest: string;
}>;

/** `task` is the spawn prompt a Pi child receives: the façade's printed task,
 *  or, when it printed the request's marker, the text Pi's spawn boundary
 *  expands it to (`piDispatchedAction`). The retry assertions below read it,
 *  so it belongs in the type rather than behind a `!`. `printedTask` is what
 *  the façade printed. */
type SpawnRequest = Readonly<{ authority: Authority; task: string; printedTask: string }>;
type SpawnBatch = Readonly<{ kind: "spawn-batch"; requests: readonly SpawnRequest[] }>;
type AwaitUser = Readonly<{
  kind: "await-user";
  request: Readonly<{
    requestId: string;
    context: Readonly<{ digest: string; slot: Readonly<{ path: string }> }>;
    advisories: readonly Readonly<{ slot: Readonly<{ path: string }>; digest: string; byteLength: number }>[];
  }>;
}>;
type Done = Readonly<{ kind: "done"; outcome: unknown }>;

type CliResult = Readonly<{ status: number; stdout: string; stderr: string }>;

function fail(message: string): never {
  throw new Error(`smoke-orchestration-facades: ${message}`);
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) fail(message);
}

function record(value: unknown, label: string): Record<string, unknown> {
  check(typeof value === "object" && value !== null && !Array.isArray(value), `${label} must be an object`);
  return value as Record<string, unknown>;
}

/** The Pi parent process every façade child runs under, in `cwd`. */
function piParentEnvironment(cwd: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PI_CODING_AGENT: "true",
    PI_SESSION_ID: "facade-smoke-fixture",
    [PI_AGENT_DIRECTORY_VARIABLE]: piAgentDir,
    LOOM_SUBAGENT_DIR: transportRoot,
    LOOM_CHANGE_GATE_DIR: join(changeGateRoot, "receipts"),
    LOOM_BRANCH_REVIEW_DIR: join(changeGateRoot, "branch-reviews"),
    LOOM_TYPE_DIAGNOSTICS_CACHE: join(changeGateRoot, "types"),
    [PI_EXTENSION_RUNTIME_ROOT_ENV]: runtimeIdentity.packageRoot,
    [PI_EXTENSION_RUNTIME_REVISION_ENV]: runtimeIdentity.revision,
    LOOM_STATE_PATH: join(cwd, ".claude", "state", "active_task_graph.json"),
  };
}

function invokeOrchestrationCli(cwd: string, args: readonly string[], stdin: string): CliResult {
  // Every call starts a fresh CLI process. No in-memory program state can cross
  // this boundary; progress must be recovered from the immutable run directory.
  return spawnSync("bun", [CLI, "helper", "orchestration", ...args], {
    cwd,
    input: stdin,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    env: piParentEnvironment(cwd),
  }) as CliResult;
}

/** Run the Change Gate over what differs from HEAD, as the runbook does before every remediation start (ADR-0163). */
function passChangeGate(cwd: string, flags: readonly string[] = []): void {
  const gate = spawnSync("bun", [CLI, "helper", "change-check", "--base", "HEAD", ...flags], {
    cwd, encoding: "utf8", env: piParentEnvironment(cwd),
  });
  check(gate.status === 0, `the Change Gate did not pass: ${gate.stderr}${gate.stdout}`);
}

/** The façade commands that print an action. */
const ACTION_COMMANDS: ReadonlySet<string> = new Set(["start", "resume", "submit"]);

function run(cwd: string, args: readonly string[], stdin = ""): unknown {
  const result = invokeOrchestrationCli(cwd, args, stdin);
  check(result.status === 0, `CLI failed (${args.join(" ")}): ${result.stderr || result.stdout}`);
  let printed: unknown;
  try {
    printed = JSON.parse(result.stdout);
  } catch {
    return fail(`CLI emitted invalid JSON (${args.join(" ")}): ${result.stdout}`);
  }
  return ACTION_COMMANDS.has(args[0] ?? "") ? piDispatchedAction(cwd, printed) : printed;
}

/**
 * A printed action as the Pi parent dispatches it (loom#258): every request
 * the façade printed as its `LOOM_REVIEW_REQUEST` marker carries the text Pi's
 * spawn boundary expands that marker to, through Pi's own expansion
 * (`expandPiReviewRequest`) run as its own process under the façade child's
 * environment, so it resolves the run from this session's bindings exactly as
 * Pi does. A marker must name its own request and must expand.
 */
function piDispatchedAction(cwd: string, printed: unknown): unknown {
  if (typeof printed !== "object" || printed === null || Array.isArray(printed)) return printed;
  const action = record(printed, "printed action");
  if (!Array.isArray(action.requests)) return action;
  return { ...action, requests: action.requests.map((candidate, index) => piDispatchedRequest(cwd, record(candidate, `printed request ${index}`))) };
}

function piDispatchedRequest(cwd: string, request: Record<string, unknown>): Record<string, unknown> {
  const { task } = request;
  const authority = record(request.authority, "printed request authority");
  check(typeof task === "string", `printed request ${String(authority.requestId)} has no task`);
  const marker = parseReviewRequestMarker(task);
  if (marker.kind === "none") return { ...request, printedTask: task };
  check(marker.kind === "marker" && marker.requestId === authority.requestId,
    `the façade printed request ${String(authority.requestId)} as another request's or a malformed marker: ${task}`);
  check(typeof authority.role === "string", `printed request ${marker.requestId} names no role`);
  const expansion = spawnSync("bun", [PI_EXPANSION, authority.role, task], {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    env: piParentEnvironment(cwd),
  });
  check(expansion.status === 0, `Pi's spawn boundary cannot expand ${task}: ${expansion.stderr || expansion.stdout}`);
  return { ...request, task: expansion.stdout, printedTask: task };
}

function runFailure(cwd: string, args: readonly string[], stdin = ""): CliResult {
  const result = invokeOrchestrationCli(cwd, args, stdin);
  check(result.status !== 0, `CLI unexpectedly accepted invalid input (${args.join(" ")})`);
  return result;
}

function git(cwd: string, args: readonly string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  check(result.status === 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function repository(label: string): string {
  // Canonicalize: on macOS tmpdir() sits behind the /var → /private/var
  // symlink, and the CLI's anchored primitives resolve the base once while the
  // process CWD is always canonical — so the fixture must be canonical too.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), `loom-facade-smoke-${label}-`)));
  temporaryRoots.push(root);
  git(root, ["init", "-q"]);
  git(root, ["config", "user.email", "loom@example.test"]);
  git(root, ["config", "user.name", "Loom Smoke"]);
  return root;
}

function asSpawnBatch(value: unknown, label: string): SpawnBatch {
  const action = record(value, label);
  check(action.kind === "spawn-batch", `${label} must be spawn-batch, got ${JSON.stringify(action)}`);
  check(Array.isArray(action.requests) && action.requests.length > 0, `${label} must contain requests`);
  for (const [index, candidate] of action.requests.entries()) {
    const request = record(candidate, `${label}.requests[${index}]`);
    const authority = record(request.authority, `${label}.requests[${index}].authority`);
    check(typeof authority.requestId === "string", `${label} requestId is missing`);
    check(typeof authority.slotId === "string", `${label} slotId is missing`);
    check(authority.attempt === 1 || authority.attempt === 2, `${label} attempt is invalid`);
    check(typeof authority.role === "string", `${label} role is missing`);
    check(typeof authority.contextDigest === "string", `${label} contextDigest is missing`);
    check(typeof request.task === "string", `${label} request task is missing`);
    check(typeof request.printedTask === "string", `${label} request was not read as Pi dispatches it`);
    // Slice 3 of loom#258: a Pi parent is printed every first attempt as its
    // marker, never its text; the façade licenses attempt 1 of every role.
    check(authority.attempt !== 1 || parseReviewRequestMarker(request.printedTask).kind === "marker",
      `${label} printed attempt 1 of ${authority.requestId} to a Pi parent as text, not its review request marker`);
    const identity = parseIssuedTaskIdentity(request.task);
    check(identity.kind === "bound" && identity.requestId === authority.requestId &&
      identity.contextDigest === authority.contextDigest,
      `${label} request task's authority markers do not name its request and context: ${JSON.stringify(identity)}`);
  }
  return action as unknown as SpawnBatch;
}

function asAwaitUser(value: unknown, label: string): AwaitUser {
  const action = record(value, label);
  check(action.kind === "await-user", `${label} must be await-user, got ${JSON.stringify(action)}`);
  const request = record(action.request, `${label}.request`);
  check(typeof request.requestId === "string", `${label} requestId is missing`);
  const context = record(request.context, `${label}.request.context`);
  const contextSlot = record(context.slot, `${label}.request.context.slot`);
  check(typeof context.digest === "string" && typeof contextSlot.path === "string",
    `${label} context reference is incomplete`);
  check(Array.isArray(request.advisories) && request.advisories.length > 0,
    `${label} advisory artifacts must be non-empty`);
  for (const [index, candidate] of request.advisories.entries()) {
    const advisory = record(candidate, `${label}.request.advisories[${index}]`);
    const slot = record(advisory.slot, `${label}.request.advisories[${index}].slot`);
    check(typeof slot.path === "string" && typeof advisory.digest === "string" &&
      typeof advisory.byteLength === "number" && advisory.byteLength > 0,
    `${label} advisory artifact ${index} is incomplete`);
  }
  return action as unknown as AwaitUser;
}

function asDone(value: unknown, label: string): Done {
  const action = record(value, label);
  check(action.kind === "done", `${label} must be done, got ${JSON.stringify(action)}`);
  return action as unknown as Done;
}

function requestIds(batch: SpawnBatch): readonly string[] {
  return batch.requests.map(({ authority }) => authority.requestId).sort();
}

function assertBatchReplay(cwd: string, runsRoot: string, runDir: string, expected: SpawnBatch, label: string): void {
  const replay = asSpawnBatch(run(cwd, ["resume", "--runs-root", runsRoot, "--run", runDir]), `${label} resume`);
  check(JSON.stringify(requestIds(replay)) === JSON.stringify(requestIds(expected)), `${label} resume changed pending request authority`);
}

/**
 * What a reviewer's own Bash does with a read-coverage task (ADR-0022): run the
 * issued read command with --diff for every listed file until nextOffset is
 * null. Each stdout is a real reader page, handed to `submit --tool-outputs`
 * exactly as a non-capturing harness would; tasks without the obligation read nothing.
 */
function frozenDiffReads(cwd: string, request: SpawnRequest): readonly string[] {
  if (!request.task.includes("LOOM_READ_COVERAGE: every-frozen-diff-unit")) return [];
  const command = /^LOOM_CONTEXT_READ_COMMAND: (.*)$/m.exec(request.task)?.[1];
  check(command !== undefined, "read-coverage task is missing its read command");
  const outputs: string[] = [];
  for (const [, path] of request.task.matchAll(/^- (.+): \d+ units, \d+ page\(s\)$/gm)) {
    let offset: number | null = 0;
    while (offset !== null) {
      const read: SpawnSyncReturns<string> = spawnSync("bash", ["-c", `${command} --diff '${path}' --offset ${offset}`], { cwd, encoding: "utf8" });
      check(read.status === 0, `frozen diff read failed for ${path}: ${read.stderr}`);
      outputs.push(read.stdout);
      const page: unknown = JSON.parse(read.stdout);
      const { nextOffset } = record(page, `frozen diff page for ${path}`);
      check(nextOffset === null || typeof nextOffset === "number", `frozen diff page for ${path} has no numeric or null nextOffset`);
      offset = nextOffset;
    }
  }
  check(outputs.length > 0, "read-coverage task listed no frozen diff to read");
  return outputs;
}

function submit(cwd: string, runsRoot: string, runDir: string, request: SpawnRequest, output: string): unknown {
  const { authority } = request;
  const reads = frozenDiffReads(cwd, request);
  const toolOutputs = join(runsRoot, `tool-outputs-${authority.requestId.slice(-16)}.json`);
  if (reads.length > 0) writeFileSync(toolOutputs, JSON.stringify(reads));
  return run(cwd, [
    "submit", "--runs-root", runsRoot, "--run", runDir,
    "--request", authority.requestId, "--slot", authority.slotId, "--attempt", String(authority.attempt),
    ...(reads.length > 0 ? ["--tool-outputs", toolOutputs] : []),
  ], output);
}

function scriptedFindings(severity: "clean" | "critical" | "advisory", path: string): readonly ReviewerDraftV2[] {
  if (severity === "clean") return [];
  if (severity === "advisory") return [{
    severity, file: path, line: 1, claim: "prefer a narrower public name",
    reason: "A narrower name would clarify the fixture's public surface; this is nonblocking.",
  }];
  return [{
    severity, file: path, line: 1, claim: "the guarded failure remains reachable",
    basis: {
      evidence: {
        kind: "execution-trace",
        preconditions: ["Scripted smoke assertion, not a discovered product defect."],
        steps: ["Assume the fixture caller reaches the guarded branch.", "Predict that the branch returns the rejected value."],
        observed: "Predicted guarded failure; no reproduction was executed.",
        expected: "The supported caller receives the accepted value.",
        reference: "scripts/smoke-orchestration-facades.ts",
      },
      violatedContract: { reference: "scripted smoke contract", statement: "The guarded branch must reject the invalid value." },
      consequence: {
        affected: "Scripted supported caller", preconditions: "The assumed branch is reachable.",
        impact: "The caller receives an invalid value, blocking this hypothetical delivery.",
        evidenceLimits: "Scripted lifecycle data only; neither reachability nor impact was observed or proved.",
      },
      truthConfidence: 80,
      severityRationale: "The assumed supported-behavior failure would block delivery; confidence is not an impact score.",
    },
  }];
}

/** The issued request's Context Packet, read the way the engine stores it. */
function issuedPacket(runDir: string, request: SpawnRequest): ContextPacket {
  const stored = readStoredContextPacketFile(join(runDir, "contexts", `${request.authority.contextDigest}.json`), CONTEXT_PACKET_BOUNDS);
  check(stored.ok, "issued Context Packet is unreadable");
  const parsed = parseContextPacket(stored.value.record);
  check(parsed.ok, "issued Context Packet failed parsing");
  return parsed.value;
}

function reviewerOutput(
  runDir: string,
  request: SpawnRequest,
  severity: "clean" | "critical" | "advisory",
  path: string,
): string {
  const packet = issuedPacket(runDir, request);
  check(packet.schemaVersion === 2 && packet.digest === request.authority.contextDigest &&
    packet.requestId === request.authority.requestId && packet.role === request.authority.role,
  "fresh reviewer issuance must carry its matching current wire");
  const findings = scriptedFindings(severity, path);
  const wave = readWaveReviewContext([packet], packet.digest);
  check(wave.kind !== "corrupt", "published Wave reviewer authority is corrupt");
  if (wave.kind === "absent") {
    check(packet.fixedContext.some(({ label }) => label === "standalone-review-authority"),
      "reviewer packet lacks standalone authority");
    return JSON.stringify({ schemaVersion: 2, kind: "standalone-review", findings });
  }
  check(wave.value.taskRun !== null && wave.value.task !== null, "reviewer packet cannot use spec-check authority");
  const prior_findings = wave.value.task.priorFindings.map(({ id: finding_id }) => ({
    finding_id, verdict: "still_present", reason: "Scripted smoke does not claim prior remediation.",
  }));
  // The issued descriptor selects the envelope (ADR-0084, ADR-0128): a v5
  // Wave payload keys its prior roster by Finding ID, a v4 one lists it, and
  // neither carries packet identity; a v2-registered run still echoes it.
  const taskRun = wave.value.taskRun;
  return JSON.stringify(match(packet.reviewerProtocol.version)
    .with(5, () => ({ schemaVersion: 5, kind: "wave-review", findings,
      prior_findings: Object.fromEntries(prior_findings.map(({ finding_id, verdict, reason }) => [finding_id, { verdict, reason }])) }))
    .with(4, () => ({ schemaVersion: 4, kind: "wave-review", prior_findings, findings }))
    .with(2, () => ({ schemaVersion: 2, kind: "wave-review", packetId: taskRun.packetId,
      generation: taskRun.generation, prior_findings, findings }))
    .exhaustive());
}

function refutationOutput(
  runDir: string,
  request: SpawnRequest,
  verdict: "refuted" | "upheld" = "refuted",
): string {
  const section = issuedPacket(runDir, request).fixedContext
    .find(({ label }) => label === "refutation-authority" || label === "wave-refutation-authority");
  check(section !== undefined, "refutation authority section is missing");
  const authority = record(JSON.parse(Buffer.from(Uint8Array.from(section.bytes)).toString("utf8")) as unknown, "refutation authority");
  check(typeof authority.lens === "string", "refutation lens is missing");
  check(Array.isArray(authority.findings) && authority.findings.length > 0, "refutation findings are missing");
  const verdicts = authority.findings.map((candidate, index) => {
    const finding = record(candidate, `refutation finding[${index}]`);
    check(typeof finding.id === "string", "refutation finding id is missing");
    return { finding_id: finding.id, verdict, reasoning: `${verdict} through ${authority.lens}` };
  });
  return JSON.stringify({ criterion: authority.lens, verdicts });
}

function changedStandaloneRepository(label: string): Readonly<{ cwd: string; changedPath: string }> {
  const cwd = repository(label);
  const changedPath = "src/target.ts";
  mkdirSync(dirname(join(cwd, changedPath)), { recursive: true });
  writeFileSync(join(cwd, changedPath), "export const value = 1;\n");
  git(cwd, ["add", changedPath]);
  git(cwd, ["commit", "-qm", "baseline"]);
  writeFileSync(join(cwd, changedPath), "export const value = 2;\n");
  return { cwd, changedPath };
}

/** The one fixture every Standalone Review smoke shares: the repository it
 *  reviews, and the runs root and run directory its evidence lives in. Every
 *  later step takes the fixture its predecessor returned, so the order the
 *  steps must run in is carried by their types. */
type ReviewRunFixture = Readonly<{ cwd: string; runsRoot: string; reviewRun: string }>;

/** A fresh runs root removed at exit. It lives outside every repository, so
 *  remediation's dirty-set audit observes only product changes, exactly as a
 *  real review-and-fix run does. */
function freshRunsRoot(prefix: string): string {
  const runsRoot = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  temporaryRoots.push(runsRoot);
  return runsRoot;
}

function standaloneAndRemediationSmoke(): void {
  const { cwd, changedPath, runsRoot, reviewRun, initial } =
    startedStandaloneReview("standalone-critical", "standalone start", "comments");
  assertBatchReplay(cwd, runsRoot, reviewRun, initial, "standalone initial batch");

  let next: unknown = initial;
  for (const request of initial.requests) {
    next = submit(cwd, runsRoot, reviewRun, request, reviewerOutput(reviewRun, request, "critical", changedPath));
  }
  const panel = asSpawnBatch(next, "automatic standalone refutation");
  check(panel.requests.every(({ authority }) => authority.role === "review-verifier-agent"), "standalone criticals did not route to verifier agents");
  assertBatchReplay(cwd, runsRoot, reviewRun, panel, "standalone refutation batch");

  for (const request of panel.requests) next = submit(cwd, runsRoot, reviewRun, request, refutationOutput(reviewRun, request));
  asDone(next, "standalone adjudication");
  asDone(run(cwd, ["resume", "--runs-root", runsRoot, "--run", reviewRun]), "standalone terminal replay");

  const result = record(JSON.parse(readFileSync(join(reviewRun, "result.json"), "utf8")) as unknown, "standalone result");
  check(Array.isArray(result.surviving_critical_findings) && result.surviving_critical_findings.length === 0,
    "standalone result retained a refuted critical");
  check(Array.isArray(result.refuted_critical_findings) && result.refuted_critical_findings.length > 0,
    "standalone result did not preserve refuted critical evidence");

  const remediationRun = join(runsRoot, "run.remediation");
  mkdirSync(remediationRun, { recursive: true });
  const startArgs = ["start", "remediation", "--runs-root", runsRoot, "--run", remediationRun];
  const startInput = JSON.stringify({
    sourceRunsRoot: runsRoot,
    sourceRun: reviewRun,
    supportPaths: [],
    defectFamily: { kind: "not-required" },
  });
  check(runFailure(cwd, startArgs, startInput).stderr.includes("no Change Gate receipt"), "a remediation started without a Change Gate receipt");
  passChangeGate(cwd);
  asDone(run(cwd, startArgs, startInput), "remediation start");
  asDone(run(cwd, ["resume", "--runs-root", runsRoot, "--run", remediationRun]), "remediation terminal replay");
  check(git(cwd, ["diff", "--cached", "--name-only"]) === changedPath, "remediation installed a non-authoritative staged set");
  process.stdout.write("  ✓ standalone critical → automatic refutation → durable done\n");
  process.stdout.write("  ✓ remediation authoritative result → verified real Git index installation\n");
}

/** The critical-remediation fixture's paths: the reviewed source, the
 *  regression test the repair adds, and the enrolled check's report. */
const CRITICAL_REPAIR = {
  changedPath: "src/repair.mjs",
  testPath: "tests/repair.test.mjs",
  reportPath: ".loom/completion-reports/smoke-repair.junit.xml",
} as const;

/** A repository whose manifest enrolls the repair's regression test as a
 *  wave check, committed at a baseline and then edited into the reviewed
 *  vulnerable state. */
function criticalRemediationRepository(): string {
  const { changedPath, testPath, reportPath } = CRITICAL_REPAIR;
  const cwd = repository("critical-remediation");
  mkdirSync(join(cwd, "src"), { recursive: true });
  mkdirSync(join(cwd, ".loom", "completion-reports"), { recursive: true });
  writeFileSync(join(cwd, changedPath), "export const repaired = () => false;\n");
  writeFileSync(join(cwd, ".gitignore"), `${reportPath}\n`);
  writeFileSync(join(cwd, ".loom", "verification-manifest.json"), JSON.stringify({
    schemaVersion: 1,
    kind: "loom-verification-manifest",
    checks: [{
      id: "smoke:critical-remediation",
      scope: "wave",
      executable: "node",
      args: [
        "--test",
        "--test-reporter=junit",
        `--test-reporter-destination=${reportPath}`,
        testPath,
      ],
      cwd: ".",
      timeoutMs: 15_000,
      report: { kind: "required-file", path: reportPath },
    }],
  }, null, 2));
  git(cwd, ["add", ".gitignore", ".loom/verification-manifest.json", changedPath]);
  git(cwd, ["commit", "-qm", "vulnerable baseline"]);
  writeFileSync(join(cwd, changedPath), "export const repaired = () => false; // reviewed vulnerable state\n");
  return cwd;
}

/** The critical-remediation fixture once its source is reviewed: the one
 *  critical the refutation panel upheld. Only `reviewedCriticalSource`
 *  produces it, so the repair cannot be written before the review ran. */
type ReviewedCriticalSource = ReviewRunFixture & Readonly<{ findingId: string }>;

/** Review the vulnerable source with one critical the refutation panel
 *  upholds, and return the fixture with that surviving critical's id. */
function reviewedCriticalSource(): ReviewedCriticalSource {
  const { changedPath } = CRITICAL_REPAIR;
  const cwd = criticalRemediationRepository();
  const runsRoot = freshRunsRoot("loom-facade-smoke-critical-runs-");
  const reviewRun = join(runsRoot, "run.critical-source");
  const initial = asSpawnBatch(run(cwd, [
    "start", "standalone-review", "--runs-root", runsRoot, "--run", reviewRun,
  ], JSON.stringify({ kind: "code", files: [changedPath], dryRun: false })), "critical source start");

  let next: unknown = initial;
  for (const [index, request] of initial.requests.entries()) {
    next = submit(cwd, runsRoot, reviewRun, request,
      reviewerOutput(reviewRun, request, index === 0 ? "critical" : "clean", changedPath));
  }
  const panel = asSpawnBatch(next, "critical source refutation");
  for (const request of panel.requests) {
    next = submit(cwd, runsRoot, reviewRun, request, refutationOutput(reviewRun, request, "upheld"));
  }
  asDone(next, "critical source adjudication");
  const result = record(JSON.parse(readFileSync(join(reviewRun, "result.json"), "utf8")), "critical source result");
  check(Array.isArray(result.surviving_critical_findings) && result.surviving_critical_findings.length === 1,
    "critical source must retain exactly one surviving critical");
  const finding = record(result.surviving_critical_findings[0], "critical source surviving finding");
  check(typeof finding.id === "string", "critical source finding id is missing");
  return { cwd, runsRoot, reviewRun, findingId: finding.id };
}

/** Repair the reviewed source, add its regression test, and leave a stale
 *  failing report that the enrolled command must replace with fresh evidence. */
function writeCriticalRepair({ cwd }: ReviewedCriticalSource): void {
  const { changedPath, testPath, reportPath } = CRITICAL_REPAIR;
  writeFileSync(join(cwd, changedPath), "export const repaired = () => true;\n");
  mkdirSync(join(cwd, "tests"), { recursive: true });
  writeFileSync(join(cwd, testPath), [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { repaired } from "../src/repair.mjs";',
    'test("critical repair", () => assert.equal(repaired(), true));',
    "",
  ].join("\n"));
  // A stale failing report must be removed before the enrolled command creates
  // fresh evidence; merely touching or reusing these bytes cannot pass.
  writeFileSync(join(cwd, reportPath), '<testsuite tests="1" failures="1"/>');
}

/** The declared defect-family accounting that repairs the reviewed critical in
 *  one group checked by the enrolled regression check. */
function declaredRepairAccounting({ findingId }: ReviewedCriticalSource): Record<string, unknown> {
  return {
    kind: "declared-defect-family-accounting",
    provenance: "DECLARED",
    dispositions: [{ findingId, status: "repaired", repairGroupId: "group.smoke-repair" }],
    groups: [{
      kind: "declared-repair-group",
      provenance: "DECLARED",
      repairGroupId: "group.smoke-repair",
      findingIds: [findingId],
      rootCause: { provenance: "DECLARED", statement: "The reviewed predicate returned the vulnerable value." },
      invariant: { provenance: "DECLARED", statement: "The repaired predicate returns the accepted value." },
      siblings: { kind: "none-declared", provenance: "DECLARED", reason: "The fixture has no sibling implementation paths." },
      checks: [{
        checkId: "smoke:critical-remediation",
        historicalRed: {
          kind: "historical-red",
          provenance: "DECLARED",
          statement: "The regression assertion fails against the reviewed vulnerable predicate.",
          reference: null,
        },
      }],
    }],
  };
}

/** The remediation outcome installed the verified index after exactly one
 *  engine-observed, freshly passing one-test check. */
function assertRepairCheckedInstallation(remediated: Done): void {
  const outcome = record(remediated.outcome, "critical remediation outcome");
  check(outcome.kind === "remediation-installed", "critical remediation did not install the verified index");
  const assessment = record(outcome.defectFamilyAssessment, "critical remediation assessment");
  check(assessment.status === "repair-checked", "critical remediation did not become repair-checked");
  check(Array.isArray(assessment.repairedChecks) && assessment.repairedChecks.length === 1,
    "critical remediation did not retain exactly one engine-observed check");
  const observedCheck = record(assessment.repairedChecks[0], "critical remediation observed check");
  const report = record(observedCheck.report, "critical remediation report");
  const summary = record(report.summary, "critical remediation report summary");
  check(summary.total === 1 && summary.failed === 0, "critical remediation report was not a fresh passing one-test report");
  check(record(outcome.installation, "critical remediation installation").kind === "verified-index-installed",
    "critical remediation lacks an actual installation receipt");
}

/** Drive the non-zero-critical remediation path through a fresh report and
 * the real Git index adapter; the zero-critical smoke above intentionally
 * skips both defect-family checks and completion-check execution. */
function criticalRemediationSmoke(): void {
  const { changedPath, testPath } = CRITICAL_REPAIR;
  const source = reviewedCriticalSource();
  const { cwd, runsRoot, reviewRun } = source;
  writeCriticalRepair(source);
  passChangeGate(cwd, ["--fix"]);

  const remediationRun = join(runsRoot, "run.critical-remediation");
  const remediated = asDone(run(cwd, [
    "start", "remediation", "--runs-root", runsRoot, "--run", remediationRun,
  ], JSON.stringify({
    sourceRunsRoot: runsRoot,
    sourceRun: reviewRun,
    supportPaths: [testPath],
    defectFamily: declaredRepairAccounting(source),
  })), "critical remediation start");
  assertRepairCheckedInstallation(remediated);
  asDone(run(cwd, ["resume", "--runs-root", runsRoot, "--run", remediationRun]),
    "critical remediation terminal replay");
  check(git(cwd, ["diff", "--cached", "--name-only"]) === [changedPath, testPath].sort().join("\n"),
    "critical remediation installed a non-authoritative staged set");
  process.stdout.write("  ✓ surviving critical → fresh required report → repair-checked exact index installation\n");
}

/** A started Standalone Review over a fresh changed repository, with its run
 *  evidence in its own runs root: the one construction path every Standalone
 *  Review smoke over a changed repository starts from. */
type StartedStandaloneReview = ReviewRunFixture & Readonly<{
  changedPath: string;
  initial: SpawnBatch;
}>;

/** The review kinds the smokes start: every reviewer, or the comment reviewers only. */
type StandaloneReviewKind = "all" | "comments";

function startedStandaloneReview(label: string, startLabel: string, kind: StandaloneReviewKind = "all"): StartedStandaloneReview {
  const { cwd, changedPath } = changedStandaloneRepository(label);

  const runsRoot = freshRunsRoot("loom-facade-smoke-runs-");
  const reviewRun = join(runsRoot, `run.${label}`);
  mkdirSync(reviewRun, { recursive: true });
  const initial = asSpawnBatch(run(cwd, [
    "start", "standalone-review", "--runs-root", runsRoot, "--run", reviewRun,
  ], JSON.stringify({ kind, files: [changedPath], dryRun: false })), startLabel);
  return { cwd, changedPath, runsRoot, reviewRun, initial };
}

/** Submit `request` with an advisory finding outside the frozen review scope. */
function submitOutOfScope(review: StartedStandaloneReview, request: SpawnRequest): unknown {
  return submit(review.cwd, review.runsRoot, review.reviewRun, request,
    reviewerOutput(review.reviewRun, request, "advisory", "src/outside.ts"));
}

/** Regression: the diagnostic used to live only in the pass-local rejected set,
 *  so a LATER resume re-issued this same retry with a generic message that
 *  named the wrong admission rule. It must be durable across resumes. */
function assertDurableRetryDiagnostic(review: StartedStandaloneReview, retry: SpawnRequest): void {
  const replayedRetry = asSpawnBatch(
    run(review.cwd, ["resume", "--runs-root", review.runsRoot, "--run", review.reviewRun]),
    "standalone retry resume replay",
  ).requests.find(({ authority }) => authority.slotId === retry.authority.slotId);
  check(replayedRetry !== undefined && replayedRetry.authority.attempt === 2,
    "resume replay dropped the retried reviewer slot");
  check(replayedRetry.task === retry.task,
    "resume replay lost the durable rejection diagnostic from the attempt-2 task");
}

/**
 * A standalone reviewer whose transcript violates the frozen scope must be
 * rejected at the slot level and retried at attempt 2 — never allowed to
 * dead-end the whole run at aggregation (the pre-retry engine behavior).
 */
function standaloneReviewerRetrySmoke(): void {
  const review = startedStandaloneReview("standalone-retry", "standalone retry start");
  const { cwd, changedPath, runsRoot, reviewRun, initial } = review;
  check(initial.requests.length >= 2, "standalone retry start must spawn at least two reviewers");

  // The first reviewer strays outside the frozen scope: its finding file is
  // not among the review scope paths, so the engine's frozen-scope validator
  // must reject that ONE slot and issue its attempt-2 retry instead of aborting
  // the run at aggregation with no recovery path.
  const first = initial.requests[0];
  const retryBatch = asSpawnBatch(
    submitOutOfScope(review, first),
    "standalone retry batch after out-of-scope finding",
  );
  const retry = retryBatch.requests.find(({ authority }) => authority.slotId === first.authority.slotId);
  check(retry !== undefined, "retry batch dropped the rejected reviewer slot");
  check(retry.authority.attempt === 2, "rejected reviewer slot did not advance to attempt 2");
  check(retry.task.includes("rejected by the engine's admission check"),
    "retry task lacks the rejection diagnostic");
  // The engine names the offending finding and its path (review-output.ts), so
  // the retry quotes exactly that — the reviewer can see which finding to move.
  check(retry.task.includes("findings[0].file is outside the frozen review scope: src/outside.ts"),
    "retry task must quote the engine's own diagnostic, not a generic reminder");
  assertDurableRetryDiagnostic(review, retry);
  check(retryBatch.requests.some(({ authority }) =>
    authority.slotId !== first.authority.slotId && authority.attempt === 1),
  "retry batch must also carry the still-pending sibling attempt-1 requests");

  // Answer every request (retried slot at attempt 2, siblings at attempt 1)
  // with clean, in-scope reviewer output and require the run to reach done.
  let next: unknown = retryBatch;
  for (const request of retryBatch.requests) {
    next = submit(cwd, runsRoot, reviewRun, request, reviewerOutput(reviewRun, request, "clean", changedPath));
  }
  asDone(next, "standalone retry adjudication");
  asDone(run(cwd, ["resume", "--runs-root", runsRoot, "--run", reviewRun]), "standalone retry terminal replay");

  const result = record(JSON.parse(readFileSync(join(reviewRun, "result.json"), "utf8")) as unknown, "standalone retry result");
  check(Array.isArray(result.surviving_critical_findings) && result.surviving_critical_findings.length === 0,
    "standalone retry result retained criticals");
  process.stdout.write("  ✓ standalone out-of-scope reviewer transcript → attempt-2 retry → clean adjudication\n");
}

/**
 * A retried reviewer whose attempt-2 transcript STILL violates the frozen scope
 * must terminal-block the run (LC-2: attempt 2 is final) with a durable
 * blocked action — never loop or silently accept.
 */
function standaloneRetryTerminalBlockSmoke(): void {
  const review = startedStandaloneReview("standalone-retry-block", "standalone retry-block start");
  const { cwd, runsRoot, reviewRun, initial } = review;

  const first = initial.requests[0];
  const retryBatch = asSpawnBatch(submitOutOfScope(review, first), "retry-block attempt-1 rejection");
  const retry = retryBatch.requests.find(({ authority }) => authority.slotId === first.authority.slotId);
  check(retry !== undefined && retry.authority.attempt === 2, "retry-block slot did not advance to attempt 2");

  // The retry repeats the same scope violation: the second and final attempt
  // must terminal-block the run.
  const blocked = record(submitOutOfScope(review, retry), "retry-block final outcome");
  check(blocked.kind === "blocked", `retry-block must block, got ${blocked.kind}`);
  const replay = record(
    run(cwd, ["resume", "--runs-root", runsRoot, "--run", reviewRun]),
    "retry-block terminal replay",
  );
  check(replay.kind === "blocked", "retry-block terminal replay must stay blocked");
  check(!existsSync(join(reviewRun, "result.json")), "retry-block must not publish a result");
  process.stdout.write("  ✓ standalone attempt-2 scope violation → durable terminal block\n");
}

function modelFreePlan(cwd: string): string {
  const planFile = join(cwd, "plan.md");
  writeFileSync(planFile, "# Model-free plan\n");
  return planFile;
}

function canonicalSpec(cwd: string): string {
  const specFile = join(cwd, "spec.md");
  writeFileSync(specFile, [
    "# Feature: Façade smoke",
    "",
    "## User Scenarios",
    "",
    "### US1: [P1] Drive the Wave Gate",
    "",
    "**Acceptance Scenarios:**",
    "- AS-001: Given accepted evidence, When the gate resumes, Then the Wave progresses",
    "",
    "## Functional Requirements",
    "",
    "- FR-001: System MUST drive exact Wave evidence through the façade",
    "",
    "## Out of Scope",
    "",
    "- OOS-001: Unrelated feature work",
    "",
    "## Appendix: Glossary",
    "",
    "| Term | Definition |",
    "|------|------------|",
    "| Wave evidence | Evidence bound to current Wave authority |",
    "",
  ].join("\n"));
  return specFile;
}

function waveState(planFile: string, specFile: string): Record<string, unknown> {
  const proof = evaluateTaskProof(
    { declaredArtifactExpectation: "changed", newTestsRequired: true, declaredArtifacts: ["src/x.ts"] },
    {
      contractTask: NO_CONTRACT_TASK_OBSERVATION,
      changedFileLint: { kind: "clean" },
      taskCompleted: true, testResult: { verdict: "trusted-pass" }, filesModified: ["src/x.ts"], newTestsWritten: true,
    },
  );
  check(proof.state === "satisfied", "Wave fixture proof is not satisfied");
  return {
    spec_trace_version: 2,
    current_phase: "execute",
    // An execute-phase State File carries its frozen manifest; the loader refuses one without it (ADR-0098).
    verification_manifest: preI6DefaultVerificationManifest(),
    current_wave: 1,
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: specFile,
    plan_file: planFile,
    tasks: [{
      id: "T1",
      description: "exercise the orchestration façade",
      agent: "code-implementer-agent",
      wave: 1,
      status: "implemented",
      proof,
      depends_on: [],
      spec_anchors: ["FR-001", "AS-001"],
      spec_contributions: [],
      file_list: ["src/x.ts"],
      files_modified: ["src/x.ts"],
      test_result: { verdict: "trusted-pass" },
      test_evidence: "facade smoke: passed",
      new_test_observation: { kind: "written", written: true, evidence: "facade smoke exists" },
      review_status: "passed",
      review_generation: 0,
      critical_findings: [],
      advisory_findings: [],
    }],
    wave_gates: {},
  };
}

function registeredWaveRepository(label: string): Readonly<{ cwd: string; statePath: string }> {
  const cwd = repository(label);
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "src", "x.ts"), "export const x = 1;\n");
  git(cwd, ["add", "src/x.ts"]);
  git(cwd, ["commit", "-qm", "baseline"]);
  const statePath = join(cwd, ".claude", "state", "active_task_graph.json");
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify(waveState(modelFreePlan(cwd), canonicalSpec(cwd))));
  return { cwd, statePath };
}

function waveGateCriticalRefutationSmoke(): void {
  const { cwd, statePath } = registeredWaveRepository("wave-critical");

  const runsRoot = join(cwd, ".claude", "reviews", "facade-smoke-runs");
  const runDir = join(runsRoot, "run.wave-critical");
  mkdirSync(runDir, { recursive: true });
  const initial = asSpawnBatch(run(cwd, [
    "start", "wave-gate", "--runs-root", runsRoot, "--run", runDir,
  ], JSON.stringify({ wave: 1 })), "critical Wave Gate start");
  const registeredState = record(JSON.parse(readFileSync(statePath, "utf8")) as unknown, "critical Wave state");
  check(Array.isArray(registeredState.tasks), "critical Wave state has no tasks");
  const reviewRun = record(record(registeredState.tasks[0], "critical Wave task").review_run, "critical Wave review run");
  check(typeof reviewRun.packet_id === "string" && typeof reviewRun.generation === "number",
    "critical Wave review binding is incomplete");

  let next: unknown = initial;
  for (const request of initial.requests) {
    const output = request.authority.role === "spec-check-invoker"
      ? PASSING_SPEC_CHECK_FOOTER
      : reviewerOutput(runDir, request, "critical", "src/x.ts");
    next = submit(cwd, runsRoot, runDir, request, output);
  }

  const panel = asSpawnBatch(next, "automatic Wave refutation");
  check(panel.requests.every(({ authority }) => authority.slotId.startsWith("refutation-slot:") &&
    authority.requestId.startsWith("refutation-request:")), "Wave verifier authority is not canonical");
  assertBatchReplay(cwd, runsRoot, runDir, panel, "Wave refutation batch");
  for (const request of panel.requests) next = submit(cwd, runsRoot, runDir, request, refutationOutput(runDir, request));
  asDone(next, "critical Wave adjudication");
  asDone(run(cwd, ["resume", "--runs-root", runsRoot, "--run", runDir]), "critical Wave terminal replay");
  process.stdout.write("  ✓ Wave Gate criticals → canonical refutation authority → atomic completion\n");
}

/** The registered Wave state bound its task to a review run with a packet id
 *  and a generation. */
function assertRegisteredWaveReviewRun(statePath: string): void {
  const registeredState = record(JSON.parse(readFileSync(statePath, "utf8")) as unknown, "registered Wave state");
  check(Array.isArray(registeredState.tasks), "registered Wave state has no tasks");
  const registeredTask = record(registeredState.tasks[0], "registered Wave task");
  const reviewRun = record(registeredTask.review_run, "registered Wave review run");
  check(typeof reviewRun.packet_id === "string", "registered Wave packet id is missing");
  check(typeof reviewRun.generation === "number", "registered Wave generation is missing");
}

/** The suspension's context reference and every advisory artifact were
 *  published into the run directory at their declared byte lengths. */
function assertAdvisoryArtifactsPublished(runDir: string, suspended: AwaitUser): void {
  check(existsSync(join(runDir, suspended.request.context.slot.path)),
    "Wave Gate advisory context reference was not published");
  for (const advisory of suspended.request.advisories) {
    const path = join(runDir, advisory.slot.path);
    check(existsSync(path), `Wave Gate advisory artifact was not published: ${advisory.slot.path}`);
    check(readFileSync(path).byteLength === advisory.byteLength,
      `Wave Gate advisory artifact byte length drifted: ${advisory.slot.path}`);
  }
}

/** A decision naming a stale request, or carrying a malformed disposition, is refused. */
function assertInvalidAdvisoryDecisionsRefused(cwd: string, runsRoot: string, runDir: string, requestId: string): void {
  const staleDecision = runFailure(cwd, [
    "decide", "--runs-root", runsRoot, "--run", runDir, "--request", `wave-advisory:${runDir}:stale`,
  ], JSON.stringify({ kind: "approve" }));
  check(staleDecision.stderr.includes("not the exact pending advisory request"), "Wave Gate accepted stale advisory authority");
  const malformedDecision = runFailure(cwd, [
    "decide", "--runs-root", runsRoot, "--run", runDir, "--request", requestId,
  ], JSON.stringify({ kind: "approve", extra: true }));
  check(malformedDecision.stderr.includes("must be exactly"), "Wave Gate accepted malformed advisory disposition");
}

/** The `<task>:<finding-id>` of every advisory the suspension issued, read
 *  from the published advisory artifacts (`{taskId, finding}` each). */
function issuedAdvisoryNames(runDir: string, suspended: AwaitUser): readonly string[] {
  return suspended.request.advisories.map(({ slot }) => {
    const artifact = record(JSON.parse(readFileSync(join(runDir, slot.path), "utf8")) as unknown, `advisory artifact ${slot.path}`);
    const finding = record(artifact.finding, `advisory artifact ${slot.path} finding`);
    check(typeof artifact.taskId === "string" && typeof finding.id === "string",
      `advisory artifact ${slot.path} names no Task and Finding`);
    return `${artifact.taskId}:${finding.id}`;
  });
}

/**
 * Approval is refused, naming every advisory, until each has a closing
 * disposition (ADR-0090, ADR-0131); the refused approval records nothing, so
 * the same request is still pending. A `fixed` decision closes nothing while
 * the advisory is still active. Every advisory is then deferred past the run
 * or dismissed through the real `disposition` operation, and repeating the
 * request appends nothing.
 */
function disposeEveryAdvisory(cwd: string, runsRoot: string, runDir: string, suspended: AwaitUser): void {
  const decide = ["decide", "--runs-root", runsRoot, "--run", runDir, "--request", suspended.request.requestId];
  const names = issuedAdvisoryNames(runDir, suspended);
  const refused = runFailure(cwd, decide, JSON.stringify({ kind: "approve" }));
  check(refused.stderr.includes(`approval refused: ${names.length} advisor`) &&
    names.every((name) => refused.stderr.includes(name)), `Wave Gate approved undispositioned advisories: ${refused.stderr}`);
  const pending = asAwaitUser(run(cwd, ["resume", "--runs-root", runsRoot, "--run", runDir]), "Wave Gate refused-approval replay");
  check(pending.request.requestId === suspended.request.requestId, "a refused approval changed the pending advisory request");

  const fixing = JSON.stringify({ dispositions: names.map((finding) => ({
    finding, decision: "fixed", reason: "Scripted smoke intent to fix the fixture advisory.",
  })) });
  record(run(cwd, ["disposition"], fixing), "fixed advisory disposition");
  const stillOpen = runFailure(cwd, decide, JSON.stringify({ kind: "approve" }));
  check(names.every((name) => stillOpen.stderr.includes(`${name}: recorded fixed but still active`)),
    `Wave Gate approved advisories recorded fixed but still active: ${stillOpen.stderr}`);

  const decisions = ["dismissed", "deferred"] as const;
  const stdin = JSON.stringify({ dispositions: names.map((finding, index) => ({
    finding,
    decision: decisions[index % decisions.length],
    reason: "Scripted smoke decision over the fixture advisory.",
    ...(decisions[index % decisions.length] === "deferred" ? { target: "after-run" } : {}),
  })) });
  const recorded = record(run(cwd, ["disposition"], stdin), "advisory disposition");
  check(recorded.kind === "advisory-dispositions-recorded" && Array.isArray(recorded.recorded) &&
    recorded.recorded.length === names.length, `disposition did not record every advisory: ${JSON.stringify(recorded)}`);
  const repeated = record(run(cwd, ["disposition"], stdin), "repeated advisory disposition");
  check(Array.isArray(repeated.recorded) && repeated.recorded.length === 0 &&
    Array.isArray(repeated.unchanged) && repeated.unchanged.length === names.length, "a repeated disposition appended records");
}

function waveGateSmoke(): void {
  const { cwd, statePath } = registeredWaveRepository("wave");

  const runsRoot = join(cwd, ".claude", "reviews", "facade-smoke-runs");
  const runDir = join(runsRoot, "run.wave-gate");
  mkdirSync(runDir, { recursive: true });
  const initial = asSpawnBatch(run(cwd, [
    "start", "wave-gate", "--runs-root", runsRoot, "--run", runDir,
  ], JSON.stringify({ wave: 1 })), "Wave Gate start");
  check(initial.requests.some(({ authority }) => authority.role === "spec-check-invoker"), "Wave Gate omitted spec-check authority");
  assertBatchReplay(cwd, runsRoot, runDir, initial, "Wave Gate initial batch");
  assertRegisteredWaveReviewRun(statePath);

  let next: unknown = initial;
  for (const request of initial.requests) {
    const output = request.authority.role === "spec-check-invoker"
      ? PASSING_SPEC_CHECK_FOOTER
      : reviewerOutput(runDir, request, "advisory", "src/x.ts");
    next = submit(cwd, runsRoot, runDir, request, output);
  }

  const suspended = asAwaitUser(next, "Wave Gate advisory suspension");
  assertAdvisoryArtifactsPublished(runDir, suspended);
  const resumedSuspension = asAwaitUser(run(cwd, ["resume", "--runs-root", runsRoot, "--run", runDir]), "Wave Gate suspended replay");
  check(resumedSuspension.request.requestId === suspended.request.requestId, "Wave Gate resume changed advisory decision authority");
  assertInvalidAdvisoryDecisionsRefused(cwd, runsRoot, runDir, suspended.request.requestId);
  disposeEveryAdvisory(cwd, runsRoot, runDir, suspended);
  run(cwd, [
    "decide", "--runs-root", runsRoot, "--run", runDir, "--request", suspended.request.requestId,
  ], JSON.stringify({ kind: "approve" }));
  asDone(run(cwd, ["resume", "--runs-root", runsRoot, "--run", runDir]), "Wave Gate completion");
  asDone(run(cwd, ["resume", "--runs-root", runsRoot, "--run", runDir]), "Wave Gate terminal replay");

  const finalState = record(JSON.parse(readFileSync(statePath, "utf8")) as unknown, "completed Wave state");
  const tasks = finalState.tasks;
  check(Array.isArray(tasks) && record(tasks[0], "completed task").status === "completed", "Wave Gate did not atomically complete the task");
  process.stdout.write("  ✓ Wave Gate review → advisory suspension/resume → refused approval → dispositions → atomic completion\n");
}

process.stdout.write("Orchestration façade smoke test (fresh CLI process at every boundary)\n");
standaloneAndRemediationSmoke();
criticalRemediationSmoke();
standaloneReviewerRetrySmoke();
standaloneRetryTerminalBlockSmoke();
waveGateCriticalRefutationSmoke();
waveGateSmoke();
process.stdout.write("smoke-orchestration-facades: PASS\n");
