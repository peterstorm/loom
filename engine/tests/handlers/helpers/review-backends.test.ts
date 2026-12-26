/** `helper review-backends` (ADR-0195) over real Run Directories in the worktrees of a real repository. */
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KNOWN_HANDLERS } from "../../../src/handler-routes";
import { createReviewBackendsHandler } from "../../../src/handlers/helpers/review-backends";
import type { AttemptBackend } from "../../../src/core/attempt-backend";
import type { AgentRequestAuthority } from "../../../src/core/orchestration-contract";
import { recordAttemptBackend } from "../../../src/orchestration/attempt-backend-store";
import { buildContextPacket, encodeByteSection } from "../../../src/orchestration/context-packets";
import { createRunDirectory, type RunDirHandle } from "../../../src/orchestration/run-directory-handle";
import { parseAttemptSpawn } from "../../../src/core/request-attempt";
import { agentRequestAuthority } from "../../fixtures/agent-request-authority";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { gitResult } from "../../fixtures/git-repository";
import { labelledValue, value } from "../../fixtures/parse-result";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const git = (root: string, ...args: readonly string[]): void => {
  const result = gitResult(root, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args]);
  if (result.status !== 0) throw new Error(result.stderr);
};

/** A repository with one linked worktree. */
function repository(): Readonly<{ main: string; linked: string }> {
  const root = canonicalTempDir("loom-review-backends-");
  roots.push(root);
  const [main, linked] = [join(root, "main"), join(root, "linked")];
  mkdirSync(main);
  git(main, "init", "-q");
  git(main, "commit", "-q", "--allow-empty", "-m", "start");
  git(main, "worktree", "add", "-q", linked);
  return { main, linked };
}

const SONNET: AttemptBackend = { kind: "known", model: { provider: "claude", model: "sonnet" } };
const GEMINI: AttemptBackend = { kind: "known", model: { provider: "agy", model: "gemini" } };

/** One request of a run, the packet it was given, and what became of it: an answer, a refusal, or nothing yet. */
type Asked = Readonly<{ slot: string; role: AgentRequestAuthority["role"]; program: AgentRequestAuthority["program"]; attempt?: 1 | 2; brief?: unknown; backend?: AttemptBackend; answer: unknown }>;
const REFUSED = Symbol("refused");
const WAITING = Symbol("waiting");

async function ask(handle: RunDirHandle, { slot, role, program, attempt = 1, brief, backend, answer }: Asked): Promise<void> {
  const requestId = `request:${slot}:${attempt}`;
  const base = agentRequestAuthority(handle.runId, { requestId, slotId: slot, role, program, attempt, outputSlot: { kind: "fixed-artifact-slot", path: `transcripts/${slot}/attempt-${attempt}.raw` } });
  const packet = labelledValue("packet", buildContextPacket({
    requestId: base.requestId, role, requiredSkill: "none", outputContract: "test", variableContext: [],
    fixedContext: [labelledValue("section", encodeByteSection(brief === undefined ? "test" : "wave-refutation-authority", JSON.stringify(brief ?? slot)))],
  }));
  labelledValue("context", await handle.publishContext(packet));
  const request: AgentRequestAuthority = { ...base, contextDigest: packet.digest };
  labelledValue("reservation", await handle.reserveRequest(request));
  if (answer === WAITING) return;
  const child = value(parseAttemptSpawn("pi", `child-${slot}-${attempt}`));
  labelledValue("correlator", await handle.recordHarnessCorrelator({ schemaVersion: 1, harness: child.harness, nativeId: child.nativeId, requestId: request.requestId, role, attempt }));
  if (backend !== undefined) expect(await recordAttemptBackend(handle, request, child, backend)).toBeNull();
  if (answer === REFUSED) labelledValue("rejection", await handle.rejectCapture(request, "agent-failed"));
  else labelledValue("capture", await handle.captureTranscript(request, [...Buffer.from(JSON.stringify(answer))]));
}

async function makeRun(worktree: string, name: string, asked: readonly Asked[]): Promise<string> {
  const runsRoot = join(worktree, ".claude", "reviews", "wave-gate-runs");
  const directory = join(runsRoot, name);
  mkdirSync(directory, { recursive: true });
  const handle = labelledValue("run", createRunDirectory(runsRoot, directory));
  for (const one of asked) await ask(handle, one);
  return directory;
}

const findings = (...criticals: readonly string[]) => ({ findings: criticals.map((claim) => ({ severity: "critical", file: "a.ts", line: 1, claim })) });
const reviewer = (slot: string, role: Asked["role"], backend: AttemptBackend | undefined, answer: unknown, attempt: 1 | 2 = 1): Asked =>
  ({ slot, role, program: "wave-gate", attempt, answer, ...(backend === undefined ? {} : { backend }) });

