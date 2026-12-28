/**
 * What one reviewer request is delivered, by the descriptor its run is
 * registered under, what its stop keeps, and what a finished review attests of
 * the source its packets froze. Each case is a real Run Directory holding a real
 * registration, packet and publication; no facade process is started, so the
 * suite stays fast. The facade paths are the reviewer-protocol-*.integration
 * suites'.
 */
import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { buildReviewerContextPacket, encodeByteSection, type ByteSection, type ContextPacket } from "../../../../src/core/context-packets";
import type { AgentRequestAuthority } from "../../../../src/core/orchestration-contract";
import {
  REVIEWER_PROTOCOL_V2, REVIEWER_PROTOCOL_V6, WAVE_REVIEWER_PROTOCOL_V4, WAVE_REVIEWER_PROTOCOL_V5, waveRequestProtocol,
  type ReviewerProtocolDescriptor,
} from "../../../../src/core/reviewer-contract";
import {
  renderStandaloneFrozenSource, renderSuccessorFrozenSource, STANDALONE_FROZEN_SOURCE_SECTION,
} from "../../../../src/core/standalone-frozen-source";
import { freezeDiff, STANDALONE_FROZEN_DIFF_SECTION, STANDALONE_READ_COVERAGE_V1 } from "../../../../src/core/standalone-read-coverage";
import {
  reviewerPayloadKindLine, STANDALONE_V6_PAYLOAD_LINES, WAVE_V4_PAYLOAD_LINE, waveV5PayloadLines, waveV6PayloadLines,
} from "../../../../src/core/spawn-task-text";
import type { RegisteredWaveGateProgram } from "../../../../src/core/wave-gate-program";
import { parseRegistration, type RegisteredReviewProgram } from "../../../../src/handlers/helpers/programs/registration";
import { publishReviewInitialBatch } from "../../../../src/handlers/helpers/programs/request-publication";
import { readStandaloneReviewedSource } from "../../../../src/handlers/helpers/programs/standalone-evidence";
import { createRunDirectory, type RunDirHandle } from "../../../../src/orchestration/run-directory-handle";
import { agentRequestAuthority } from "../../../fixtures/agent-request-authority";
import { canonicalTempDir } from "../../../fixtures/canonical-temp-dir";
import { issuedStandaloneReview, STANDALONE_REVIEW_HEAD, STANDALONE_REVIEW_PATH, standaloneSourceSection } from "../../../fixtures/issued-standalone-review";
import { priorsOf, wavePacket, wavePacketInput } from "../../../fixtures/issued-wave-review";
import { captureNativeReview } from "../../../fixtures/native-review-capture";
import { value } from "../../../fixtures/parse-result";
import { disposeFixturePiSessions } from "../../../fixtures/pi-session";

