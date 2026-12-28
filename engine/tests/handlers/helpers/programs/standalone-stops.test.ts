/**
 * Where a standalone review stops: a restart that is refused (ADR-0204), and a
 * resume or an inspection of what the run stores. Each in process over one
 * real Run Directory; the integration suites cover the same through the helper.
 */
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseEffectId, type AgentRequestAuthority } from "../../../../src/core/orchestration-contract";
import { reduceStandaloneReviewMachine, startStandaloneReviewMachine } from "../../../../src/core/standalone-review";
import { serializeStandaloneReviewMachineState } from "../../../../src/core/standalone-review-checkpoint";
import { parsedAuthority, type RegisteredStandaloneProgram } from "../../../../src/handlers/helpers/programs/registration";
import { standaloneAuthorityInForce } from "../../../../src/handlers/helpers/programs/reviewer-protocol-resolution";
import { storedRequestPacket } from "../../../../src/handlers/helpers/programs/slot-restart-requests";
import type { RunDirHandle } from "../../../../src/orchestration/run-directory-handle";
import {
  actionOf, answer, artifacts, CLEAN, DISK_FULL, exhaustedOverUnreadableSource, inspect, issuedReview, pathIn, read, restart, restarted, restoring, resume, stopAtReviewer, stopAtVerifier, useInProcessReviews, withPorts, type InProcessReview,
} from "../../../fixtures/in-process-standalone-review";
import { present, value } from "../../../fixtures/parse-result";
import { restartedOver } from "../../../fixtures/slot-restart";

useInProcessReviews();

const exhaustedReviewer = restoring(stopAtReviewer);
const issued = restoring(async () => ({ of: await issuedReview() }));

/** The stored packet that attempt `wanted` of `slot` was asked with. */
function askedWith({ handle }: InProcessReview, slot: AgentRequestAuthority, wanted: number): string {
  const request = value(handle.readIssuedRequests()).find(({ slotId, attempt }) => slotId === slot.slotId && attempt === wanted);
  return `contexts/${present("the request", request).contextDigest}.json`;
}
/** `of` over `ports`, which ask at each call whether they still work: they do for as many calls as one resume makes. */
async function brokenAfterResume(of: InProcessReview, ports: (works: () => boolean) => Partial<RunDirHandle>): Promise<InProcessReview> {
  let calls = 0;
  await resume(withPorts(of, ports(() => { calls += 1; return true; })));
  return withPorts(of, ports(() => { calls -= 1; return calls >= 0; }));
}
/** Ports whose records of restarts, or whose issued requests, are read as `broken` once they no longer work. */
const recordsAre = ({ handle }: InProcessReview, broken: ReturnType<RunDirHandle["readArtifactBytes"]>) => (works: () => boolean): Partial<RunDirHandle> =>
  ({ readArtifactBytes: (...asked) => works() ? handle.readArtifactBytes(...asked) : broken });
const requestsAre = ({ handle }: InProcessReview, broken: ReturnType<RunDirHandle["readIssuedRequests"]>) => (works: () => boolean): Partial<RunDirHandle> =>
  ({ readIssuedRequests: () => works() ? handle.readIssuedRequests() : broken });

