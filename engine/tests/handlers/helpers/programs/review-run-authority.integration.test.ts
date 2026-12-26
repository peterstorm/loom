/** What a review run's own records say of its answers (ADR-0195), over a real Wave Gate and over bare registrations. */
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BASE_WAVE_REVIEW_AGENTS } from "../../../../src/core/agent-catalog-projections";
import { parseRegisteredFacadeProgram } from "../../../../src/handlers/helpers/programs/registration";
import { readReviewRunAuthority } from "../../../../src/handlers/helpers/programs/review-run-authority";
import { createRunDirectory, type RunDirHandle } from "../../../../src/orchestration/run-directory-handle";
import { readRunReviews } from "../../../../src/orchestration/run-reviews";
import { agentRequestAuthority } from "../../../fixtures/agent-request-authority";
import { canonicalTempDir } from "../../../fixtures/canonical-temp-dir";
import { value } from "../../../fixtures/parse-result";
import { withOrigin } from "../../../fixtures/wave-gate-origin";
import { capture, disposeWaveProjects, payload, project, start } from "../../../fixtures/wave-gate-project";

const roots: string[] = [];
afterEach(() => {
  disposeWaveProjects();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

async function runOf(name: string, registration?: unknown, checkpoint?: string): Promise<RunDirHandle> {
  const root = canonicalTempDir("loom-review-run-authority-");
  roots.push(root);
  const handle = value(createRunDirectory(root, name));
  if (registration !== undefined) value(await handle.registerProgram(registration));
  if (checkpoint !== undefined) await handle.writeCheckpoint(checkpoint);
  return handle;
}

describe("the authority of a Wave Gate's reviews", () => {
  it("puts an answer of a gate that is not done to the admission it was issued under, and takes a done gate at its word", async () => {
    const p = project();
    const { handle, action } = await start(p);
    const [, first, second] = action.requests!;
    const good = payload(handle, first!.authority);
    // A findings list in the wrong envelope: it reads well, and Loom refuses it.
    const refused = JSON.stringify({ schemaVersion: 4, kind: "wave-review", findings: [{ severity: "critical", file: "src/x.ts", line: 1, claim: "reads well" }] });
    const open = value(readReviewRunAuthority(handle));

    expect(open.carriedFrom).toEqual([]);
    expect(open.admission(first!.authority, bytes(good))).toBe("admitted");
    expect(open.admission(first!.authority, bytes(refused))).toBe("refused");

    await capture(handle, first!.authority, good);
    await capture(handle, second!.authority, refused);
    const read = value(readRunReviews(handle, open));
    expect(read).toMatchObject({ runId: handle.runId, carriedFrom: [], verified: [] });
    expect(new Map(read.attempts.map(({ role, outcome }) => [role, outcome.kind])))
      .toEqual(new Map([[first!.authority.role, "accepted"], [second!.authority.role, "refused"]]));

    await handle.writeCheckpoint(JSON.stringify({ schemaVersion: 1, kind: "wave-gate-done", receipt: {} }));
    expect(value(readReviewRunAuthority(handle)).admission(first!.authority, bytes(refused))).toBe("admitted");
  }, 60_000);

  it("names the runs it carried reviews from, oldest first", async () => {
    const { handle } = await start(project());
    const parsed = parseRegisteredFacadeProgram(value(handle.readProgramRegistration()));
    if (parsed.kind !== "registered" || parsed.program.kind !== "wave-gate" || parsed.program.schemaVersion !== 2) throw new Error("expected a started Wave Gate");
    const lineage = ["run.first", "run.second"].map((runId) => ({ runId, authorityDigest: "c".repeat(64) }));
    const carrying = withOrigin(parsed.program, { restart: { previousRunId: "run.second", exhaustedSlots: ["T2/code-reviewer"], carry: {
      lineage: [lineage[0]!, lineage[1]!],
      carried: [{ kind: "accepted-task", taskId: "T1", roster: BASE_WAVE_REVIEW_AGENTS, acceptance: lineage[1]! }],
    } } });

    expect(value(readReviewRunAuthority(await runOf("run.third", carrying))).carriedFrom).toEqual(["run.first", "run.second"]);
  }, 60_000);

  it("says why a registration that is no Wave Gate's cannot be read", async () => {
    expect(readReviewRunAuthority(await runOf("run.bad", { kind: "wave-gate" }))).toEqual({ ok: false, error: "reviewer registration version must be own data" });
  });
});

describe("the authority of any other run", () => {
  const request = agentRequestAuthority("run.any", { requestId: "request:a:1" });
  const admission = async (...run: Parameters<typeof runOf>) => value(readReviewRunAuthority(await runOf(...run))).admission(request, bytes("{}"));

  it("takes a standalone review's decisions from its checkpoint", async () => {
    const review = { kind: "standalone-review" };
    expect(await admission("run.done", review, JSON.stringify({ kind: "done", accepted: [{ requestId: "request:a:1" }] }))).toBe("admitted");
    expect(await admission("run.waiting", review, JSON.stringify({ kind: "awaiting-results", accepted: [] }))).toBe("undecided");
    expect(await admission("run.new", review)).toBe("undecided");
  });

  it("decides nothing for a run of another program, or of none", async () => {
    const accepted = JSON.stringify({ accepted: [{ requestId: "request:a:1" }] });
    expect(await admission("run.other", { kind: "remediation" }, accepted)).toBe("undecided");
    expect(await admission("run.none", undefined, accepted)).toBe("undecided");
  });

  it("says why a checkpoint cannot be read", async () => {
    expect(readReviewRunAuthority(await runOf("run.torn", { kind: "standalone-review" }, "{torn"))).toMatchObject({ ok: false, error: expect.stringContaining("JSON") });
    const blocked = await runOf("run.blocked", { kind: "standalone-review" });
    mkdirSync(join(blocked.runDirectory, "checkpoint.json"));
    expect(readReviewRunAuthority(blocked)).toMatchObject({ ok: false, error: expect.stringContaining("checkpoint is unreadable") });
    expect(readReviewRunAuthority(await runOf("run.odd", { kind: "standalone-review" }, "{}"))).toEqual({ ok: false, error: "its checkpoint is not a standalone review's" });
  });
});