const BRIEFED = [{ id: "T1:code-reviewer-1", agent: "code-reviewer", claim: "holds" }, { id: "T1:code-reviewer-2", agent: "code-reviewer", claim: "falls" }];
const verifier = (lens: string, votes: readonly [string, string]): Asked => ({
  slot: `verify-${lens}`, role: "review-verifier-agent", program: "refutation-panel", brief: { panelRunId: "panel", lens, findings: BRIEFED },
  answer: { criterion: lens, verdicts: votes.map((verdict, index) => ({ finding_id: BRIEFED[index]!.id, verdict, reasoning: "because" })) },
});

async function helper(...args: readonly string[]): Promise<Readonly<{ result: unknown; out: string }>> {
  let out = "";
  const result = await createReviewBackendsHandler((text) => { out += text; })("", [...args]);
  return { result, out };
}

describe("helper review-backends", () => {
  it("is a routed helper", () => {
    expect(KNOWN_HANDLERS.helper?.has("review-backends")).toBe(true);
  });

  it("compares the reviews of every worktree by the model that did them", async () => {
    const { main, linked } = repository();
    await makeRun(main, "run.one", [
      reviewer("slot-1", "code-reviewer", GEMINI, REFUSED),
      reviewer("slot-1", "code-reviewer", SONNET, findings("holds", "falls"), 2),
      reviewer("slot-2", "comment-analyzer", GEMINI, findings()),
      reviewer("slot-3", "pr-test-analyzer", undefined, WAITING),
      { slot: "slot-4", role: "spec-check-invoker", program: "wave-gate", backend: SONNET, answer: "SPEC_CHECK" },
      verifier("reproduction", ["upheld", "refuted"]), verifier("intent", ["upheld", "refuted"]), verifier("security", ["refuted", "upheld"]),
    ]);
    await makeRun(linked, "run.two", [reviewer("slot-1", "code-reviewer", undefined, findings("open"))]);

    const { result, out } = await helper("--repo", main, "--json");

    expect(result).toEqual({ kind: "passthrough" });
    expect(JSON.parse(out)).toMatchObject({
      repository: main, runs: 2, copies: 0, unread: [],
      models: [
        { model: "agy/gemini", counts: { accepted: 1, refused: 1, criticals: 0 } },
        { model: "claude/sonnet", counts: { accepted: 1, refused: 0, criticals: 2, survived: 1, refuted: 1, unverified: 0 }, roles: [{ role: "code-reviewer" }] },
        { model: null, counts: { accepted: 1, criticals: 1, unverified: 1 } },
      ],
    });
    expect((await helper("--repo", linked, "--json")).out).toBe(out.replace(JSON.stringify(main), JSON.stringify(linked)));
  });

  it("counts a copy without reading it, and names a run it cannot read", async () => {
    const { main, linked } = repository();
    const made = await makeRun(main, "run.one", [reviewer("slot-1", "code-reviewer", SONNET, findings())]);
    const copied = join(linked, ".claude", "reviews", "wave-gate-runs", "run.one");
    cpSync(made, copied, { recursive: true });
    const torn = await makeRun(main, "run.torn", []);
    writeFileSync(join(torn, "authority.json"), "{torn");
    const broken = await makeRun(main, "run.broken", [reviewer("slot-1", "code-reviewer", SONNET, findings())]);
    writeFileSync(join(broken, "requests", "extra.json"), "{torn");
    mkdirSync(join(main, ".claude", "reviews", "wave-gate-runs", "not-a-run"));

    const { out } = await helper("--repo", main);

    expect(out).toContain("claude/sonnet");
    expect(out).toContain("\nruns read: 1, and 1 not counted because they are copies of runs made elsewhere\n");
    expect(out).toContain(`not read: ${torn}: `);
    expect(out).toContain(`not read: ${broken}: `);
    expect(out).not.toContain(copied);
  });

  it("says so where no review is kept, and writes nothing", async () => {
    const { main } = repository();
    expect((await helper("--repo", main)).out).toBe(`No review is kept in ${main} or its worktrees.\n\nruns read: 0\n`);
    expect(existsSync(join(main, ".claude"))).toBe(false);
  });

  it("refuses what it was not asked, and a directory that is no repository", async () => {
    expect((await helper("--runs-root", "x")).result).toMatchObject({ kind: "error", message: expect.stringContaining("Usage: helper review-backends") });
    expect((await helper("--repo")).result).toMatchObject({ kind: "error", message: expect.stringContaining("--repo needs a value") });
    const bare = canonicalTempDir("loom-review-backends-bare-");
    roots.push(bare);
    expect((await helper("--repo", bare)).result).toMatchObject({ kind: "error", message: expect.stringContaining("cannot list the worktrees") });
  });
});