describe("a restart that is refused", () => {
  it("is one of a review with nothing exhausted, before and after a restart", async () => {
    const nothing = { ok: false, message: "run review-1 has no reviewer or verifier whose both attempts were refused, so there is nothing to restart; resume it" };
    expect(await restart((await issued()).of)).toEqual(nothing);
    expect(await restart((await restarted(await exhaustedReviewer())).of)).toEqual(nothing);
    expect(await restart((await restarted(await stopAtVerifier())).of)).toEqual(nothing);
  });

  it("is one of a review that cannot be resumed", async () => {
    const { of } = await exhaustedReviewer();
    writeFileSync(pathIn(of, "checkpoint.json"), "{}");
    const stopped = await resume(of);
    expect(stopped).toEqual({ ok: false, message: expect.stringMatching(/\S/u) });
    expect(await restart(of)).toEqual(stopped);
  });

  it.each([1, 2])("is one of a slot whose attempt %i was asked what can no longer be read", async (wanted) => {
    const { of, slot } = await exhaustedReviewer();
    rmSync(pathIn(of, askedWith(of, slot, wanted)));
    expect(await restart(of)).toEqual({ ok: false, message: expect.stringMatching(new RegExp(`^slot ${slot.slotId} was not restarted: .*context`, "u")) });
    expect(artifacts(of, "slot-restarts")).toEqual([]);
  });

  it("is one of a reviewer whose citations could not be checked against its packet, and spends no restart (ADR-0206)", async () => {
    const { of, slot } = await exhaustedOverUnreadableSource();
    const packets = () => readdirSync(pathIn(of, "contexts"));
    const [before, checkpoint] = [packets(), read(of, "checkpoint.json")];
    expect(actionOf(await resume(of))).toMatchObject({ kind: "blocked", diagnostic: { kind: "terminal-blocked" } });
    expect(await restart(of)).toEqual({ ok: false, message: `slot ${slot.slotId} was not restarted: the reviewer packet carries no readable frozen source to check citations against: ` +
      `standalone-frozen-source has an invalid schema (request ${slot.requestId}, role ${slot.role}, Context Packet ${slot.contextDigest})` });
    expect(artifacts(of, "slot-restarts")).toEqual([]);
    expect(packets()).toEqual(before);
    expect(read(of, "checkpoint.json")).toBe(checkpoint);
  });

  it("is one whose fresh packets, or whose record, cannot be kept", async () => {
    const { of, slot } = await exhaustedReviewer();
    const notKept = { ok: false, message: `slot ${slot.slotId} was not restarted: the disk is full` };
    expect(await restart(withPorts(of, { publishContext: async () => DISK_FULL }))).toEqual(notKept);
    expect(await restart(withPorts(of, { publishArtifactSet: async () => DISK_FULL }))).toEqual(notKept);
    expect(artifacts(of, "slot-restarts")).toEqual([]);
  });

  it("is one of a run whose records can no longer be read once it was resumed", async () => {
    const { of, slot } = await exhaustedReviewer();
    expect(await restart(await brokenAfterResume(of, recordsAre(of, DISK_FULL))))
      .toEqual({ ok: false, message: `slot ${slot.slotId} was not restarted: slot-restarts/1.json is unreadable: the disk is full` });
    expect(await restart(await brokenAfterResume(of, requestsAre(of, DISK_FULL))))
      .toEqual({ ok: false, message: `slot ${slot.slotId} was not restarted: the disk is full` });
    expect(await restart(await brokenAfterResume(of, requestsAre(of, { ok: true, value: [] }))))
      .toEqual({ ok: false, message: expect.stringMatching(new RegExp(`^slot ${slot.slotId} was not restarted: exhausted slot ${slot.slotId} is not on record: .`, "u")) });
  });

  it("is one past the most restarts a run records", async () => {
    const { of, slot } = await exhaustedReviewer();
    const [exhausted] = value(parsedAuthority(of.registration)).registered.roster.orderedSlots;
    const record = Buffer.from(JSON.stringify(restartedOver(exhausted, ["a".repeat(64), "b".repeat(64)])));
    expect(await restart(await brokenAfterResume(of, recordsAre(of, { ok: true, value: record }))))
      .toEqual({ ok: false, message: `slot ${slot.slotId} was not restarted: this run has restarted 32 slots, the most one run allows; start a new review` });
  });

  it("says that the slot was restarted when the review could not be driven on after it", async () => {
    const { of, slot } = await exhaustedReviewer();
    const publishArtifactSet: RunDirHandle["publishArtifactSet"] = async (files) =>
      files.some(({ relativePath }) => String(relativePath).startsWith("slot-restarts/")) ? of.handle.publishArtifactSet(files) : DISK_FULL;
    expect(await restart(withPorts(of, { publishArtifactSet })))
      .toEqual({ ok: false, message: `the disk is full (restarted before that, and still so: ${slot.slotId})` });
    expect(artifacts(of, "slot-restarts")).toHaveLength(1);
  });
});

