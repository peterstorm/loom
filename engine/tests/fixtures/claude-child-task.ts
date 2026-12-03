/**
 * What a Claude Code child receives for a request the façade printed.
 *
 * Under a Claude Code parent the façade prints a licensed review request as
 * its Review Request Marker (loom#258), and the PreToolUse boundary rewrites
 * the Agent call to the text the engine issued. A suite that asserts on that
 * text reads it here, through the one harness-neutral expansion the boundary
 * calls, resolved against the issuing run named explicitly, in the
 * environment a Claude Code hook runs in (no Pi parent announced, whatever
 * session the suite itself holds).
 */
import { join } from "node:path";
import { match } from "ts-pattern";
import { expect } from "vitest";
import type { RequestId } from "../../src/core/orchestration-contract";
import { renderReviewRequestMarker } from "../../src/core/review-request-marker";
import { describeReviewRequestRefusal, expandReviewRequest } from "../../src/handlers/helpers/programs";
import { ok, type RunLocation } from "../../src/orchestration/session-run-bindings";
import { withEnvOverlay } from "./env-overlay";
import { parentAnnouncement } from "./facade-parent";

type PrintedRequest = Readonly<{ authority: Readonly<{ role: string }>; task: string }>;

/** The run `runId` under `runsRoot`, as the expansion names it. */
export const runAt = (runsRoot: string, runId: string): RunLocation => Object.freeze({ runsRoot, runDirectory: join(runsRoot, runId) });

/** The text the child spawned for `request` receives; a marker that cannot expand throws, naming its refusal. */
export async function claudeChildTask(run: RunLocation, request: PrintedRequest): Promise<string> {
  const expansion = await withEnvOverlay(parentAnnouncement("claude-code", undefined), () => expandReviewRequest({
    task: request.task,
    agent: `loom:${request.authority.role}`,
    harness: "claude-code",
    explicit: ok(run),
    bindings: () => ok([]),
  }));
  return match(expansion)
    .with({ kind: "none" }, () => request.task)
    .with({ kind: "expanded" }, ({ task }) => task)
    .with({ kind: "refused" }, ({ refusal }) => { throw new Error(describeReviewRequestRefusal(refusal)); })
    .exhaustive();
}

/**
 * A Claude Code parent's printed `requests`, each asserted to travel as its
 * Review Request Marker, with each task replaced by what its child receives.
 * One at a time: each expansion holds the process environment.
 */
export async function claudeChildRequests<R extends PrintedRequest & Readonly<{ authority: Readonly<{ requestId: RequestId }> }>>(
  run: RunLocation,
  requests: readonly R[],
): Promise<readonly R[]> {
  const received: R[] = [];
  for (const request of requests) {
    expect(request.task).toBe(renderReviewRequestMarker(request.authority.requestId));
    received.push({ ...request, task: await claudeChildTask(run, request) });
  }
  return received;
}
