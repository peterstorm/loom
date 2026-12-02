import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import validateAgentModel from "../../../src/handlers/pre-tool-use/validate-agent-model";
import validateAgentSkill from "../../../src/handlers/pre-tool-use/validate-agent-skill";
import { anchoredRunDirectoryFromContextPath } from "../../../src/core/grandfathered-spawn-model";
import { respellOntoRoot, type SameSpellingPath } from "../../../src/core/repository-path";
import { success } from "../../../src/core/orchestration-contract/identity";

/**
 * The grandfathering rescue in `validate-agent-model`, and the anchoring that
 * makes it safe.
 *
 * The rescue exists so an engine-issued attempt-2 retry — deliberately carrying
 * a STORED binding from a profile that has since been promoted — is not vetoed
 * by today's policy table. It can only turn a would-be block into an allow, and
 * only when the engine's own issued authority for that exact request names the
 * requested model.
 *
 * Two things had no test at all: the ALLOW itself (every handler-level test was
 * block-only, so nothing proved the rescue works), and the anchoring that keeps
 * it from being a bypass. Both markers it reads — `LOOM_REQUEST_ID` and
 * `LOOM_CONTEXT_PATH` — are written by the SPAWNING AGENT, and a stored
 * authority proves only that a record is internally self-consistent, never who
 * wrote it. Without anchoring, a hand-written authority under any writable
 * directory proved an arbitrary model for a Loom-owned agent.
 */

const cleanup: string[] = [];
let repositoryRoot: string;
let priorProjectDir: string | undefined;

beforeEach(() => {
  repositoryRoot = mkdtempSync(join(tmpdir(), "loom-grandfather-repo-"));
  cleanup.push(repositoryRoot);
  priorProjectDir = process.env.CLAUDE_PROJECT_DIR;
  process.env.CLAUDE_PROJECT_DIR = repositoryRoot;
});

