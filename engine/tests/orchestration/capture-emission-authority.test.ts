/**
 * The capture seam's issued emission authority (`captureEmissionAuthority`)
 * judges a Pi child by the decision spawn admission recorded with its
 * correlator, never by a route recomputed at capture time (PR #179 review).
 *
 * A recomputation reads the parent model, `model-routing.json` and a served
 * provider as they are when the result ARRIVES: a model switch, an edited
 * config or a served provider that went down would turn a child dispatched
 * with the emission tool into extraction-only authority and refuse its call
 * as `unexpected-emission-call`. These tests pin the decision to the recorded
 * one under exactly such a hostile routing context — and prove no route was
 * resolved at all, because the served provider's key command never ran.
 */
import { afterEach, describe, expect, it } from "vitest";
import { DESKTOP_VLLM_ROUTE } from "../../src/core/model-profiles";
import { REVIEWER_PROTOCOL_V2 } from "../../src/core/reviewer-contract";
import type { IssuedReviewerProtocol } from "../../src/core/request-emission-route";
import { captureEmissionAuthority } from "../../src/orchestration/harness-capture-runtime";
import type { AdmittedEmission } from "../../src/orchestration/run-directory-handle";
import { routedChildLaunchRoute } from "../../src/utils/child-launch-route";
import { agentRequestAuthority } from "../fixtures/agent-request-authority";
import { withEnvOverlaySync } from "../fixtures/env-overlay";
import { RETIRED_LOCAL_PI_BINDING } from "../fixtures/local-pi-binding";
import { hostileServedRouting, type HostileServedRouting } from "../fixtures/hostile-served-routing";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const PROTOCOL = { ok: true as const, value: { schemaVersion: 2 as const, reviewerProtocol: REVIEWER_PROTOCOL_V2 } satisfies IssuedReviewerProtocol };
const REQUEST = agentRequestAuthority("run.capture-authority");
const ENABLED: AdmittedEmission = { kind: "enabled", route: { provider: DESKTOP_VLLM_ROUTE.provider, model: DESKTOP_VLLM_ROUTE.model } };

async function hostile(): Promise<HostileServedRouting> {
  const routing = await hostileServedRouting();
  cleanups.push(routing.remove);
  return routing;
}

const under = <T>(routing: HostileServedRouting, operation: () => T): T =>
  withEnvOverlaySync({ PI_CODING_AGENT_DIR: routing.dir, ...routing.parentEnv }, operation);

describe("capture authority from the recorded admission decision", () => {
  it("control: resolving the child's route live under this context refuses, after running the key command", async () => {
    const routing = await hostile();
    expect(under(routing, () => routedChildLaunchRoute(REQUEST.role)))
      .toMatchObject({ ok: false, error: { kind: "served-model-unknown", cause: { kind: "unreachable" } } });
    expect(routing.keyCommandRan()).toBe(true);
  });

  it("keeps an enabled child's emission authority while the served provider is down and the parent model has switched", async () => {
    const routing = await hostile();
    expect(under(routing, () => captureEmissionAuthority(PROTOCOL, REQUEST, "pi", ENABLED)).kind).toBe("emission");
    expect(routing.keyCommandRan()).toBe(false);
  });

  it("keeps an enabled child's emission authority when the catalog moved off its route while it ran", () => {
    const request = agentRequestAuthority("run.capture-authority", {
      harnessBinding: { pi: RETIRED_LOCAL_PI_BINDING, claude: { harness: "claude-code", model: "sonnet" } },
    });
    const { provider, model } = RETIRED_LOCAL_PI_BINDING;
    expect(captureEmissionAuthority(PROTOCOL, request, "pi", { kind: "enabled", route: { provider, model } }).kind).toBe("emission");
    // Without a recorded decision only today's qualification can speak, and it no longer names that route.
    expect(captureEmissionAuthority(PROTOCOL, request, "pi", { kind: "unrecorded" }).kind).toBe("extraction-only");
  });

  it("captures a child admission dispatched without the tool as extraction-only, naming the decision", () => {
    expect(captureEmissionAuthority(PROTOCOL, REQUEST, "pi", { kind: "not-enabled" })).toEqual({
      kind: "extraction-only",
      reason: `spawn admission dispatched request ${REQUEST.requestId} without the emission tool`,
    });
  });

  it("qualifies a Pi correlator that recorded no decision against its frozen route alone", async () => {
    const routing = await hostile();
    expect(under(routing, () => captureEmissionAuthority(PROTOCOL, REQUEST, "pi", { kind: "unrecorded" })).kind).toBe("emission");
    expect(routing.keyCommandRan()).toBe(false);
  });

  it("is extraction-only when the recorded route is not the request's own", () => {
    const cloud = agentRequestAuthority("run.capture-authority", {
      harnessBinding: { pi: { harness: "pi", provider: "openai-codex", model: "gpt-5.6-sol", thinking: "high" }, claude: { harness: "claude-code", model: "sonnet" } },
    });
    expect(captureEmissionAuthority(PROTOCOL, cloud, "pi", ENABLED).kind).toBe("extraction-only");
  });

  it("keeps a Claude child extraction-only whatever the correlator records", () => {
    for (const admitted of [ENABLED, { kind: "not-enabled" as const }, { kind: "unrecorded" as const }]) {
      expect(captureEmissionAuthority(PROTOCOL, REQUEST, "claude", admitted).kind).toBe("extraction-only");
    }
  });

  it("holds a refutation verifier to the same recorded decision, under its own verdict contract", () => {
    const verifier = agentRequestAuthority("run.capture-authority", { program: "refutation-panel", role: "review-verifier-agent" });
    expect(captureEmissionAuthority(PROTOCOL, verifier, "pi", ENABLED)).toMatchObject({
      kind: "emission", binding: { requestId: verifier.requestId, kind: { kind: "refutation-verdict" }, version: "v1" },
    });
    expect(captureEmissionAuthority(PROTOCOL, verifier, "pi", { kind: "not-enabled" }).kind).toBe("extraction-only");
    expect(captureEmissionAuthority(PROTOCOL, verifier, "claude", ENABLED).kind).toBe("extraction-only");
  });

  it("leaves a request that owes no emission-tool payload ineligible", () => {
    const specCheck = agentRequestAuthority("run.capture-authority", { role: "spec-check-invoker" });
    expect(captureEmissionAuthority(PROTOCOL, specCheck, "pi", ENABLED)).toEqual({ kind: "ineligible" });
  });
});
