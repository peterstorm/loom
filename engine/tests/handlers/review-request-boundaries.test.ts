/**
 * The boundary contract of the Review Request Marker (loom#258, ADR-0119).
 *
 * The façade prints the marker only to a parent in
 * `REVIEW_REQUEST_EXPANDING_HARNESSES`, so every listed harness must have a
 * spawn boundary that expands it. `BOUNDARIES` is total over
 * `ReviewRequestExpandingHarness`: listing a harness without adding its
 * production boundary here is a compile error, and each boundary is driven on
 * a real marker, so one that stopped calling the expansion fails here. The
 * converse is the type of `expandReviewRequest`, which takes only a listed
 * harness.
 */
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expandPiReviewRequest } from "../../../pi/review-run-authority";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import {
  renderReviewRequestMarker,
  REVIEW_REQUEST_EXPANDING_HARNESSES,
  type ReviewRequestExpandingHarness,
} from "../../src/core/review-request-marker";
import { renderExtractionOnlyTask } from "../../src/handlers/helpers/programs";
import { expandAgyReviewRequest } from "../../src/agy/spawn-gates";
import { expandSpawnMarkers } from "../../src/handlers/pre-tool-use/spawn-markers";
import { RUN_DIR_ENV, RUNS_ROOT_ENV } from "../../src/orchestration/harness-capture-runtime";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { catalogAuthority } from "../fixtures/reviewer-request";
import { stageReviewRequestRun } from "../fixtures/spawn-marker-fixtures";

const SESSION = "0b7d2c4e-6f81-4a3b-9c5d-2e4f6a8b0c1d";
const RUN = "run.review-request-boundaries";
const VERIFIER = "review-verifier-agent";
const ENV_KEYS = [RUNS_ROOT_ENV, RUN_DIR_ENV, "LOOM_SUBAGENT_DIR", "LOOM_STATE_PATH"] as const;

/** A harness's production spawn boundary: the text the child of `agent`
 *  spawned with `marker` receives, or null when the boundary did not expand it. */
type Boundary = (marker: string, agent: string) => Promise<string | null>;

const BOUNDARIES: Readonly<Record<ReviewRequestExpandingHarness, Boundary>> = Object.freeze({
  "claude-code": async (marker: string, agent: string) => {
    const expansion = await expandSpawnMarkers({
      session_id: SESSION, tool_name: "Agent", tool_input: { subagent_type: `loom:${agent}`, prompt: marker },
    });
    return expansion.kind === "rewritten" ? String(expansion.input.tool_input.prompt) : null;
  },
  pi: async (marker: string, agent: string) => {
    const expansion = await expandPiReviewRequest(SESSION, marker, agent);
    return expansion.kind === "expanded" ? expansion.task : null;
  },
  agy: async (marker: string, agent: string) => {
    const expansion = await expandAgyReviewRequest(SESSION, agent, marker);
    return expansion.kind === "expanded" ? expansion.prompt : null;
  },
});

let base: string;
let previousEnv: readonly (readonly [string, string | undefined])[];

beforeEach(() => {
  base = canonicalTempDir("loom-review-request-boundaries-");
  previousEnv = ENV_KEYS.map((key) => [key, process.env[key]] as const);
  mkdirSync(join(base, "subagents"));
  process.env.LOOM_SUBAGENT_DIR = join(base, "subagents");
  process.env.LOOM_STATE_PATH = join(base, "no-graph", "active_task_graph.json");
});

afterEach(() => {
  for (const [key, prior] of previousEnv) {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  }
  rmSync(base, { recursive: true, force: true });
});

describe("every harness the marker is printed to has a spawn boundary that expands it", () => {
  it("lists exactly the harnesses this contract holds a boundary for", () => {
    expect(Object.keys(BOUNDARIES).sort()).toEqual([...REVIEW_REQUEST_EXPANDING_HARNESSES].sort());
  });

  it.each(Object.entries(BOUNDARIES))("%s's boundary hands the child the text the run issued", async (_harness, boundary) => {
    const runsRoot = join(base, "runs");
    mkdirSync(runsRoot);
    const authority: AgentRequestAuthority = catalogAuthority({
      role: VERIFIER, program: "refutation-panel", requestId: "request:boundary-verifier:1", runId: RUN,
    });
    const { run, handle } = await stageReviewRequestRun(runsRoot, RUN, [authority]);
    // The issuing run named explicitly, the one run source both harnesses read alike.
    process.env[RUNS_ROOT_ENV] = run.runsRoot;
    process.env[RUN_DIR_ENV] = run.runDirectory;

    const issued = renderExtractionOnlyTask({ handle, authority }).task;
    expect(await boundary(renderReviewRequestMarker(authority.requestId), VERIFIER)).toBe(issued);
  });
});