afterEach(() => {
  if (priorProjectDir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
  else process.env.CLAUDE_PROJECT_DIR = priorProjectDir;
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

/**
 * A stored authority as the ENGINE writes it. `comment-analyzer` resolves to
 * `focused-review` (claude: sonnet) under today's policy; this record is issued
 * under the older `mechanical` profile (claude: haiku), which is exactly the
 * promotion the rescue exists for. It is fully self-consistent — its
 * `harnessBinding` is what `lowerModelProfile("mechanical")` produces — which
 * is precisely why self-consistency alone cannot be the trust signal.
 */
const storedAuthority = (runId: string, requestId: string) => ({
  runId,
  requestId,
  slotId: "wave-slot:1:comment-analyzer",
  program: "wave-gate",
  role: "comment-analyzer",
  attempt: 2,
  modelProfile: "mechanical",
  harnessBinding: {
    pi: { harness: "pi", provider: "openai-codex", model: "gpt-5.4-mini", thinking: "medium" },
    claude: { harness: "claude-code", model: "haiku" },
  },
  requiredSkill: null,
  contextDigest: "a".repeat(64),
  outputSlot: { kind: "fixed-artifact-slot", path: "transcripts/wave-slot:1:comment-analyzer/attempt-2.raw" },
});

/** Write an authority into `<runDirectory>/requests/` and return its context path. */
function plantAuthority(runDirectory: string, runId: string, requestId: string): string {
  mkdirSync(join(runDirectory, "requests"), { recursive: true });
  mkdirSync(join(runDirectory, "contexts"), { recursive: true });
  writeFileSync(
    join(runDirectory, "requests", "authority.json"),
    JSON.stringify(storedAuthority(runId, requestId)),
  );
  return join(runDirectory, "contexts", `${"a".repeat(64)}.json`);
}

const spawn = (requestId: string, contextPath: string, model: string) => JSON.stringify({
  tool_name: "Agent",
  tool_input: {
    subagent_type: "loom:comment-analyzer",
    model,
    prompt: [
      "LOOM_REVIEW_CONTEXT: wave",
      `LOOM_REQUEST_ID: ${requestId}`,
      `LOOM_CONTEXT_DIGEST: ${"a".repeat(64)}`,
      `LOOM_CONTEXT_PATH: ${contextPath}`,
      "Read the immutable context packet and emit the reviewer result.",
    ].join("\n"),
  },
});

/** A canonical, in-repository Run Directory: `.claude/reviews/<layout>/run.<id>`. */
function canonicalRunDirectory(layout = "wave-gate-runs", runId = "run.grandfather1"): string {
  const directory = join(repositoryRoot, ".claude", "reviews", layout, runId);
  mkdirSync(directory, { recursive: true });
  return directory;
}

/** The pure anchoring rule's input: `contextPath` spelled on the repository
 *  root by the core re-spelling, with a filesystem in which no other
 *  spelling names the root (the shell's probe is pinned in `repository-path.test`). */
function spelledOnRoot(contextPath: string): SameSpellingPath {
  const spelled = respellOntoRoot(repositoryRoot, contextPath, () => success(false));
  if (!spelled.ok) throw new Error("a probe that always answers cannot fail");
  return spelled.value;
}

describe("anchoredRunDirectoryFromContextPath", () => {
  it("accepts a run directory under every canonical run-layout root", () => {
    for (const layout of ["panel-runs", "review-runs", "review-and-fix-runs", "wave-gate-runs", "orchestration-runs"]) {
      const directory = canonicalRunDirectory(layout);
      const contextPath = join(directory, "contexts", "digest.json");
      expect(anchoredRunDirectoryFromContextPath(spelledOnRoot(contextPath)), layout).toBe(directory);
    }
  });

  it("accepts the spec-scoped panel-runs layout", () => {
    const directory = join(repositoryRoot, ".claude", "specs", "2026-08-15-feature", "panel-runs", "run.abc123");
    mkdirSync(directory, { recursive: true });
    const contextPath = join(directory, "contexts", "digest.json");
    expect(anchoredRunDirectoryFromContextPath(spelledOnRoot(contextPath))).toBe(directory);
  });

  it.each([
    ["a path outside the repository", "/tmp/attacker/contexts/x.json"],
    ["a traversal escape", ".claude/reviews/wave-gate-runs/run.a/../../../../tmp/evil/contexts/x.json"],
    ["a directory that is not under .claude", "build/wave-gate-runs/run.a/contexts/x.json"],
    ["a parent that is not a run-layout root", ".claude/reviews/scratch/run.a/contexts/x.json"],
    // The run id must parse as one — the SAME `parseOrchestrationRunId` the
    // rest of the engine applies, not a stricter prefix rule invented here.
    ["a run id with an unsafe leading character", ".claude/reviews/wave-gate-runs/-run.a/contexts/x.json"],
    ["a run id with a space", ".claude/reviews/wave-gate-runs/run a/contexts/x.json"],
    ["a run directory nested below its layout root", ".claude/reviews/wave-gate-runs/deep/run.a/contexts/x.json"],
    ["a context path with no contexts/ tail", ".claude/reviews/wave-gate-runs/run.a/x.json"],
  ])("refuses %s", (_label, contextPath) => {
    expect(anchoredRunDirectoryFromContextPath(spelledOnRoot(contextPath))).toBeNull();
  });
});

describe("validate-agent-model — the grandfathering rescue", () => {
  it("ALLOWS a stale model that a real, anchored engine authority issued for this request", async () => {
    const runId = "run.grandfather1";
    const requestId = "request:grandfathered-retry";
    const directory = canonicalRunDirectory("wave-gate-runs", runId);
    const contextPath = plantAuthority(directory, runId, requestId);

    // `haiku` is NOT what comment-analyzer's current profile resolves to; the
    // engine's stored attempt-2 authority is the only thing authorizing it.
    const result = await validateAgentModel(spawn(requestId, contextPath, "haiku"), []);

    expect(result.kind, JSON.stringify(result)).toBe("allow");
  });

  it("BLOCKS the identical spawn when its request marker carries no context digest marker", async () => {
    // The rescue reads the request through the one marker parser: an
    // incomplete identity is no identity, so it cannot add an allow.
    const runId = "run.grandfather1";
    const requestId = "request:grandfathered-retry";
    const directory = canonicalRunDirectory("wave-gate-runs", runId);
    const contextPath = plantAuthority(directory, runId, requestId);
    const result = await validateAgentModel(JSON.stringify({
      tool_name: "Agent",
      tool_input: {
        subagent_type: "loom:comment-analyzer",
        model: "haiku",
        prompt: `LOOM_REQUEST_ID: ${requestId}\nLOOM_CONTEXT_PATH: ${contextPath}\nRead the immutable context packet.`,
      },
    }), []);

    expect(result.kind).toBe("block");
  });

  /** The rescue's spawn with `markers` as its authority lines, beside a context
   *  path anchored to a planted authority that WOULD prove `haiku`. */
  const markedSpawn = (markers: readonly string[]) => {
    const runId = "run.grandfather1";
    const contextPath = plantAuthority(canonicalRunDirectory("wave-gate-runs", runId), runId, "request:grandfathered-retry");
    return JSON.stringify({
      tool_name: "Agent",
      tool_input: {
        subagent_type: "loom:comment-analyzer",
        model: "haiku",
        prompt: [...markers, `LOOM_CONTEXT_PATH: ${contextPath}`, "Read the immutable context packet."].join("\n"),
      },
    });
  };
  const DIGEST = `LOOM_CONTEXT_DIGEST: ${"a".repeat(64)}`;

  it.each([
    ["a request marker with no digest marker", ["LOOM_REQUEST_ID: request:grandfathered-retry"],
      `grandfathered model authority markers are unusable: task issuance identity is incomplete or contradictory: ` +
        `LOOM_REQUEST_ID marker names request:grandfathered-retry; LOOM_CONTEXT_DIGEST marker is absent`],
    ["two request markers that disagree", ["LOOM_REQUEST_ID: request:grandfathered-retry", "LOOM_REQUEST_ID: request:other", DIGEST],
      `grandfathered model authority markers are unusable: task issuance identity is incomplete or contradictory: ` +
        `LOOM_REQUEST_ID marker is contradictory; LOOM_CONTEXT_DIGEST marker names ${"a".repeat(64)}`],
    ["a digest marker that is not canonical", ["LOOM_REQUEST_ID: request:grandfathered-retry", `LOOM_CONTEXT_DIGEST: ${"A".repeat(64)}`],
      "grandfathered model authority markers are unusable: task LOOM_CONTEXT_DIGEST marker is not canonical"],
    ["no authority markers at all", [],
      "grandfathered model authority requires exact request and context markers"],
    ["a second context path marker that names another Run Directory",
      ["LOOM_REQUEST_ID: request:grandfathered-retry", DIGEST, `LOOM_CONTEXT_PATH: /elsewhere/contexts/${"a".repeat(64)}.json`],
      "grandfathered model authority markers are unusable: task LOOM_CONTEXT_PATH marker is contradictory"],
    ["a context path to a packet other than the one its digest binds",
      ["LOOM_REQUEST_ID: request:grandfathered-retry", `LOOM_CONTEXT_DIGEST: ${"b".repeat(64)}`],
      `not the contexts/${"b".repeat(64)}.json its LOOM_CONTEXT_DIGEST binds`],
  ] as const)("BLOCKS on %s, naming why the rescue could not read them and keeping the policy block", async (_case, markers, diagnostic) => {
    const result = await validateAgentModel(markedSpawn(markers), []);

    expect(result.kind).toBe("block");
    const message = result.kind === "block" ? result.message : "";
    // The original policy mismatch is kept; the rescue only adds why it did not apply.
    expect(message).toContain("BLOCKED: Claude Code model policy failed for 'loom:comment-analyzer'");
    expect(message.split("\n").filter((line) => line.startsWith("  - grandfathered"))).toEqual([
      expect.stringContaining(diagnostic),
    ]);
  });

  it("BLOCKS the identical spawn when the authority sits outside the repository", async () => {
    // The C3 regression. Same self-consistent authority record, same markers —
    // only the location differs, and location is the entire trust signal.
    const runId = "run.grandfather1";
    const requestId = "request:grandfathered-retry";
    const outside = mkdtempSync(join(tmpdir(), "loom-forged-authority-"));
    cleanup.push(outside);
    const forgedDirectory = join(outside, "wave-gate-runs", runId);
    mkdirSync(forgedDirectory, { recursive: true });
    const contextPath = plantAuthority(forgedDirectory, runId, requestId);

    const result = await validateAgentModel(spawn(requestId, contextPath, "haiku"), []);

    expect(result.kind).toBe("block");
  });

  it("BLOCKS when the authority is in-repository but not under a run-layout root", async () => {
    const runId = "run.grandfather1";
    const requestId = "request:grandfathered-retry";
    const forged = join(repositoryRoot, ".claude", "scratch", runId);
    mkdirSync(forged, { recursive: true });
    const contextPath = plantAuthority(forged, runId, requestId);

    const result = await validateAgentModel(spawn(requestId, contextPath, "haiku"), []);

    expect(result.kind).toBe("block");
  });

  it("BLOCKS when the anchored authority names a DIFFERENT request", async () => {
    const runId = "run.grandfather1";
    const directory = canonicalRunDirectory("wave-gate-runs", runId);
    const contextPath = plantAuthority(directory, runId, "request:some-other-slot");

    const result = await validateAgentModel(spawn("request:grandfathered-retry", contextPath, "haiku"), []);

    expect(result.kind).toBe("block");
  });

  it("BLOCKS a model the anchored authority did not issue", async () => {
    const runId = "run.grandfather1";
    const requestId = "request:grandfathered-retry";
    const directory = canonicalRunDirectory("wave-gate-runs", runId);
    const contextPath = plantAuthority(directory, runId, requestId);

    // The authority proves `haiku`; the spawn asks for `opus`.
    const result = await validateAgentModel(spawn(requestId, contextPath, "opus"), []);

    expect(result.kind).toBe("block");
  });

  it("BLOCKS an inherited (absent) model even with a valid anchored authority", async () => {
    // The rescue answers a MISMATCH, never a missing model: inheritance is not
    // an engine-issued binding and can never be grandfathered.
    const runId = "run.grandfather1";
    const requestId = "request:grandfathered-retry";
    const directory = canonicalRunDirectory("wave-gate-runs", runId);
    const contextPath = plantAuthority(directory, runId, requestId);

    const result = await validateAgentModel(JSON.stringify({
      tool_name: "Agent",
      tool_input: {
        subagent_type: "loom:comment-analyzer",
        prompt: `LOOM_REQUEST_ID: ${requestId}\nLOOM_CONTEXT_PATH: ${contextPath}`,
      },
    }), []);

    expect(result.kind).toBe("block");
  });

  it("ALLOWS an ordinary spawn that matches current policy, with no markers at all", async () => {
    // The plain allow path, which no handler-level test covered either: a
    // block-only suite cannot tell a working gate from one that blocks
    // everything.
    const result = await validateAgentModel(JSON.stringify({
      tool_name: "Agent",
      tool_input: { subagent_type: "loom:comment-analyzer", model: "sonnet" },
    }), []);

    expect(result.kind, JSON.stringify(result)).toBe("allow");
  });
});

/**
 * The rescue under a project directory named through a symlink (ADR-0116,
 * "Comparing supplied paths"). `resolveRepositoryRoot` answers the PHYSICAL
 * root, while the harness's `CLAUDE_PROJECT_DIR` and the context path the
 * engine issued may both be spelled through the symlink, as macOS spells
 * `tmpdir()` as `/var/folders/…` for `/private/var/folders/…`. The marker's
 * path is re-spelled onto the resolved root before it is compared with it, so
 * a logical spelling is not refused; a path that leaves the root through `..`
 * or through a symlink below it still is.
 */
describe("validate-agent-model — the grandfathering rescue under a symlinked project dir", () => {
  const RUN_ID = "run.grandfather1";
  const REQUEST_ID = "request:grandfathered-retry";
  const PACKET = `${"a".repeat(64)}.json`;

  /** `repositoryRoot` (made canonical), named through `alias`, which becomes `CLAUDE_PROJECT_DIR`. */
  function symlinkedProject(): Readonly<{ alias: string; elsewhere: string }> {
    const elsewhere = realpathSync.native(mkdtempSync(join(tmpdir(), "loom-grandfather-alias-")));
    cleanup.push(elsewhere);
    repositoryRoot = realpathSync.native(repositoryRoot);
    const alias = join(elsewhere, "project");
    symlinkSync(repositoryRoot, alias, "dir");
    process.env.CLAUDE_PROJECT_DIR = alias;
    return { alias, elsewhere };
  }

  /** A path under the physical root, spelled under `spelling` instead. */
  const spelledUnder = (spelling: string, path: string): string => join(spelling, relative(repositoryRoot, path));

  /** A self-consistent authority planted at `<outside>/.claude/reviews/wave-gate-runs/<run>`. */
  function forgedRunAt(outside: string): void {
    const forged = join(outside, ".claude", "reviews", "wave-gate-runs", RUN_ID);
    mkdirSync(forged, { recursive: true });
    plantAuthority(forged, RUN_ID, REQUEST_ID);
  }

  const rescueDiagnostics = (result: Awaited<ReturnType<typeof validateAgentModel>>): readonly string[] =>
    (result.kind === "block" ? result.message : "").split("\n").filter((line) => line.startsWith("  - grandfathered"));

  it("ALLOWS the grandfathered model when the context path is spelled through the project symlink", async () => {
    const { alias } = symlinkedProject();
    const contextPath = plantAuthority(canonicalRunDirectory("wave-gate-runs", RUN_ID), RUN_ID, REQUEST_ID);

    const result = await validateAgentModel(spawn(REQUEST_ID, spelledUnder(alias, contextPath), "haiku"), []);

    expect(result.kind, JSON.stringify(result)).toBe("allow");
  });

  it("ALLOWS the grandfathered model when the context path is spelled physically under a symlinked project dir", async () => {
    symlinkedProject();
    const contextPath = plantAuthority(canonicalRunDirectory("wave-gate-runs", RUN_ID), RUN_ID, REQUEST_ID);

    const result = await validateAgentModel(spawn(REQUEST_ID, contextPath, "haiku"), []);

    expect(result.kind, JSON.stringify(result)).toBe("allow");
  });

  it("BLOCKS a context path that leaves the root through '..' from its symlinked spelling", async () => {
    const { alias, elsewhere } = symlinkedProject();
    // `<alias>/..` is `elsewhere` lexically: the forged run sits beside the alias, outside the repository.
    forgedRunAt(join(elsewhere, "forged"));
    const escaping = `${alias}/../forged/.claude/reviews/wave-gate-runs/${RUN_ID}/contexts/${PACKET}`;

    const result = await validateAgentModel(spawn(REQUEST_ID, escaping, "haiku"), []);

    expect(result.kind).toBe("block");
    expect(rescueDiagnostics(result)).toEqual([
      "  - grandfathered model authority context is not anchored to an in-repository Run Directory",
    ]);
  });

  it.each([
    ["the run directory itself", join(".claude", "reviews", "wave-gate-runs", RUN_ID)],
    ["a layout ancestor of the run directory", join(".claude", "reviews")],
  ] as const)("BLOCKS a context path that leaves the root through a symlink below it (%s)", async (_case, linked) => {
    const { alias } = symlinkedProject();
    const outside = realpathSync.native(mkdtempSync(join(tmpdir(), "loom-grandfather-outside-")));
    cleanup.push(outside);
    forgedRunAt(outside);
    // The symlink stands where the engine's own directory would be and points at the forged run's.
    const link = join(repositoryRoot, linked);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(join(outside, linked), link, "dir");
    const inRepository = join(repositoryRoot, ".claude", "reviews", "wave-gate-runs", RUN_ID, "contexts", PACKET);

    for (const contextPath of [inRepository, spelledUnder(alias, inRepository)]) {
      const result = await validateAgentModel(spawn(REQUEST_ID, contextPath, "haiku"), []);

      expect(result.kind, contextPath).toBe("block");
      const [diagnostic, ...rest] = rescueDiagnostics(result);
      expect(rest, contextPath).toEqual([]);
      expect(diagnostic, contextPath).toContain(
        "grandfathered model authority context is not anchored to an in-repository Run Directory: ",
      );
      expect(diagnostic, contextPath).toContain("must not traverse a symlink");
    }
  });
});

describe("validate-agent-skill — review-verifier-agent", () => {
  it("allows the review-verifier-agent spawn declared by its policy", async () => {
    const result = await validateAgentSkill(JSON.stringify({
      tool_name: "Agent",
      tool_input: {
        subagent_type: "loom:review-verifier-agent",
        prompt: "LOOM_REVIEW_CONTEXT: standalone\nAdjudicate every finding through your lens.",
      },
    }), []);

    expect(result.kind, JSON.stringify(result)).toBe("allow");
  });
});
