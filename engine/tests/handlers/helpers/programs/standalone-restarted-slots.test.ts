/**
 * A standalone review past the restart of an exhausted slot (ADR-0204), each
 * step in process over one real Run Directory. The `standalone-restart*`
 * integration suites drive the same restart through the helper, over a real
 * branch and with several reviewers.
 */
import { rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { CURRENT_PI_CATALOG } from "../../../../src/core/model-profiles";
import { slotRestarts } from "../../../../src/core/orchestration-contract";
import { restartCommand } from "../../../../src/core/standalone-slot-restart";
import { publicationResolver } from "../../../../src/handlers/helpers/programs/durable-requests";
import { durablePanelRequests, standaloneRefutationPreparation } from "../../../../src/handlers/helpers/programs/standalone-evidence";
import {
  actionOf, answer, artifacts, asked, askedOf, ballot, CLEAN, DISK_FULL, inspect, judgedBy, pathIn, read, replayedRun, restarted, restoring, resume, reviewWithPanel, stopAtReviewer, stopAtVerifier, useInProcessReviews, withPorts, type InProcessReview,
} from "../../../fixtures/in-process-standalone-review";
import { narrowed, value } from "../../../fixtures/parse-result";

useInProcessReviews();

const replay = ({ handle, registration }: InProcessReview) => replayedRun(handle, registration);
const exhaustedReviewer = restoring(stopAtReviewer);
const restartedReviewer = restoring(async () => restarted(await exhaustedReviewer()));
const restartedVerifier = restoring(async () => restarted(await stopAtVerifier()));

describe("a review stopped at an exhausted slot", () => {
  it.each([
    ["reviewer", stopAtReviewer, { kind: "terminal-blocked" }],
    ["verifier", stopAtVerifier, { kind: "refutation-verifier-exhausted" }],
  ])("says how its %s gets a fresh one, on every resume", async (_who, exhausted, diagnostic) => {
    const { of, stopped } = await exhausted();
    expect(actionOf(stopped)).toMatchObject({ kind: "blocked", diagnostic: { ...diagnostic, restart: restartCommand(dirname(of.handle.runDirectory), of.handle.runDirectory) } });
    expect(await resume(of)).toEqual(stopped);
  });

  it("names the verifier's slot and retry when it never answered either attempt", async () => {
    const { of, panel: [first, ...others] } = await reviewWithPanel();
    for (const verifier of others) await answer(of, verifier, ballot(of, verifier, "upheld"));
    value(await of.handle.rejectCapture(first, "agent-failed: it stopped"));
    const [retry] = askedOf(await resume(of));
    value(await of.handle.rejectCapture(retry, "agent-failed: it stopped again"));
    expect(actionOf(await resume(of))).toMatchObject({ kind: "blocked", diagnostic: {
      kind: "refutation-verifier-exhausted", slotId: first.slotId, requestId: retry.requestId, message: expect.stringContaining("it stopped again") } });
  });
});

describe("a restarted reviewer", () => {
  it("is told what was refused, answers in the replaced one's place, and is proved again from the captures", async () => {
    const { of, fresh } = await restartedReviewer();
    const again = asked(await resume(of));
    expect(again.map(({ authority }) => authority)).toEqual([fresh]);
    expect(again[0]?.task).toContain("Before the restart, attempt 1: ");
    expect(again[0]?.task).toContain("Before the restart, attempt 2: ");
    expect(await inspect(of)).toMatchObject({ ok: true, value: { kind: "awaiting-results", pending: [{ slotId: fresh.slotId, expectedAttempt: 1 }] } });

    await answer(of, fresh, CLEAN);
    expect(actionOf(await resume(of))).toMatchObject({ kind: "done" });
    expect(JSON.parse(read(of, "result.json"))).toMatchObject({ restarted_slots: [{ slot_id: fresh.slotId, role: "code-reviewer", restarts: 1 }] });
    expect(await inspect(of)).toMatchObject({ ok: true });
    expect(actionOf(await resume(of))).toMatchObject({ kind: "done" });
    expect(replay(of)).toMatchObject({ ok: true, json: read(of, "result.json") });
  });

  it("is in force after a crash before the checkpoint moved on, and the next resume moves it", async () => {
    const exhausted = await exhaustedReviewer();
    const { of } = exhausted;
    const checkpoint = read(of, "checkpoint.json");
    const { fresh } = await restarted(exhausted);
    writeFileSync(pathIn(of, "checkpoint.json"), checkpoint);
    expect(await inspect(of)).toMatchObject({ ok: true, value: { kind: "awaiting-results" } });
    expect(read(of, "checkpoint.json")).toBe(checkpoint);
    expect(askedOf(await resume(of))).toEqual([fresh]);
    expect(JSON.parse(read(of, "checkpoint.json"))).toMatchObject({ kind: "awaiting-results" });
  });

  it("is in force without a checkpoint", async () => {
    const { of, fresh } = await restartedReviewer();
    rmSync(pathIn(of, "checkpoint.json"));
    expect(askedOf(await resume(of))).toEqual([fresh]);
  });

  it("is not asked when what was refused before it is not on record", async () => {
    const { of, slot } = await restartedReviewer();
    expect(await resume(withPorts(of, { readEvents: async () => [] }))).toEqual({ ok: false, message: expect.stringMatching(new RegExp(`^standalone attempt-1 request ${slot.requestId} has no durable rejection record`, "u")) });
  });

  it("proves no result without its own published request", async () => {
    const { of, fresh, own } = await restartedReviewer();
    await answer(of, fresh, CLEAN);
    await resume(of);
    rmSync(pathIn(of, own));
    expect(replay(of)).toEqual({ ok: false, message: expect.stringContaining("publication") });
  });
});

describe.each([
  ["reviewer", restartedReviewer, /^durable publication receipt is invalid: /u],
  // The checkpoint of a panel holds the reviewer's answer, whose proof already reads every publication of the run.
  ["verifier", restartedVerifier, /^malformed-result-boundary$/u],
])("the published request of a restarted %s", (_who, reviewed, damaged) => {
  it("is published by the next resume when a crash left it out", async () => {
    const { of, fresh, own } = await reviewed();
    const published = read(of, own);
    rmSync(pathIn(of, own));
    expect(askedOf(await resume(of))).toEqual([fresh]);
    expect(read(of, own)).toBe(published);
    // Once it is there, nothing is published again.
    expect(askedOf(await resume(withPorts(of, { publishArtifactSet: async () => DISK_FULL })))).toEqual([fresh]);
  });

  it("stops the review when it is damaged, cannot be asked again, or cannot be published", async () => {
    const { of, fresh, own } = await reviewed();
    writeFileSync(pathIn(of, own), "{}");
    expect(await resume(of)).toEqual({ ok: false, message: expect.stringMatching(damaged) });
    rmSync(pathIn(of, own));
    expect(await resume(withPorts(of, { publishArtifactSet: async () => DISK_FULL }))).toEqual({ ok: false, message: "the disk is full" });
    rmSync(pathIn(of, `contexts/${fresh.contextDigest}.json`));
    expect(await resume(of)).toEqual({ ok: false, message: expect.stringContaining("context") });
  });

  it("is of no use over a record of the restart that cannot be read", async () => {
    const { of } = await reviewed();
    writeFileSync(artifacts(of, "slot-restarts")[0]!, "{}");
    const unreadable = { ok: false, message: expect.stringMatching(/^slot-restarts\/1\.json is unreadable: /u) };
    expect(await resume(of)).toEqual(unreadable);
    expect(await inspect(of)).toEqual(unreadable);
  });
});

describe("a restarted verifier", () => {
  it("is counted in the replaced one's place, and its result is proved again from the captures", async () => {
    const { of, slot, fresh, own } = await restartedVerifier();
    expect(judgedBy(of, fresh)).toEqual(judgedBy(of, slot));
    // Its first answer is refused as well, so the retry of the fresh slot is what counts.
    await answer(of, fresh, "{}");
    const [retry] = askedOf(await resume(of));
    expect(retry).toMatchObject({ slotId: fresh.slotId, attempt: 2 });
    await answer(of, retry, ballot(of, retry, "upheld"));
    expect(actionOf(await resume(of))).toMatchObject({ kind: "done" });
    expect(JSON.parse(read(of, "result.json"))).toMatchObject({
      surviving_critical_findings: [{}],
      restarted_slots: [{ slot_id: fresh.slotId, role: "review-verifier-agent", lens: judgedBy(of, slot).lens, restarts: 1 }],
    });
    expect(replay(of)).toMatchObject({ ok: true, json: read(of, "result.json") });
    rmSync(pathIn(of, own));
    expect(replay(of)).toEqual({ ok: false, message: "standalone refutation publication authority is absent" });
  });

  it("is in the panel in force and not in the one issued", async () => {
    const { of, slot, fresh, own } = await restartedVerifier();
    const { authority, aggregate, refutationAuthority } = await awaitingRefutation(of);
    const prepared = standaloneRefutationPreparation(of.handle, authority, aggregate, refutationAuthority, CURRENT_PI_CATALOG);
    const { issued, inForce, restarts } = prepared;
    expect(issued.inputs.map(({ authority: request }) => request)).toContainEqual(slot);
    expect(inForce.inputs.map(({ authority: request }) => request)).toEqual(issued.inputs.map(({ authority: request }) => request.slotId === slot.slotId ? fresh : request));
    expect(inForce.retryInputs.filter(({ input }) => slotRestarts(input.authority.slotId) > 0)).toMatchObject([{ input: { authority: { slotId: fresh.slotId, attempt: 2 } } }]);
    expect(issued.refutationAuthority).toEqual(refutationAuthority);
    expect(inForce.refutationAuthority.verifierRoster.orderedSlots.map(({ slotId }) => slotId)).toContain(fresh.slotId);
    expect(issued.frozen).not.toEqual(inForce.frozen);
    expect(restarts).toMatchObject([{ replaced: slot.slotId, slot: { slotId: fresh.slotId } }]);

    const requests = () => durablePanelRequests(of.handle, prepared, publicationResolver(of.handle));
    expect(requests()).toMatchObject({ kind: "found", requests: inForce.inputs });
    rmSync(pathIn(of, own));
    expect(requests()).toEqual({ kind: "absent" });
  });

  it("is refused over another Context Packet than the one it replaces", async () => {
    const { of, fresh } = await restartedVerifier();
    const [record] = artifacts(of, "slot-restarts");
    writeFileSync(record!, read(of, "artifacts/slot-restarts/1.json").replace(fresh.contextDigest, "0".repeat(64)));
    expect(await resume(of)).toEqual({ ok: false, message: expect.stringContaining("was recorded over another Context Packet") });
  });
});

/** The checkpointed state of a review whose panel is asked. */
async function awaitingRefutation(of: InProcessReview) {
  return narrowed("a review that awaits its panel", value(narrowed("an inspected state", await inspect(of), (seen) => seen.ok)), (state) => state.kind === "awaiting-refutation");
}

describe("the panel of a review", () => {
  it("is never prepared for another run's review", async () => {
    const { of } = await reviewWithPanel();
    const { aggregate, refutationAuthority } = await awaitingRefutation(of);
    const { authority } = await awaitingRefutation((await reviewWithPanel("review-2")).of);
    expect(() => standaloneRefutationPreparation(of.handle, authority, aggregate, refutationAuthority, CURRENT_PI_CATALOG))
      .toThrow("standalone aggregate and frozen standalone authority belong to different runs");
  });

  it("is not prepared over a record of a restart that cannot be read", async () => {
    const { of } = await restartedVerifier();
    const { authority, aggregate, refutationAuthority } = await awaitingRefutation(of);
    const { handle } = withPorts(of, { readArtifactBytes: () => DISK_FULL });
    expect(() => standaloneRefutationPreparation(handle, authority, aggregate, refutationAuthority, CURRENT_PI_CATALOG))
      .toThrow("slot-restarts/1.json is unreadable: the disk is full");
  });

  it("is proved from its first batch alone when no verifier was restarted", async () => {
    const { of, panel } = await reviewWithPanel();
    for (const verifier of panel) await answer(of, verifier, ballot(of, verifier, "refuted"));
    expect(actionOf(await resume(of))).toMatchObject({ kind: "done" });
    expect(replay(of)).toMatchObject({ ok: true, json: read(of, "result.json") });
  });
});