describe("the packet a request was issued with", () => {
  it("is a successor's own only for a reviewer of a successor", async () => {
    const { of: { handle, registration, reviewer } } = await issued();
    const from = (store: string) => () => ({ ok: false, error: { kind: "invalid-run-directory", field: "context", message: store } }) as const;
    const stores = { ...handle, readContext: from("contexts"), readStandaloneSuccessorContext: from("successor contexts") };
    const successor = { ...registration, schemaVersion: 3 } as unknown as RegisteredStandaloneProgram;
    const verifier = { ...reviewer, program: "refutation-panel" } as AgentRequestAuthority;
    expect(storedRequestPacket(stores, reviewer, successor)).toEqual({ ok: false, message: "successor contexts" });
    expect(storedRequestPacket(stores, reviewer, registration)).toEqual({ ok: false, message: "contexts" });
    expect(storedRequestPacket(stores, verifier, successor)).toEqual({ ok: false, message: "contexts" });
  });
});

describe("a review as its run stores it", () => {
  it("is done once its result is published, whatever it was resumed from", async () => {
    const { of } = await issued();
    await answer(of, of.reviewer, CLEAN);
    const done = await resume(of);
    expect(actionOf(done)).toMatchObject({ kind: "done" });
    expect(await resume(of)).toEqual(done);
    expect(await inspect(of)).toMatchObject({ ok: true, value: { kind: "done" } });
    writeFileSync(pathIn(of, "checkpoint.json"), JSON.stringify({ ...JSON.parse(read(of, "checkpoint.json")), kind: "ready-to-finalize" }));
    expect(await inspect(of)).toMatchObject({ ok: true, value: { kind: "ready-to-finalize" } });
    expect(await resume(of)).toEqual(done);
    rmSync(pathIn(of, "result.json"));
    expect(await inspect(of)).toEqual({ ok: false, message: expect.stringContaining("published standalone result") });
  });

  it("goes no further from a state that no resume drives, and says which", async () => {
    const { of } = await issued();
    const started = startStandaloneReviewMachine(value(parsedAuthority(of.registration)).registered);
    writeFileSync(pathIn(of, "checkpoint.json"), serializeStandaloneReviewMachineState(started));
    expect(await resume(of)).toEqual({ ok: false, message: "unsupported standalone resume state preparing" });

    const { runId } = of.handle;
    const effectId = value(parseEffectId("effect:publish"));
    const blocked = value(reduceStandaloneReviewMachine(started, {
      kind: "recoverable-effect-failed",
      diagnostic: { kind: "effect-blocked", category: "infrastructure-failure", runId, effectId, message: "disk unavailable",
        retry: { kind: "infrastructure", eligible: true, consumesSemanticAttempt: false }, recovery: { kind: "retry-effect", effectId } },
      intent: { kind: "reserve-agent-requests", effectId, runId, requests: [of.reviewer] },
    }));
    writeFileSync(pathIn(of, "checkpoint.json"), serializeStandaloneReviewMachineState(blocked));
    expect(actionOf(await resume(of))).toMatchObject({ kind: "blocked", runId, diagnostic: { kind: "recoverable-blocked", diagnostic: { message: "disk unavailable" } } });
  });

  it("is under no authority when its registration freezes none", async () => {
    const { of: { handle, registration } } = await issued();
    expect(standaloneAuthorityInForce(handle, { ...registration, authority: {} } as RegisteredStandaloneProgram)).toEqual({ ok: false, message: expect.stringMatching(/\S/u) });
  });

  it("is read by nobody whose checkpoint is unreadable, or who names another registration", async () => {
    const { of } = await exhaustedReviewer();
    const other = { ...of, registration: { ...of.registration, input: { ...of.registration.input, dryRun: true } } as RegisteredStandaloneProgram };
    const foreign = { ok: false, message: "standalone registration differs from independently parsed durable program authority" };
    expect(await resume(other)).toEqual(foreign);
    expect(await inspect(other)).toEqual(foreign);
    writeFileSync(pathIn(of, "checkpoint.json"), "{}");
    const unreadable = { ok: false, message: expect.stringMatching(/^(?!.*cannot be inspected safely).*checkpoint/u) };
    expect(await resume(of)).toEqual(unreadable);
    expect(await inspect(of)).toEqual(unreadable);
  });
});