const runsRoots: string[] = [];
afterEach(() => { disposeFixturePiSessions(); for (const root of runsRoots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** A real run under `registration`, and the publication of `authority`'s request over `packet`, which answers the task it issued. */
async function registeredRun(runId: string, registration: RegisteredReviewProgram, authority: AgentRequestAuthority, packet: ContextPacket):
  Promise<Readonly<{ handle: RunDirHandle; issue: () => Promise<string> }>> {
  const runsRoot = canonicalTempDir("loom-reviewer-delivery-");
  runsRoots.push(runsRoot);
  const handle = value(createRunDirectory(runsRoot, runId));
  value(await handle.registerProgram(registration));
  const issue = async (): Promise<string> => {
    const published = await publishReviewInitialBatch(handle,
      [{ authority, context: { digest: packet.digest, slot: { kind: "fixed-artifact-slot", path: `contexts/${packet.digest}.json` } } }],
      [packet], "reviewer-delivery", registration);
    if (!published.ok) throw new Error(published.message);
    const [request] = published.action.requests;
    if (request === undefined) throw new Error("publication issued no request");
    return request.task;
  };
  return { handle, issue };
}

const PRIORS = priorsOf(2);
const PRIOR_IDS = PRIORS.map(({ id }) => id);

/** The Wave run that issues `packet`, registered under `reviewerProtocol`, or as an archived v1 run without one. */
async function waveRun(reviewerProtocol: ReviewerProtocolDescriptor | null, packet: ContextPacket) {
  const program = { kind: "wave-gate", input: { wave: 1 }, taskIds: ["T1"], authorityDigest: "b".repeat(64) } as const;
  const registration: RegisteredWaveGateProgram = reviewerProtocol === null ? { schemaVersion: 1, ...program } : { schemaVersion: 2, reviewerProtocol, ...program };
  const authority = agentRequestAuthority("run.wave-reviewer-protocol", { requestId: packet.requestId, contextDigest: packet.digest });
  return { authority, ...await registeredRun("run.wave-reviewer-protocol", registration, authority, packet) };
}

describe("a Wave reviewer's delivery", () => {
  it.each([
    [REVIEWER_PROTOCOL_V2, reviewerPayloadKindLine(false)],
    [WAVE_REVIEWER_PROTOCOL_V4, WAVE_V4_PAYLOAD_LINE],
    [WAVE_REVIEWER_PROTOCOL_V5, waveV5PayloadLines(PRIOR_IDS)],
    [REVIEWER_PROTOCOL_V6, waveV6PayloadLines(PRIOR_IDS)],
  ] as const)("states the payload of the version its run registered, over the issued priors: $version", async (reviewerProtocol, payloadLines) => {
    const { issue } = await waveRun(reviewerProtocol, wavePacket(PRIORS, reviewerProtocol, 1));
    const task = await issue();
    expect(task).toContain(payloadLines);
    expect(task).not.toContain("LOOM_READ_COVERAGE");
  });

  it.each(["claude", "pi"] as const)("%s: a stop whose packet the engine cannot read keeps the answer and succeeds; the run refuses it later (ADR-0206)", async (harness) => {
    const { fixedContext: [authoritySection], ...input } = wavePacketInput(PRIORS, 1);
    const packet = value(buildReviewerContextPacket({ ...input, fixedContext: [authoritySection!] }, waveRequestProtocol(REVIEWER_PROTOCOL_V6, PRIOR_IDS)));
    const { handle, authority, issue } = await waveRun(REVIEWER_PROTOCOL_V6, packet);
    // The request is stored before its task is rendered, and only the rendering refuses.
    await expect(issue()).rejects.toThrow("no readable frozen source to check citations against: it carries none");

    const answer = "the reviewer's whole answer";
    const stopped = await captureNativeReview(handle.identity.runsRoot, handle, authority, harness, [answer], []);
    expect(stopped.captured, stopped.diagnostic).toBe(true);
    expect(Buffer.from(value(handle.readTranscriptBytes(authority))).toString()).toBe(answer);
  });

  it("still joins an archived v1 request at its Claude Code stop, which settles the Task itself, and keeps the answer it refuses", async () => {
    const mismatch = "registration and issued request protocol must agree";
    const { handle, authority, issue } = await waveRun(null, wavePacket(PRIORS, REVIEWER_PROTOCOL_V6, 1));
    await expect(issue()).rejects.toThrow(mismatch);
    const stopped = await captureNativeReview(handle.identity.runsRoot, handle, authority, "claude", ["an answer"], []);
    expect(JSON.parse(stopped.diagnostic)).toEqual({ kind: "error", message: mismatch });
    expect(Buffer.from(value(handle.readTranscriptBytes(authority))).toString()).toBe("an answer");
  });
});

const section = (label: string, text: string): ByteSection => value(encodeByteSection(label, text));
const DIFF = section(STANDALONE_FROZEN_DIFF_SECTION, JSON.stringify(freezeDiff({ baseRevision: STANDALONE_REVIEW_HEAD, headRevision: STANDALONE_REVIEW_HEAD,
  files: [{ path: STANDALONE_REVIEW_PATH, base: { kind: "text", text: "old line\n" }, head: { kind: "text", text: "one line\n" } }] })));

/** The standalone review of {@link issuedStandaloneReview}, registered in a real run; `readCoverage` registers its read obligation. */
async function standaloneRun(descriptor: typeof REVIEWER_PROTOCOL_V2 | typeof REVIEWER_PROTOCOL_V6, sections: readonly ByteSection[], readCoverage: boolean) {
  const { runId, packets, registration: plain, authority } = issuedStandaloneReview(descriptor, "run.standalone-delivery", sections);
  const registration = readCoverage ? value(parseRegistration({ ...plain, readCoverage: STANDALONE_READ_COVERAGE_V1 })) : plain;
  return { registration, ...await registeredRun(runId, registration, authority.roster.orderedSlots[0].attempts[0], packets[0]) };
}

describe.each([
  { descriptor: REVIEWER_PROTOCOL_V2, payloadLines: reviewerPayloadKindLine(true) },
  { descriptor: REVIEWER_PROTOCOL_V6, payloadLines: STANDALONE_V6_PAYLOAD_LINES },
] as const)("a standalone reviewer's delivery under v$descriptor.version", ({ descriptor, payloadLines }) => {
  it("names every frozen diff its run obliges it to read", async () => {
    const task = await (await standaloneRun(descriptor, [standaloneSourceSection(), DIFF], true)).issue();
    expect(task).toContain(`${payloadLines}LOOM_READ_COVERAGE: every-frozen-diff-unit\n`);
    expect(task).toMatch(new RegExp(`^- ${STANDALONE_REVIEW_PATH}: \\d+ units, 1 page\\(s\\)$`, "m"));
  });

  it("obliges no reading when its run registered none, even beside a frozen diff", async () => {
    const task = await (await standaloneRun(descriptor, [standaloneSourceSection(), DIFF], false)).issue();
    expect(task).toContain(payloadLines);
    expect(task).not.toContain("LOOM_READ_COVERAGE");
  });

  it("is refused when its run obliges a diff its packet does not hold", async () => {
    const { issue } = await standaloneRun(descriptor, [standaloneSourceSection()], true);
    await expect(issue()).rejects.toThrow(/read-coverage delivery requires the request's frozen diff: context [0-9a-f]{64} has no single standalone-frozen-diff section/);
  });

  it("attests the exact frozen source its packets hold", async () => {
    const { handle, registration, issue } = await standaloneRun(descriptor, [standaloneSourceSection()], false);
    await issue();
    expect(readStandaloneReviewedSource(handle, registration)).toMatchObject({ ok: true, value: {
      schemaVersion: 1, headRevision: STANDALONE_REVIEW_HEAD, files: [{ path: STANDALONE_REVIEW_PATH, kind: "file", byteLength: "one line\n".length }] } });
  });

  /** `unreadable` is why no citation can be checked against the text: a v6 reviewer is not sent out over it (ADR-0206). */
  it.each<[string, string, string, string | null]>([
    ["text that is not JSON", "not json", "is invalid: ", "is not UTF-8 JSON (SyntaxError)"],
    ["no frozen source", "{}", "is malformed: ", "has an invalid schema"],
    ["a successor's frozen source", renderSuccessorFrozenSource(STANDALONE_REVIEW_HEAD, []), "has schema version 2, not 1", "has schema version 2, not 1"],
    ["a frozen source that leaves out the scoped file", renderStandaloneFrozenSource(STANDALONE_REVIEW_HEAD, []), "does not match the registered scope", null],
  ])("attests nothing over %s", async (_name, text, problem, unreadable) => {
    const { handle, registration, issue } = await standaloneRun(descriptor, [section(STANDALONE_FROZEN_SOURCE_SECTION, text)], false);
    if (descriptor.version === 6 && unreadable !== null) {
      const refusal = `no readable frozen source to check citations against: ${STANDALONE_FROZEN_SOURCE_SECTION} ${unreadable} (request `;
      await expect(issue()).rejects.toThrow(refusal);
      expect(readStandaloneReviewedSource(handle, registration)).toEqual({ ok: false, message: expect.stringContaining(refusal) });
      return;
    }
    expect(await issue()).toContain(payloadLines);
    expect(readStandaloneReviewedSource(handle, registration))
      .toEqual({ ok: false, message: expect.stringContaining(`${STANDALONE_FROZEN_SOURCE_SECTION} context section ${problem}`) });
  });
});
