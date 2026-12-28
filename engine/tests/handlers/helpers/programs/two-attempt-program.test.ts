/** The drive two programs share, through its own exports: what a run whose record no longer fits it, or cannot be read, comes to. */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildContextPacket, encodeByteSection } from "../../../../src/core/context-packets";
import { parseRequestId } from "../../../../src/core/orchestration-contract";
import { success } from "../../../../src/core/orchestration-contract/identity";
import { registerPanelJudging } from "../../../../src/core/panel-judging";
import { decideSlot, slotIdentities, slotRequestIds } from "../../../../src/core/two-attempt-slots";
import { deriveSlotsOutcome, driveSlots, writeOnce, type TwoAttemptProgram } from "../../../../src/handlers/helpers/programs/two-attempt-program";
import { createRunDirectory } from "../../../../src/orchestration/run-directory-handle";
import { canonicalTempDir } from "../../../fixtures/canonical-temp-dir";
import { value } from "../../../fixtures/parse-result";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const RUN = "run.two-attempts";

/** One slot whose two attempts are given `brief` to read. */
function program(brief: string, slotId = "slot-1"): TwoAttemptProgram<string, string> {
  const packet = (attempt: 1 | 2) => value(buildContextPacket({
    requestId: value(parseRequestId(slotRequestIds("slot-1")[attempt - 1])), role: "arch-judge-agent", requiredSkill: "none", outputContract: "one word",
    fixedContext: [value(encodeByteSection("brief", brief))], variableContext: [],
  }));
  const packets = [packet(1), packet(2)] as const;
  return {
    label: "two-attempts", blockedAs: "architecture-panel-blocked",
    plans: [{ slot: "slot-1", packets, identities: slotIdentities({ runId: RUN, program: "architecture-panel", role: "arch-judge-agent" }, slotId,
      [packets[0].digest, packets[1].digest]) }],
    decide: (slot, first, retry) => decideSlot(slot, (text) => success(text), first, retry),
    retryAppendix: (diagnostic) => ({ kind: "panel-judge-retry", diagnostic }),
  };
}

/** A run whose first batch was issued by `program("first words")`. */
async function issuedRun() {
  const root = canonicalTempDir("loom-two-attempts-");
  roots.push(root);
  const handle = value(createRunDirectory(root, RUN));
  value(await handle.registerProgram(registerPanelJudging(handle.runId, { schemaVersion: 1, manifest: "m/manifest.json", designers: 2 },
    [{ path: "manifest.json", digest: "a".repeat(64) }])));
  const issued = program("first words");
  const outcome = await deriveSlotsOutcome(handle, issued);
  if (!outcome.ok || outcome.value.kind !== "unpublished") throw new Error(JSON.stringify(outcome));
  const never = () => { throw new Error("nothing is complete"); };
  expect(await driveSlots(handle, issued, outcome.value, never)).toMatchObject({ ok: true, action: { kind: "spawn-batch" } });
  return { root, handle, issued };
}

describe("deriveSlotsOutcome", () => {
  it("still owes the spawn it issued", async () => {
    const { handle, issued } = await issuedRun();
    expect(await deriveSlotsOutcome(handle, issued)).toMatchObject({ ok: true, value: { kind: "awaiting", slots: [{ attempt: 1 }] } });
  });

  it("refuses a run issued over other words, as an engine that changed them since would find it", async () => {
    const { handle } = await issuedRun();
    expect(await deriveSlotsOutcome(handle, program("other words")))
      .toEqual({ ok: false, message: "recorded request slot-1:1 differs from its slot's deterministic request" });
  });

  it("refuses a slot no request can be minted for", async () => {
    const { handle } = await issuedRun();
    expect(await deriveSlotsOutcome(handle, program("first words", "no slot id")))
      .toMatchObject({ ok: false, message: expect.stringMatching(/^slot no slot id cannot be minted: /) });
  });

  it("refuses captured attempts it cannot list", async () => {
    const { root, handle, issued } = await issuedRun();
    const transcripts = join(handle.runDirectory, "transcripts");
    renameSync(transcripts, join(root, "moved"));
    writeFileSync(transcripts, "not a directory");
    expect(await deriveSlotsOutcome(handle, issued)).toMatchObject({ ok: false, message: expect.stringContaining("cannot inspect captured attempts safely") });
  });
});

describe("writeOnce", () => {
  it("writes once, converges on the same bytes, and refuses others and a place it cannot write", () => {
    const root = canonicalTempDir("loom-write-once-");
    roots.push(root);
    const path = join(root, "result.json");
    for (let i = 0; i < 2; i += 1) expect(writeOnce(path, Buffer.from("one"))).toEqual({ ok: true, value: undefined });
    expect(writeOnce(path, Buffer.from("two"))).toEqual({ ok: false, message: `${path} already holds a different result` });
    expect(readFileSync(path, "utf8")).toBe("one");
    expect(writeOnce(join(root, "absent", "result.json"), Buffer.from("one"))).toMatchObject({ ok: false, message: expect.stringContaining("ENOENT") });
    mkdirSync(join(root, "directory"));
    expect(writeOnce(join(root, "directory"), Buffer.from("one")).ok).toBe(false);
  });
});
