import { createHash } from "node:crypto";
import { canonicalTempDir } from "../../../fixtures/canonical-temp-dir";
import { standalonePayload } from "../../../fixtures/cited-review";
import { collectedChild } from "../../../fixtures/collected-child";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { buildContextPacket, buildReviewerContextPacket, encodeByteSection, type ByteSection, type ContextPacket } from "../../../../src/core/context-packets";
import { frozenSourceFile } from "../../../../src/core/frozen-source-file";
import { renderStandaloneFrozenSource, renderSuccessorFrozenSource, STANDALONE_FROZEN_SOURCE_SECTION } from "../../../../src/core/standalone-frozen-source";
import { freezeDiff, STANDALONE_FROZEN_DIFF_SECTION, STANDALONE_READ_COVERAGE_V1 } from "../../../../src/core/standalone-read-coverage";
import type { FrozenStandaloneReviewAuthority } from "../../../../src/core/standalone-review-model";
import { captureKey } from "../../../../src/core/harness-capture";
import { lowerModelProfile, resolveAgentPolicy, resolveModelProfile } from "../../../../src/core/model-profiles";
import { parseRequestId, type AgentRequestAuthority, type DomainResult } from "../../../../src/core/orchestration-contract";
import { EMISSION_DESCRIPTOR_MARKER, parseEmissionDescriptor } from "../../../../src/core/issued-emission-capability";
import { REVIEWER_PROTOCOL_V2, REVIEWER_PROTOCOL_V6, REVIEWER_IMPACT_RUBRIC_V1, reviewerPayloadSchemaV6For, standaloneRequestProtocol, type StandaloneReviewerProtocolDescriptor } from "../../../../src/core/reviewer-contract";
import { prepareStandaloneReview } from "../../../../src/core/standalone-review-preparation";
import { serializeStandaloneReviewAuthority } from "../../../../src/core/standalone-review-records";
import { STANDALONE_REVIEWER_ROLES } from "../../../../src/core/standalone-review-scope";
import { reduceStandaloneReviewMachine, startStandaloneReviewMachine } from "../../../../src/core/standalone-review";
import { serializeStandaloneReviewMachineState } from "../../../../src/core/standalone-review-checkpoint";
import { parseRegistration, parseRegisteredFacadeProgram, parsedAuthority } from "../../../../src/handlers/helpers/programs/registration";
import { publicationFile } from "../../../../src/handlers/helpers/programs/durable-requests";
import { standalonePublicationEffectId, standaloneRequestId } from "../../../../src/handlers/helpers/programs/standalone-requests";
import { publishLegacyInitialBatch, publishReviewInitialBatch } from "../../../../src/handlers/helpers/programs/request-publication";
import { reviewerProtocolResolver } from "../../../../src/handlers/helpers/programs/reviewer-protocol-resolution";
import { inspectStandaloneFacade, readStandaloneReviewedSource, replayStandaloneResultFromEvidence, type StandaloneCaptureWitness } from "../../../../src/handlers/helpers/programs/standalone";
import { createRunDirectory, openRunDirectory, type RunDirHandle } from "../../../../src/orchestration/run-directory-handle";
import { captureHarnessResult } from "../../../../src/orchestration/harness-capture-runtime";
import { disposeFixturePiSessions, fixtureSession, withFixturePiSession } from "../../../fixtures/pi-session";
import { startNativeLegacyReview } from "../../../fixtures/standalone-native-history";
import { readSessionRunBindings } from "../../../../src/orchestration/session-run-bindings";
import { frozenDiffReaderPages } from "../../../fixtures/read-coverage";
import { gitResult, PINNED_COMMIT_DATES } from "../../../fixtures/git-repository";
import { withEnvOverlay } from "../../../fixtures/env-overlay";
import { facadeParentEnvironment, type FacadeParent } from "../../../fixtures/facade-parent";
import { LOCAL_PI_BINDING } from "../../../fixtures/local-pi-binding";
import { REVIEWER_EXTRACTION_RETRY_INSTRUCTION, reviewerRetryInstruction } from "../../../../src/core/reviewer-retry";
import { reviewerPayloadKindLine, STANDALONE_V6_PAYLOAD_LINES } from "../../../../src/core/spawn-task-text";
import { expectParentIndependentIssuance, normalizeRunRoot, withoutEmissionRouteDelta } from "../../../fixtures/emission-route-delta";
import { value } from "../../../fixtures/parse-result";
import { claudeChildRequests, runAt } from "../../../fixtures/claude-child-task";
import { freshPiSession, piDispatchedCliOutput } from "../../../fixtures/pi-dispatched-request";

const packageRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
const cli = fileURLToPath(new URL("../../../../src/cli.ts", import.meta.url));
const roots: string[] = [];
afterEach(() => { disposeFixturePiSessions(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const currentEmpty = standalonePayload();
const legacyEmpty = "### Machine Summary\nCRITICAL_COUNT: 0\nADVISORY_COUNT: 0\n\n```findings\n[]\n```";

// Deterministic commit SHAs: frozen-source sections embed the head revision, and
// packets minted by separate fixture projects are compared byte-for-byte.
const git = (root: string, args: readonly string[]) => gitResult(root, args, PINNED_COMMIT_DATES).stdout.trim();
function project() {
  const root = canonicalTempDir("loom-p4-standalone-");
  roots.push(root);
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "runs"));
  writeFileSync(join(root, "src", "a.ts"), "export const value = 1;\n");
  writeFileSync(join(root, "README.md"), "# Fixture\n");
  git(root, ["init", "-q"]);
  git(root, ["config", "user.name", "Fixture"]);
  git(root, ["config", "user.email", "fixture@example.test"]);
  git(root, ["add", "src/a.ts", "README.md"]);
  git(root, ["commit", "-qm", "fixture baseline"]);
  writeFileSync(join(root, "src", "a.ts"), "export const value = 2;\n");
  writeFileSync(join(root, "README.md"), "# Updated fixture\n");
  return { root, runsRoot: join(root, "runs"), scope: ["README.md", "src/a.ts"] };
}

type Action = Readonly<{ kind: string; requests?: readonly Readonly<{ authority: AgentRequestAuthority; task: string }>[] }>;
/** One façade command in its own process, whether it succeeds or not. */
const cliResult = (root: string, args: readonly string[], stdin = "", parent: FacadeParent = "pi") =>
  collectedChild("bun", [cli, "helper", "orchestration", ...args], { cwd: root, env: facadeParentEnvironment(parent, root) }, stdin);
/** Child-only real runtime admission. No parent environment or live worktree mutation.
 *  A Pi parent's requests are returned as its children receive them: the
 *  printed review request markers expanded from the run (loom#258). */
async function runCli(root: string, args: readonly string[], stdin = "", parent: FacadeParent = "pi"): Promise<Action> {
  const result = await cliResult(root, args, stdin, parent);
  expect(result.status, result.stderr).toBe(0);
  if (result.status !== 0) throw new Error(result.stderr);
  return parent === "pi" ? piDispatchedCliOutput(freshPiSession(root), args, result.stdout) as Promise<Action> : JSON.parse(result.stdout) as Action;
}
/** The manual submission of `request` from a non-capturing harness: a read-coverage attempt also hands over
 *  the reader pages its reviewer received (`--tool-outputs`, ADR-0022) — here every page. */
function submitArgs(root: string, handle: RunDirHandle, request: AgentRequestAuthority): readonly string[] {
  const pages = frozenDiffReaderPages(handle, request);
  const toolOutputs = join(root, `tool-outputs-${request.requestId.slice(-12)}.json`);
  if (pages.length > 0) writeFileSync(toolOutputs, JSON.stringify(pages));
  return ["submit", "--runs-root", handle.identity.runsRoot, "--run", handle.runId,
    "--request", request.requestId, "--slot", request.slotId, "--attempt", String(request.attempt),
    ...(pages.length > 0 ? ["--tool-outputs", toolOutputs] : [])];
}
const submit = (root: string, handle: RunDirHandle, request: AgentRequestAuthority, raw: string): Promise<Action> =>
  runCli(root, submitArgs(root, handle, request), raw);
const resumeArgs = (handle: RunDirHandle): readonly string[] => ["resume", "--runs-root", handle.identity.runsRoot, "--run", handle.runId];
const resume = (root: string, handle: RunDirHandle): Promise<Action> => runCli(root, resumeArgs(handle));
function registered(handle: RunDirHandle) {
  return value(parseRegistration(value(handle.readProgramRegistration())));
}
function witnesses(handle: RunDirHandle): ReadonlyMap<string, StandaloneCaptureWitness> {
  const captured = value(handle.readCapturedAttempts());
  return new Map(value(handle.readIssuedRequests()).flatMap((request) => {
    const key = captureKey(request.slotId, request.attempt);
    if (!captured.has(key)) return [];
    const raw = value(handle.readTranscriptBytes(request));
    return [[key, { requestId: request.requestId, role: request.role, contextDigest: request.contextDigest, digest: hash(raw), byteLength: raw.byteLength }] as const];
  }));
}

type Project = ReturnType<typeof project>;
/** The scope as the review's start freezes it, with the revision its section records. */
function frozenScope(p: Project) {
  const files = p.scope.map((path) => frozenSourceFile(path, readFileSync(join(p.root, path))));
  const head = git(p.root, ["rev-parse", "HEAD"]);
  return { files, head, section: value(encodeByteSection(STANDALONE_FROZEN_SOURCE_SECTION, renderStandaloneFrozenSource(head, files))) };
}
/** Every role's attempt-1 and attempt-2 packet in roster order, each built by `build` from the parts all recipes share. */
const rosterPackets = (p: Project, handle: RunDirHandle, sections: readonly ByteSection[],
  build: (parts: Parameters<typeof buildReviewerContextPacket>[0]) => DomainResult<ContextPacket, unknown>) =>
  STANDALONE_REVIEWER_ROLES.flatMap((role) => ([1, 2] as const).map((attempt) => value(build({
    requestId: value(parseRequestId(standaloneRequestId(handle.runId, role, attempt))), role,
    requiredSkill: value(resolveAgentPolicy(role)).requiredSkill ?? "none",
    fixedContext: [value(encodeByteSection("standalone-review-authority", JSON.stringify({ runId: handle.runId, scope: p.scope, role, attempt }))), ...sections],
    variableContext: [],
  }))));
/** The seven-role review `packets` issue, before a registration gives it a protocol. */
function preparedRoster(p: Project, handle: RunDirHandle, head: string, packets: readonly ContextPacket[]) {
  return value(prepareStandaloneReview({ runId: handle.runId, explicitScope: p.scope,
    changedPaths: { unstaged: p.scope, staged: [], committed: [], base_revision: null, head_revision: head },
    reviewMetadata: { requested_kinds: ["all"], docs_only: false, source_or_test_changed: true, types_changed: true, comments_changed: true,
      additions: 2, file_count: p.scope.length, new_structure: false, languages: ["md", "ts"] },
    scopeSafety: p.scope.map((path) => ({ path, status: "safe" })),
    roster: STANDALONE_REVIEWER_ROLES.map((role, index) => {
      const policy = value(resolveAgentPolicy(role));
      const profile = value(resolveModelProfile(policy.profile));
      const slotId = `standalone-slot:${index + 1}:${role}`;
      return { slotId, attempts: ([1, 2] as const).map((attempt) => ({ runId: handle.runId, requestId: standaloneRequestId(handle.runId, role, attempt),
        slotId, role, program: "standalone-review", attempt, modelProfile: policy.profile,
        harnessBinding: { pi: lowerModelProfile(profile, "pi"), claude: lowerModelProfile(profile, "claude-code") },
        requiredSkill: policy.requiredSkill, contextDigest: packets[index * 2 + attempt - 1]!.digest, outputSlot: `transcripts/${slotId}/attempt-${attempt}.raw`,
      })) };
    }),
  }));
}
const attemptOne = (packets: readonly ContextPacket[]) => packets.filter((_, index) => index % 2 === 0);
const registeredInput = (p: Project) => ({ kind: "all", files: p.scope, dryRun: false });
/** Checkpoint `authority`'s issued first batch as awaiting its results. */
async function checkpointAwaiting(handle: RunDirHandle, authority: FrozenStandaloneReviewAuthority): Promise<void> {
  const awaiting = value(reduceStandaloneReviewMachine(startStandaloneReviewMachine(authority), { kind: "review-batch-published", runId: handle.runId }));
  await handle.writeCheckpoint(serializeStandaloneReviewMachineState(awaiting));
}

/** Legitimate disposable prefix produced by the archived v1 packet recipe, not a modified historical Run. */
async function legacyPrefix(p: Project): Promise<{ handle: RunDirHandle; initial: Action }> {
  const handle = value(createRunDirectory(p.runsRoot, "run.legacy-issued"));
  const { head, section } = frozenScope(p);
  const packets = rosterPackets(p, handle, [section], (parts) => buildContextPacket({ ...parts,
    outputContract: "Review the exact frozen scope. Return the Loom Machine Summary and findings contract for your reviewer role." }));
  const prepared = preparedRoster(p, handle, head, packets);
  const registration = value(parseRegistration({ schemaVersion: 1, kind: "standalone-review", input: registeredInput(p),
    authority: JSON.parse(serializeStandaloneReviewAuthority(prepared.authority)) }));
  value(await handle.registerProgram(registration));
  const published = await withFixturePiSession(p.root, () => publishLegacyInitialBatch(handle, prepared.initialRequests.map((authority) => ({ authority,
    context: { digest: authority.contextDigest, slot: `contexts/${authority.contextDigest}.json` } })), attemptOne(packets), "standalone-review"));
  if (!published.ok) throw new Error(published.message);
  await checkpointAwaiting(handle, prepared.authority);
  return { handle, initial: published.action as Action };
}

/** A run registered under `reviewerProtocol` with read coverage (ADR-0022), its packets published over `section`. `issue` publishes its first batch. */
async function registeredPrefix(p: Project, reviewerProtocol: StandaloneReviewerProtocolDescriptor, section: ByteSection) {
  const handle = value(createRunDirectory(p.runsRoot, `run.v${reviewerProtocol.version}-registered`));
  const { files, head } = frozenScope(p);
  const diff = freezeDiff({ baseRevision: head, headRevision: head, files: files.map((file) => {
    if (file.kind !== "text") throw new Error("the fixture project freezes text files only");
    return { path: file.path, base: { kind: "text", text: git(p.root, ["show", `HEAD:${file.path}`]) + "\n" }, head: { kind: "text", text: file.content } };
  }) });
  const packets = rosterPackets(p, handle, [section, value(encodeByteSection(STANDALONE_FROZEN_DIFF_SECTION, JSON.stringify(diff)))],
    (parts) => buildReviewerContextPacket(parts, standaloneRequestProtocol(reviewerProtocol)));
  const prepared = preparedRoster(p, handle, head, packets);
  const registration = value(parseRegistration({ schemaVersion: 2, reviewerProtocol, readCoverage: STANDALONE_READ_COVERAGE_V1,
    kind: "standalone-review", input: registeredInput(p),
    authority: JSON.parse(serializeStandaloneReviewAuthority({ ...prepared.authority, schemaVersion: 2, reviewerProtocol })) }));
  value(await handle.registerProgram(registration));
  for (const packet of packets) value(await handle.publishContext(packet));
  const issue = () => withFixturePiSession(p.root, () => publishReviewInitialBatch(handle, prepared.initialRequests.map((authority) => ({ authority,
    context: { digest: authority.contextDigest, slot: { kind: "fixed-artifact-slot", path: `contexts/${authority.contextDigest}.json` } } })),
    attemptOne(packets), "standalone-review", registration));
  return { handle, authority: value(parsedAuthority(registration)).registered, issue };
}

/** A run as the engine registered it while fresh reviews issued v2 with read coverage, before ADR-0182. */
async function v2RegisteredPrefix(p: Project, section: ByteSection = frozenScope(p).section): Promise<{ handle: RunDirHandle; initial: Action }> {
  const { handle, authority, issue } = await registeredPrefix(p, REVIEWER_PROTOCOL_V2, section);
  const published = await issue();
  if (!published.ok) throw new Error(published.message);
  await checkpointAwaiting(handle, authority);
  return { handle, initial: published.action as Action };
}

function executePacketCommand(task: string) {
  const command = /^LOOM_CONTEXT_READ_COMMAND: (.+)$/m.exec(task)?.[1];
  expect(command, "delivery must supply an executable cross-harness packet reader").toBeDefined();
  const result = spawnSync("bash", ["-c", command ?? "exit 127"], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as { schemaVersion: number; requestId: string; sections: unknown[] };
}

function expectLegacyDelivery(action: Action) {
  expect(action.kind).toBe("spawn-batch");
  for (const { authority, task } of action.requests ?? []) {
    expect(executePacketCommand(task)).toMatchObject({ schemaVersion: 1, requestId: authority.requestId });
    expect(task).toContain("Read the issued Context Packet FIRST.");
    expect(task).toContain(join(packageRoot, "references", "reviewer-protocol-v1", "agents", `${authority.role}.md`));
    expect(task).toContain(join(packageRoot, "references", "reviewer-protocol-v1", "agents", "_shared", "wire-contract.md"));
    expect(task).toContain("current v2 wire, severity and rubric guidance is inapplicable");
    expect(readFileSync(join(packageRoot, "agents", `${authority.role}.md`), "utf8")).toContain("reviewer-protocol-v1");
  }
}

describe("standalone registered protocol delivery and publication", () => {
  it("runs current seven-slot manual submission/retry/publication/reload and checkpoint-independent witness replay through admitted fixture CLI children", async () => {
    const p = project();
    const initial = (await runCli(p.root, ["start", "standalone-review", "--runs-root", p.runsRoot, "--run", "run.current"], JSON.stringify({ kind: "all", files: p.scope, dryRun: false })));
    const handle = value(openRunDirectory(p.runsRoot, "run.current"));
    const session = fixtureSession(p.root);
    const bindings = value(readSessionRunBindings(session.transport, session.sessionId, "pi"));
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({ runId: handle.runId, runsRoot: p.runsRoot, runDirectory: handle.runDirectory, resultDigest: null });
    expect(bindings[0]!.requestIds).toEqual(initial.requests!.map(({ authority }) => authority.requestId).sort());
    const registration = registered(handle);
    expect(registration.schemaVersion).toBe(2);
    expect(registration.reviewerProtocol).toEqual(REVIEWER_PROTOCOL_V6);
    const requests = initial.requests!;
    expect(requests.map(({ authority }) => authority.role)).toEqual(STANDALONE_REVIEWER_ROLES);
    for (const request of requests) {
      expect(executePacketCommand(request.task)).toMatchObject({ schemaVersion: 2, requestId: request.authority.requestId });
    }
    for (const { authority, task } of requests) {
      const packet = value(handle.readContext(authority.contextDigest));
      expect(packet.schemaVersion).toBe(2);
      expect(Buffer.from(packet.fixedContext.find(({ label }) => label === "reviewer-payload-schema")!.bytes).toString())
        .toBe(reviewerPayloadSchemaV6For({ kind: "standalone-review" }));
      expect(Buffer.from(packet.fixedContext.find(({ label }) => label === "reviewer-impact-rubric")!.bytes).toString()).toBe(REVIEWER_IMPACT_RUBRIC_V1);
      expect(task).not.toContain("Machine Summary");
      expect(value(reviewerProtocolResolver(handle, registration)(authority)).protocolVersion).toBe(2);
    }
    const originalRegistration = readFileSync(join(handle.runDirectory, "program.json"));
    for (const { authority } of requests.slice(1)) (await submit(p.root, handle, authority, currentEmpty));
    const acceptedSibling = value(handle.readTranscriptBytes(requests[1]!.authority));
    (await submit(p.root, handle, requests[1]!.authority, "conflicting duplicate delivery"));
    expect(value(handle.readTranscriptBytes(requests[1]!.authority))).toEqual(acceptedSibling);
    const rejected = (await submit(p.root, handle, requests[0]!.authority, "CRITICAL_COUNT: 0\nADVISORY_COUNT: 0"));
    const retry = rejected.requests![0]!;
    expect(retry.authority.attempt).toBe(2);
    // Under the Pi parent the retry keeps the emission route: its final
    // attempt closes with the fresh-budget tool-primary instruction its own
    // descriptor names — never the extraction wording or the archived v1 rules.
    const retryDescriptor = parseEmissionDescriptor(retry.task);
    if (retryDescriptor.kind !== "issued") throw new Error("a Pi-parented current standalone retry must carry an issued descriptor");
    expect(retryDescriptor).toMatchObject({ contextDigest: retry.authority.contextDigest,
      binding: { requestId: retry.authority.requestId, version: "v6" } });
    expect(retry.task).toContain("Your previous attempt was rejected by the engine's admission check.");
    expect(retry.task).toContain(`This is your final attempt. ${reviewerRetryInstruction({ kind: "emission",
      binding: retryDescriptor.binding, contextDigest: retryDescriptor.contextDigest })}`);
    expect(retry.task).not.toContain(REVIEWER_EXTRACTION_RETRY_INSTRUCTION);
    expect(retry.task).not.toContain("End with a `### Machine Summary`");
    expect((await resume(p.root, handle)).requests).toEqual(rejected.requests);
    const finished = await submit(p.root, handle, retry.authority, currentEmpty);
    // Nothing could be told apart in the refused answer, so the operator is sent to it.
    expect(finished).toMatchObject({ kind: "done", unansweredFindings: { kind: "open", attempts: [{
      requestId: requests[0]!.authority.requestId, transcript: requests[0]!.authority.outputSlot.path, open: { kind: "unread", unreadable: 0 },
    }] } });
    expect((await resume(p.root, handle)).kind).toBe("done");
    expect(value(await inspectStandaloneFacade(handle, registration)).kind).toBe("done");
    const resultBytes = readFileSync(join(handle.runDirectory, "result.json"));
    const completedBinding = value(readSessionRunBindings(session.transport, session.sessionId, "pi"))[0]!;
    expect(completedBinding.resultDigest).toBe(hash(resultBytes));
    expect(completedBinding.requestIds).toContain(retry.authority.requestId);
    const result = JSON.parse(resultBytes.toString());
    expect(result.schema_version).toBe(2);
    expect(result.reviewer_evidence).toHaveLength(7);
    expect(result.surviving_critical_findings).toEqual([]);
    expect(readFileSync(join(handle.runDirectory, "program.json"))).toEqual(originalRegistration);
    expect(readStandaloneReviewedSource(handle, registration).ok).toBe(true);
    const witnessed = witnesses(handle);
    unlinkSync(join(handle.runDirectory, "checkpoint.json"));
    const replay = replayStandaloneResultFromEvidence(handle, registration, witnessed);
    expect(replay.ok, JSON.stringify(replay)).toBe(true);
    if (replay.ok) expect(Buffer.from(replay.json)).toEqual(resultBytes);
    const wrong = new Map(witnessed);
    const first = [...wrong.entries()][0]!;
    wrong.set(first[0], { ...first[1], digest: "0".repeat(64) });
    expect(replayStandaloneResultFromEvidence(handle, registration, wrong).ok).toBe(false);
  }, 60_000);

  it("names a refused attempt's findings in its standalone retry (ADR-0110)", async () => {
    const p = project();
    const initial = (await runCli(p.root, ["start", "standalone-review", "--runs-root", p.runsRoot, "--run", "run.current"], JSON.stringify({ kind: "all", files: p.scope, dryRun: false })));
    const handle = value(openRunDirectory(p.runsRoot, "run.current"));
    const first = initial.requests![0]!.authority;
    // One in-scope advisory beside one outside the frozen scope: the scope
    // refusal discards both, and the retry is told about both.
    const refused = standalonePayload([
      { severity: "advisory", file: "src/a.ts", line: 1, claim: "the kept advisory", reason: "clearer" },
      { severity: "advisory", file: "src/elsewhere.ts", line: null, claim: "the outside advisory", reason: "clearer" },
    ]);
    const rejected = await submit(p.root, handle, first, refused);
    const retry = rejected.requests![0]!;
    expect(retry.authority.attempt).toBe(2);
    expect(retry.task).toContain("findings[1].file is outside the frozen review scope: src/elsewhere.ts");
    expect(retry.task).toContain(JSON.stringify("The refused attempt also reported 2 finding(s) (2 advisory)").slice(1, -1));
    expect(retry.task).toContain("1. [advisory] src/a.ts:1 — the kept advisory");
    expect((await resume(p.root, handle)).requests).toEqual(rejected.requests);
  }, 60_000);

  it("keeps the critical of an answer that lacks one comma: its retry hears it, and the finished run says a clean retry left it open (loom#433)", async () => {
    const p = project();
    const initial = await runCli(p.root, ["start", "standalone-review", "--runs-root", p.runsRoot, "--run", "run.current"], JSON.stringify({ kind: "comments", files: p.scope, dryRun: false }));
    const handle = value(openRunDirectory(p.runsRoot, "run.current"));
    const [first, ...others] = initial.requests!.map(({ authority }) => authority);
    const claim = "the whole manifest no longer loads";
    const broken = standalonePayload([{ severity: "critical", file: "src/a.ts", line: 1, claim }])
      .replace(',"claim"', '"claim"');
    const retry = (await submit(p.root, handle, first!, broken)).requests![0]!;
    expect(retry.authority.attempt).toBe(2);
    expect(retry.task).toContain(`1. [critical] src/a.ts:1 — ${claim}`);

    for (const authority of others) await submit(p.root, handle, authority, currentEmpty);
    const done = await submit(p.root, handle, retry.authority, currentEmpty);
    expect(done).toMatchObject({ kind: "done", unansweredFindings: { kind: "open", attempts: [{
      role: first!.role, requestId: first!.requestId, transcript: first!.outputSlot.path,
      open: { kind: "findings", unreadable: 0, findings: [{ severity: "critical", location: { file: "src/a.ts", line: 1 }, claim }] },
    }] } });
    // This project keeps its transcripts in the reviewed tree, so the finished run names them, once (ADR-0181).
    const { treeChanges, ...settled } = z.looseObject({ treeChanges: z.unknown() }).parse(done);
    expect(treeChanges).toMatchObject({ kind: "changed", changes: [{ path: expect.stringContaining("tool-outputs-") }, { path: expect.stringContaining("tool-outputs-") }] });
    expect(await resume(p.root, handle)).toEqual(settled);
    const inspected = await collectedChild("bun", [cli, "helper", "orchestration", "inspect", "--runs-root", p.runsRoot, "--run", "run.current"], { cwd: p.root, env: facadeParentEnvironment("pi", p.root) }, "");
    expect(inspected.stdout).toContain(`- [critical] src/a.ts:1 — ${claim} (${first!.role}, ${first!.outputSlot.path})`);
  }, 60_000);

  it("delivers the archived contract for all seven historical roles at all four issuance/recovery prefixes without rewriting frozen bytes", async () => {
    const p = project();
    const { handle, initial } = await legacyPrefix(p);
    expect(initial.requests).toHaveLength(7);
    expectLegacyDelivery(initial);
    const registration = registered(handle);
    const frozenRegistration = readFileSync(join(handle.runDirectory, "program.json"));
    const originalPackets = value(handle.readIssuedRequests()).map((request) => [request.contextDigest,
      readFileSync(join(handle.runDirectory, "contexts", `${request.contextDigest}.json`))] as const);
    expectLegacyDelivery((await resume(p.root, handle)));
    const requests = initial.requests!;
    let retryAction = initial;
    // The first refused v1 payload carries a finding: an archived refusal stays
    // exactly the historical diagnostic and never names it (ADR-0110).
    const withFinding = JSON.stringify({ findings: [{ severity: "critical", file: "src/a.ts", line: 1, claim: "a v1 finding" }] });
    for (const [index, { authority }] of requests.entries()) {
      retryAction = (await submit(p.root, handle, authority, index === 0 ? withFinding : "missing historical markers"));
      expectLegacyDelivery(retryAction);
    }
    expect(retryAction.requests).toHaveLength(7);
    for (const { task } of retryAction.requests!) {
      expect(task).not.toContain("also reported");
      expect(task).not.toContain("a v1 finding");
    }
    const rejections = (await handle.readEvents()).flatMap(({ event }) => {
      const recorded = event as Readonly<{ kind?: unknown; requestId?: unknown; diagnostic?: unknown }>;
      return recorded.kind === "standalone-result-rejected" && recorded.requestId === requests[0]!.authority.requestId ? [String(recorded.diagnostic)] : [];
    });
    expect(rejections).toHaveLength(1);
    expect(rejections[0]).not.toContain("also reported");
    for (const retry of retryAction.requests!) {
      expect(retry.authority.attempt).toBe(2);
      expect(value(handle.readContext(retry.authority.contextDigest)).schemaVersion).toBe(1);
      expect(value(reviewerProtocolResolver(handle, registration)(retry.authority)).protocolVersion).toBe(1);
    }
    const recovered = (await resume(p.root, handle));
    expectLegacyDelivery(recovered);
    expect(recovered.requests).toEqual(retryAction.requests);
    let completed: Action = recovered;
    for (const { authority } of retryAction.requests!) completed = (await submit(p.root, handle, authority, legacyEmpty));
    expect(completed.kind).toBe("done");
    expect((await resume(p.root, handle)).kind).toBe("done");
    expect(JSON.parse(readFileSync(join(handle.runDirectory, "result.json"), "utf8")).schema_version).toBe(1);
    expect(readFileSync(join(handle.runDirectory, "program.json"))).toEqual(frozenRegistration);
    for (const [digest, bytes] of originalPackets) expect(readFileSync(join(handle.runDirectory, "contexts", `${digest}.json`))).toEqual(bytes);
  }, 60_000);

  it("finishes a run registered under v2 with v2 payloads and its read obligation, though fresh runs register v6 (ADR-0182)", async () => {
    const p = project();
    const { handle, initial } = await v2RegisteredPrefix(p);
    expect(registered(handle)).toMatchObject({ schemaVersion: 2, reviewerProtocol: { version: 2 } });
    const reissued = await resume(p.root, handle);
    expect(reissued.requests!.map(({ authority }) => authority)).toEqual(initial.requests!.map(({ authority }) => authority));
    const expectV2Delivery = ({ authority, task }: NonNullable<Action["requests"]>[number]): void => {
      expect(task).toContain("LOOM_READ_COVERAGE: every-frozen-diff-unit");
      for (const path of p.scope) expect(task).toContain(`- ${path}: `);
      expect(parseEmissionDescriptor(task)).toMatchObject({ kind: "issued", contextDigest: authority.contextDigest, binding: { version: "v2" } });
      expect(task).toContain(reviewerPayloadKindLine(true));
      expect(task).not.toContain(STANDALONE_V6_PAYLOAD_LINES);
    };
    reissued.requests!.forEach(expectV2Delivery);

    const v2Payload = (findings: readonly unknown[]) => JSON.stringify({ schemaVersion: 2, kind: "standalone-review", findings });
    const [first, ...others] = reissued.requests!.map(({ authority }) => authority);
    for (const authority of others) await submit(p.root, handle, authority, v2Payload([]));
    // The current reviewer's answer is another version's: it is refused here, and the retry is issued under v2 again.
    const rejected = await submit(p.root, handle, first!, currentEmpty);
    expect(rejected.requests).toHaveLength(1);
    const retry = rejected.requests![0]!;
    expect(retry.authority.attempt).toBe(2);
    expect(retry.task).toContain("Your previous attempt was rejected by the engine's admission check.");
    expectV2Delivery(retry);

    const advisory = { severity: "advisory", file: "src/a.ts", line: 1, claim: "a v2 advisory", reason: "clearer" };
    expect((await submit(p.root, handle, retry.authority, v2Payload([advisory]))).kind).toBe("done");
    const result = JSON.parse(readFileSync(join(handle.runDirectory, "result.json"), "utf8"));
    expect(result.reviewer_evidence).toHaveLength(7);
    expect(JSON.stringify(result)).toContain('"protocolVersion":2');
    expect(JSON.stringify(result)).not.toContain('"protocolVersion":6');
  }, 60_000);

  it("stops a v6 run whose packet it cannot read, naming the packet, costs the reviewer no attempt and keeps its answer (ADR-0206)", async () => {
    const p = project();
    const unreadable = value(encodeByteSection(STANDALONE_FROZEN_SOURCE_SECTION, "{}"));
    const { handle, authority, issue } = await registeredPrefix(p, REVIEWER_PROTOCOL_V6, unreadable);
    // The batch is stored before its task text is rendered, and only the rendering refuses, so the run stands as issued.
    await expect(issue()).rejects.toThrow("no readable frozen source");
    await checkpointAwaiting(handle, authority);
    const issued = value(handle.readIssuedRequests());
    const first = issued[0]!;
    const checkpoint = await handle.readCheckpoint();
    const reason = "the reviewer packet carries no readable frozen source to check citations against: standalone-frozen-source has an invalid schema " +
      `(request ${first.requestId}, role ${first.role}, Context Packet ${first.contextDigest})`;

    // The submission stores the answer before it is judged, and a later resume finds it again.
    for (const [args, stdin] of [[submitArgs(p.root, handle, first), currentEmpty], [resumeArgs(handle), ""]] as const) {
      const stopped = await cliResult(p.root, args, stdin);
      expect(stopped.status, stopped.stdout).not.toBe(0);
      expect(stopped.stderr).toContain(reason);
      expect(Buffer.from(value(handle.readTranscriptBytes(first))).toString()).toBe(currentEmpty);
      expect(value(handle.readIssuedRequests())).toEqual(issued);
      expect(await handle.readCheckpoint()).toBe(checkpoint);
      expect(JSON.stringify(await handle.readEvents())).not.toContain("standalone-result-rejected");
    }
    expect(issued.map(({ attempt }) => attempt)).toEqual(STANDALONE_REVIEWER_ROLES.map(() => 1));
  }, 60_000);

  it("freezes a file that starts with a byte order mark as itself: its unchanged first line is no change, and its source attests", async () => {
    const p = project();
    const path = "src/bom.ts";
    writeFileSync(join(p.root, path), "\uFEFFexport const first = 1;\nexport const second = 1;\n");
    git(p.root, ["add", path]);
    git(p.root, ["commit", "-qm", "a file with a byte order mark"]);
    writeFileSync(join(p.root, path), "\uFEFFexport const first = 1;\nexport const second = 2;\n");
    const initial = await runCli(p.root, ["start", "standalone-review", "--runs-root", p.runsRoot, "--run", "run.bom"], JSON.stringify({ kind: "comments", files: [path], dryRun: false }));
    const handle = value(openRunDirectory(p.runsRoot, "run.bom"));
    const packet = value(handle.readContext(initial.requests![0]!.authority.contextDigest));
    const diff = JSON.parse(Buffer.from(packet.fixedContext.find(({ label }) => label === STANDALONE_FROZEN_DIFF_SECTION)!.bytes).toString()) as
      { files: readonly { path: string; kind: string; text: string }[] };
    expect(diff.files).toMatchObject([{ path, kind: "text-diff" }]);
    const changed = diff.files[0]!.text.split("\n").filter((line) => /^[-+](?![-+])/.test(line));
    expect(changed).toEqual(["-export const second = 1;", "+export const second = 2;"]);
    expect(diff.files[0]!.text).toContain("\n \uFEFFexport const first = 1;\n");
    const bytes = readFileSync(join(p.root, path));
    expect(readStandaloneReviewedSource(handle, registered(handle)))
      .toMatchObject({ ok: true, value: { files: [{ path, kind: "file", digest: hash(bytes), byteLength: bytes.byteLength }] } });
  }, 60_000);

  it.each<[string, (files: ReturnType<typeof frozenScope>["files"], head: string) => string, string]>([
    ["a successor review's frozen source", (_files, head) => renderSuccessorFrozenSource(head, []), "has schema version 2, not 1"],
    ["a frozen source that leaves out a scoped file", (files, head) => renderStandaloneFrozenSource(head, files.slice(1)), "does not match the registered scope"],
    ["a frozen source in another order", (files, head) => renderStandaloneFrozenSource(head, [...files].reverse()), "does not match the registered scope"],
  ])("attests no reviewed source over %s", async (_name, render, problem) => {
    const p = project();
    const { files, head } = frozenScope(p);
    const { handle } = await v2RegisteredPrefix(p, value(encodeByteSection(STANDALONE_FROZEN_SOURCE_SECTION, render(files, head))));
    expect(readStandaloneReviewedSource(handle, registered(handle)))
      .toEqual({ ok: false, message: `standalone-frozen-source context section ${problem}` });
  }, 60_000);

  it.each(["missing", "ambiguous"] as const)("terminal-blocks %s final payloads at attempt two through the real common capture runtime and facade", async (mode) => {
    const p = project();
    const initial = (await runCli(p.root, ["start", "standalone-review", "--runs-root", p.runsRoot, "--run", "run.capture-rejection"], JSON.stringify({ kind: "types", files: ["src/a.ts"], dryRun: false })));
    const handle = value(openRunDirectory(p.runsRoot, "run.capture-rejection"));
    const requests = initial.requests!;
    for (const { authority } of requests.slice(1)) (await submit(p.root, handle, authority, currentEmpty));
    const rejectCapture = async (request: AgentRequestAuthority) => {
      const nativeId = `fixture-final-${mode}-${request.attempt}`;
      value(await handle.recordHarnessCorrelator({ schemaVersion: 1, harness: "claude", nativeId, requestId: request.requestId, role: request.role, attempt: request.attempt }));
      const outcome = await captureHarnessResult({ harness: "claude", runsRoot: p.runsRoot, runDirectory: handle.runDirectory, nativeId,
        candidates: mode === "missing" ? [] : [{ origin: "fixture-final[0]", text: currentEmpty }, { origin: "fixture-final[1]", text: currentEmpty }],
      });
      expect(outcome.kind).toBe("terminal-rejection");
    };
    await rejectCapture(requests[0]!.authority);
    const retry = (await resume(p.root, handle));
    expect(retry.requests).toHaveLength(1);
    expect(retry.requests![0]!.authority.attempt).toBe(2);
    await rejectCapture(retry.requests![0]!.authority);
    expect((await resume(p.root, handle)).kind).toBe("blocked");
    expect((await resume(p.root, handle)).kind).toBe("blocked");
    const checkpoint = JSON.parse(readFileSync(join(handle.runDirectory, "checkpoint.json"), "utf8"));
    expect(checkpoint.kind).toBe("terminal-blocked");
    expect(checkpoint.failed.attempt).toBe(2);
    for (const { authority } of requests.slice(1)) expect(Buffer.from(value(handle.readTranscriptBytes(authority))).toString()).toBe(currentEmpty);
  }, 30_000);

  it("parses whole Wave registration versions strictly without a caller downgrade flag", () => {
    const current = { schemaVersion: 2, kind: "wave-gate", reviewerProtocol: REVIEWER_PROTOCOL_V2,
      input: { wave: 1 }, taskIds: ["T1"], authorityDigest: "a".repeat(64) };
    expect(parseRegisteredFacadeProgram(current).kind).toBe("registered");
    const { reviewerProtocol: _removed, ...missing } = current;
    for (const invalid of [missing, { ...current, schemaVersion: 1 }, { ...current, reviewerProtocol: null },
      { ...current, taskIds: ["T1", "T1"] }, { ...current, input: { wave: 1, protocolVersion: 1 } },
      { ...current, restart: { previousRunId: "run.previous", exhaustedSlots: ["slot:1"] }, orphanRecovery: { previousRunId: "run.previous", previousAuthorityDigest: "b".repeat(64) } },
    ]) expect(parseRegisteredFacadeProgram(invalid).kind).toBe("invalid");
    const legacy = { ...missing, schemaVersion: 1 };
    expect(parseRegisteredFacadeProgram(legacy).kind).toBe("registered");
  });

  it("does not resolve protocol from packet hashes or a registration literal when durable registration/publication is missing", async () => {
    const p = project();
    const { handle, initial } = await legacyPrefix(p);
    const registration = registered(handle);
    const request = initial.requests![0]!.authority;
    const { registered: authority } = value(parsedAuthority(registration));
    expect(value(reviewerProtocolResolver(handle, registration)(request)).subject.scope).toEqual(authority.scope);
    const publicationPath = join(handle.runDirectory, "artifacts", publicationFile(value(standalonePublicationEffectId(authority))));
    const original = readFileSync(publicationPath);
    unlinkSync(publicationPath);
    expect(reviewerProtocolResolver(handle, registration)(request).ok).toBe(false);
    writeFileSync(publicationPath, original);
    expect(reviewerProtocolResolver(handle, registration)({ ...request, contextDigest: "0".repeat(64) as AgentRequestAuthority["contextDigest"] }).ok).toBe(false);
    unlinkSync(join(handle.runDirectory, "program.json"));
    expect(reviewerProtocolResolver(handle, registration)(request).ok).toBe(false);
    expect((await inspectStandaloneFacade(handle, registration)).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Issued emission route controls on the real standalone program path (T6):
// FR-012 issuance joins retained regardless of emission-tool availability,
// and the archived v1 contract stays extraction-only under a Pi parent.
// ---------------------------------------------------------------------------

describe("the issued emission route on the standalone program path (T6)", () => {
  it("retains every issuance join across the extraction and emission routes and changes only task text (FR-012)", async () => {
    // Both fixture repositories must freeze the SAME head revision: the
    // standalone-frozen-source section embeds it, so the packet digests are
    // byte-comparable across routes only when the fixture commits are
    // content-identical (fixed author/committer timestamps, identical trees).
    // The route is decided by the parent harness alone: the same review
    // started from Claude Code (extraction-only) and from Pi (emission).
    const startRun = async (parent: FacadeParent) => withEnvOverlay(PINNED_COMMIT_DATES, async () => {
      const p = project();
      const initial = await runCli(p.root, ["start", "standalone-review", "--runs-root", p.runsRoot, "--run", "run.route"],
        JSON.stringify({ kind: "all", files: p.scope, dryRun: false }), parent);
      // A Claude Code parent is printed markers; its children receive the recomposed text.
      const requests = parent === "claude-code" ? await claudeChildRequests(runAt(p.runsRoot, "run.route"), initial.requests!) : initial.requests!;
      return { p, requests };
    });
    const extraction = await startRun("claude-code");
    const emission = await startRun("pi");

    expectParentIndependentIssuance(emission.requests, extraction.requests);

    // The reserved request structure and frozen packets are route-independent.
    expect(emission.requests.map(({ authority }) => [authority.requestId, authority.slotId, authority.role, authority.attempt,
      authority.contextDigest, authority.outputSlot]))
      .toEqual(extraction.requests.map(({ authority }) => [authority.requestId, authority.slotId, authority.role, authority.attempt,
        authority.contextDigest, authority.outputSlot]));
    for (const [{ authority }, issuedRequest] of extraction.requests.map((request, index) => [request, emission.requests[index]!.authority] as const)) {
      const packetPath = (handleRoot: string) => join(handleRoot, "contexts", `${authority.contextDigest}.json`);
      expect(readFileSync(packetPath(join(emission.p.root, "runs", "run.route"))))
        .toEqual(readFileSync(packetPath(join(extraction.p.root, "runs", "run.route"))));
      expect(issuedRequest.role).toBe(authority.role);
    }

    // The route delta on the wire is EXACTLY the descriptor line plus the
    // appended tool-primary instruction; every other task byte is identical
    // once the project-local run-directory paths are normalized away.
    for (const [extractionRequest, emissionRequest] of extraction.requests.map((request, index) => [request, emission.requests[index]!] as const)) {
      const extractionTask = normalizeRunRoot(extractionRequest.task, extraction.p.root);
      const emissionTask = normalizeRunRoot(emissionRequest.task, emission.p.root);
      expect(extractionTask).not.toContain(EMISSION_DESCRIPTOR_MARKER);
      const descriptor = parseEmissionDescriptor(emissionTask);
      expect(descriptor).toMatchObject({ kind: "issued", contextDigest: emissionRequest.authority.contextDigest,
        binding: { requestId: emissionRequest.authority.requestId, version: "v6" } });
      if (descriptor.kind !== "issued") throw new Error("a Pi-parented reviewer must mint an issued descriptor");
      expect(withoutEmissionRouteDelta(emissionTask, descriptor.binding, descriptor.contextDigest)).toBe(extractionTask);
      expect(emissionTask).toContain("calling the exact tool loom_emit_reviewer_payload exactly once");

      // The delivery joins survive on the emission route: the packet read
      // command still resolves the same issued v2 packet.
      expect(executePacketCommand(emissionRequest.task)).toMatchObject({ schemaVersion: 2, requestId: emissionRequest.authority.requestId });
      expect(executePacketCommand(extractionRequest.task)).toMatchObject({ schemaVersion: 2, requestId: extractionRequest.authority.requestId });
    }
  }, 120_000);

  it("keeps the archived v1 contract extraction-only under a Pi parent on the emission-qualified route (AD-7)", async () => {
    const p = project();
    mkdirSync(join(p.root, "src"), { recursive: true });
    writeFileSync(join(p.root, "src", "repair.mjs"), "export const repair = 1;\n");
    writeFileSync(join(p.root, "src", "types.ts"), "export type Fixture = string;\n");
    git(p.root, ["add", "src/repair.mjs", "src/types.ts"]);
    git(p.root, ["commit", "-qm", "fixture legacy scope"]);
    const legacy = await withFixturePiSession(p.root, async () => {
      const handle = value(createRunDirectory(p.runsRoot, "run.legacy"));
      const started = await startNativeLegacyReview(handle);
      if (!started.ok) throw new Error("fixture legacy issuance failed");
      return (started.action as Action).requests!;
    });

    // The control is genuinely exercised: every archived v1 request is issued
    // on the emission-qualified local route under a Pi parent.
    expect(legacy.map(({ authority }) => authority.harnessBinding.pi)).toEqual(legacy.map(() => LOCAL_PI_BINDING));

    for (const request of legacy) {
      // AD-7: the archived issued contract keeps its exact final-message
      // delivery; no tool is advertised although the route could emit.
      expectLegacyDelivery(Object.freeze({ kind: "spawn-batch", requests: Object.freeze([request]) }));
      expect(request.task).not.toContain(EMISSION_DESCRIPTOR_MARKER);
      expect(request.task).not.toContain("calling the exact tool loom_emit_reviewer_payload");
      expect(parseEmissionDescriptor(request.task).kind).toBe("absent");
    }
  }, 120_000);
});
