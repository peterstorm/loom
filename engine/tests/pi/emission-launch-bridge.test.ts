/**
 * The parent emission launch bridge over the installed synchronous launch
 * port (AD-4 / FR-008 / FR-031): capability probing, staging of admitted
 * launches keyed by session/tool-call/slot, the one-shot resolve handshake,
 * and the readiness verifier the installed launcher runs before any Task
 * prompt — driven against a plain synchronous event bus and a plain fake
 * readiness client (the port's second adapter, the harness's real-RPC
 * `rpcReadinessClient`, drives the same verifier against a real production
 * child in emission-startup-production.test.ts). Every child readiness and route state the verifier
 * observes is refused in the gate's vocabulary
 * (`pi/emission-readiness-gate.ts`); only RPC transport failures carry the
 * bridge's own wording.
 */

import { describe, expect, it, vi } from "vitest";
import loomPiExtension from "../../../pi/extension";
import {
  LOOM_SUBAGENT_LAUNCH_CHANNEL,
  registerPiEmissionLaunchBridge,
  type PiCheckoutObserver,
  type PiSubagentLaunchEventBus,
} from "../../../pi/emission-launch-bridge";
import { engineRevisionOf } from "../../src/core/engine-revision-pin";
import {
  LOOM_EMISSION_BINDING_ENV,
} from "../../../pi/emission-tool";
import { EMISSION_READINESS_COMMAND, EMISSION_READINESS_ENTRY_TYPE } from "../../../pi/emission-readiness-protocol";
import { EMISSION_STARTUP_REMEDIATIONS } from "../../../pi/emission-readiness-gate";
import {
  recordOf,
  withProcessState,
  type PiReadinessClient,
} from "../fixtures/emission-child-harness";
import { sha256Hex } from "../../src/core/digest";
import { JUDGE_V1_CELL, REVIEWER_V2_CELL } from "../fixtures/emission-registry-cells";
import {
  admissionOf,
  advertiseInstalledLaunchPort,
  bridgeLaunchExpectation,
  checkoutAt,
  FIXTURE_ADMISSION_REVISION,
  steadyCheckout,
  issuedLaunchDirective,
  launchResolveEnvelope,
  NoEventBusFakePi,
  SynchronousEventBus,
  type FixtureLaunch,
} from "../fixtures/emission-launch-port";

/** The honest readiness report a child provisioned for `launch` emits. */
const honestReadinessFor = (launch: FixtureLaunch): Readonly<Record<string, unknown>> => ({
  requestId: launch.expectation.binding.requestId,
  contextDigest: launch.expectation.contextDigest,
  kind: launch.expectation.binding.kind.kind,
  version: launch.expectation.binding.version,
  toolName: launch.expectation.binding.toolName,
  schemaDigest: launch.expectation.binding.schemaDigest,
  revision: FIXTURE_ADMISSION_REVISION,
  active: true,
  childPid: 4242,
  registeredTools: [launch.expectation.binding.toolName],
});

const readinessEntryFor = (data: unknown): Readonly<{ customType: string; data: unknown }> =>
  ({ customType: EMISSION_READINESS_ENTRY_TYPE, data });

/** The plain fake adapter of the verifier's readiness port: an honest child
 *  that lists the readiness command, reports `launch`'s readiness and binds
 *  its route. Every call is recorded in `calls`; a test overrides only the
 *  exchanges it varies. */
const fakeReadinessClient = (
  launch: FixtureLaunch,
  calls: string[],
  overrides: Partial<PiReadinessClient> = {},
): PiReadinessClient => ({
  getCommands: async () => {
    calls.push("getCommands");
    return [{ name: EMISSION_READINESS_COMMAND, source: "extension" }];
  },
  invokeReadiness: async () => {
    calls.push("invokeReadiness");
    return [readinessEntryFor(honestReadinessFor(launch))];
  },
  setModel: async (provider, model) => {
    calls.push(`setModel:${provider}/${model}`);
  },
  getState: async () => {
    calls.push("getState");
    return { model: { provider: launch.expectation.route.provider, id: launch.expectation.route.model } };
  },
  ...overrides,
});

describe("the parent emission adapter over the installed synchronous launch port", () => {
  it("keeps ordinary extension initialization available when the event bus is absent and reports the launcher unavailable", async () => {
    const bridge = registerPiEmissionLaunchBridge(undefined, steadyCheckout);
    expect(bridge.probe()).toEqual({ kind: "unavailable", reason: "this Pi runtime exposes no extension event bus" });
    const launch = bridgeLaunchExpectation(REVIEWER_V2_CELL, "tool-call-no-event-bus", { kind: "single", index: 0 });
    // No launcher can start a child without a bus: a batch with no emission
    // launches stages as nothing, one with them is refused.
    expect(bridge.stage(admissionOf(launch), [])).toEqual({ ok: true });
    expect(bridge.settleToolCall(launch.sessionId, launch.toolCallId)).toBeNull();
    expect(bridge.stage(admissionOf(launch), [launch])).toEqual({
      ok: false,
      reason: "Emission launch unavailable: this Pi runtime exposes no extension event bus",
    });
    expect(() => {
      bridge.removeToolCall("01a0e4b3-c4c1-7b63-916d-f5d41d2b5a00", "tool-call-no-event-bus");
      bridge.removeSession("01a0e4b3-c4c1-7b63-916d-f5d41d2b5a00");
    }).not.toThrow();

    await withProcessState({ env: { [LOOM_EMISSION_BINDING_ENV]: undefined } }, () => {
      const pi = new NoEventBusFakePi();
      expect(() => loomPiExtension(pi as never, () => Object.freeze([]))).not.toThrow();
      expect(pi.handlers.has("tool_call")).toBe(true);
      expect(pi.commands.has(EMISSION_READINESS_COMMAND)).toBe(true);
    });
  });

  it("fails its synchronous capability probe closed when the installed launcher is missing", () => {
    const bus = new SynchronousEventBus();
    const bridge = registerPiEmissionLaunchBridge(bus as PiSubagentLaunchEventBus, steadyCheckout);
    expect(bridge.probe()).toMatchObject({ kind: "unavailable", reason: expect.stringContaining("does not advertise") });
  });

  it.each([
    { label: "null", reply: null, diagnosis: "received null" },
    { label: "wrong kind", reply: { kind: "ready", version: 2 }, diagnosis: "incompatible kind" },
    { label: "wrong version", reply: { kind: "available", version: 1 }, diagnosis: "incompatible version" },
  ] as const)("diagnoses one malformed $label v2 callback reply as an incompatible launcher", ({ reply, diagnosis }) => {
    const bus = new SynchronousEventBus();
    bus.on(LOOM_SUBAGENT_LAUNCH_CHANNEL, (event) => {
      const probe = recordOf(event);
      if (probe?.["kind"] === "capability" && typeof probe["respond"] === "function") probe["respond"](reply);
    });
    const bridge = registerPiEmissionLaunchBridge(bus as PiSubagentLaunchEventBus, steadyCheckout);
    const probe = bridge.probe();
    expect(probe.kind).toBe("unavailable");
    if (probe.kind === "unavailable") {
      expect(probe.reason).toContain("incompatible v2 capability response");
      expect(probe.reason).toContain(diagnosis);
      expect(probe.reason).not.toContain("does not advertise");
      expect(Buffer.byteLength(probe.reason, "utf8")).toBeLessThan(1_000);
    }
  });

  it("retains the bounded cause when a present launcher capability probe throws", () => {
    const bus = new SynchronousEventBus();
    bus.on(LOOM_SUBAGENT_LAUNCH_CHANNEL, (event) => {
      if (recordOf(event)?.["kind"] === "capability") throw new Error(`launcher capability crashed ${"x".repeat(10_000)}`);
    });
    const bridge = registerPiEmissionLaunchBridge(bus as PiSubagentLaunchEventBus, steadyCheckout);
    const probe = bridge.probe();
    expect(probe.kind).toBe("unavailable");
    if (probe.kind === "unavailable") {
      expect(probe.reason).toContain("launcher capability crashed");
      expect(probe.reason).not.toContain("does not advertise");
      expect(Buffer.byteLength(probe.reason, "utf8")).toBeLessThan(1_000);
    }
  });

  it("binds single, parallel, and chain slots only on the exact call/slot/agent/cwd/route/task tuple", () => {
    const bus = new SynchronousEventBus();
    advertiseInstalledLaunchPort(bus);
    const bridge = registerPiEmissionLaunchBridge(bus as PiSubagentLaunchEventBus, steadyCheckout);
    expect(bridge.probe()).toEqual({ kind: "available" });
    advertiseInstalledLaunchPort(bus);
    expect(bridge.probe()).toMatchObject({ kind: "unavailable", reason: expect.stringContaining("multiple launcher capabilities") });
    // Remove duplicate advertisement for the exact launch checks below.
    const handlers = bus.handlers.get(LOOM_SUBAGENT_LAUNCH_CHANNEL)!;
    bus.handlers.set(LOOM_SUBAGENT_LAUNCH_CHANNEL, handlers.slice(0, -1));

    const launches = [
      bridgeLaunchExpectation(REVIEWER_V2_CELL, "tool-call-single", { kind: "single", index: 0 }),
      bridgeLaunchExpectation(REVIEWER_V2_CELL, "tool-call-batch", { kind: "parallel", index: 1 }),
      bridgeLaunchExpectation(REVIEWER_V2_CELL, "tool-call-batch", { kind: "chain", index: 2 }),
    ] as const;
    expect(bridge.stage(admissionOf(launches[0]), [launches[0]])).toEqual({ ok: true });
    expect(bridge.stage(admissionOf(launches[1]), [launches[1], launches[2]])).toEqual({ ok: true });

    for (const launch of launches) {
      const wrongEnvelopes = [
        launchResolveEnvelope(launch, { sessionId: "01a0e4b3-c4c1-7b63-916d-f5d41d2b5aff" }),
        launchResolveEnvelope(launch, { toolCallId: `${launch.toolCallId}-wrong` }),
        launchResolveEnvelope(launch, { slot: { kind: launch.slot.kind, index: launch.slot.index + 1 } }),
        launchResolveEnvelope(launch, { agent: "code-simplifier" }),
        launchResolveEnvelope(launch, { cwd: `${launch.cwd}/other` }),
        launchResolveEnvelope(launch, { task: `${launch.task}\nsubstituted` }),
        launchResolveEnvelope(launch, { effectiveModel: { provider: "openai-codex", id: "gpt-6-sol" } }),
      ];
      for (const [index, envelope] of wrongEnvelopes.entries()) {
        bus.emit(LOOM_SUBAGENT_LAUNCH_CHANNEL, envelope);
        expect(envelope["reply"], JSON.stringify(envelope)).toMatchObject({
          kind: index < 3 ? "not-admitted" : "refused",
        });
      }

      const exact = launchResolveEnvelope(launch);
      bus.emit(LOOM_SUBAGENT_LAUNCH_CHANNEL, exact);
      expect(exact["replyCount"]).toBe(1);
      expect(exact["reply"]).toMatchObject({
        kind: "emission-rpc",
        directive: {
          kind: "emission-rpc",
          expectedProvider: launch.expectation.route.provider,
          expectedModel: launch.expectation.route.model,
          expectedToolName: launch.expectation.binding.toolName,
        },
      });
      const reply = exact["reply"] as { kind: string; directive: { bindingEnv: string } };
      expect(JSON.parse(reply.directive.bindingEnv)).toEqual({
        requestId: launch.expectation.binding.requestId,
        contextDigest: launch.expectation.contextDigest,
        kind: launch.expectation.binding.kind.kind,
        version: launch.expectation.binding.version,
        toolName: launch.expectation.binding.toolName,
        schemaDigest: launch.expectation.binding.schemaDigest,
      });
    }
  });

  it("consumes only the exact matched launch slot, rejecting replay without disturbing a parallel sibling", () => {
    const bus = new SynchronousEventBus();
    advertiseInstalledLaunchPort(bus);
    const bridge = registerPiEmissionLaunchBridge(bus as PiSubagentLaunchEventBus, steadyCheckout);
    const first = bridgeLaunchExpectation(REVIEWER_V2_CELL, "tool-call-one-shot", { kind: "parallel", index: 0 });
    const sibling = bridgeLaunchExpectation(REVIEWER_V2_CELL, "tool-call-one-shot", { kind: "parallel", index: 1 });
    expect(bridge.stage(admissionOf(first), [first, sibling])).toEqual({ ok: true });

    const wrongProbe = launchResolveEnvelope(first, { task: `${first.task}\nwrong probe` });
    bus.emit(LOOM_SUBAGENT_LAUNCH_CHANNEL, wrongProbe);
    expect(wrongProbe["reply"]).toMatchObject({ kind: "refused", reason: expect.stringContaining("issued task") });

    const exact = launchResolveEnvelope(first);
    bus.emit(LOOM_SUBAGENT_LAUNCH_CHANNEL, exact);
    expect(exact["reply"]).toMatchObject({ kind: "emission-rpc" });

    const replay = launchResolveEnvelope(first);
    bus.emit(LOOM_SUBAGENT_LAUNCH_CHANNEL, replay);
    expect(replay["reply"]).toEqual({ kind: "not-admitted" });

    const parallelSibling = launchResolveEnvelope(sibling);
    bus.emit(LOOM_SUBAGENT_LAUNCH_CHANNEL, parallelSibling);
    expect(parallelSibling["reply"]).toMatchObject({ kind: "emission-rpc" });
  });

  it.each([
    { label: "missing effectiveModel", overrides: { effectiveModel: undefined } },
    { label: "non-string effectiveModel fields", overrides: { effectiveModel: { provider: 42, id: null } } },
  ] as const)("answers a $label resolve exactly once with the bounded malformed refusal, never an emission-rpc directive", ({ overrides }) => {
    const bus = new SynchronousEventBus();
    advertiseInstalledLaunchPort(bus);
    const bridge = registerPiEmissionLaunchBridge(bus as PiSubagentLaunchEventBus, steadyCheckout);
    const launch = bridgeLaunchExpectation(REVIEWER_V2_CELL, "tool-call-malformed-resolve", { kind: "single", index: 0 });
    expect(bridge.stage(admissionOf(launch), [launch])).toEqual({ ok: true });

    const envelope = launchResolveEnvelope(launch, overrides);
    expect(() => bus.emit(LOOM_SUBAGENT_LAUNCH_CHANNEL, envelope)).not.toThrow();
    expect(envelope["replyCount"]).toBe(1);
    expect(envelope["reply"]).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("staged emission launch resolve is malformed:"),
    });
    const reply = envelope["reply"] as Record<string, unknown>;
    expect(Object.hasOwn(reply, "directive")).toBe(false);
    expect(Buffer.byteLength(String(reply["reason"]), "utf8")).toBeLessThan(500);
  });

  it("verifies command discovery, invokes readiness once, gates every binding field, then binds and observes the exact route", async () => {
    const launch = bridgeLaunchExpectation(JUDGE_V1_CELL, "tool-call-verifier", { kind: "single", index: 0 });
    const directive = issuedLaunchDirective(launch);

    const calls: string[] = [];
    expect(await directive.verifyReadiness(fakeReadinessClient(launch, calls))).toEqual({ ok: true });
    expect(calls).toEqual([
      "getCommands",
      "invokeReadiness",
      `setModel:${launch.expectation.route.provider}/${launch.expectation.route.model}`,
      "getState",
    ]);

    const mismatchCalls: string[] = [];
    const mismatch = await directive.verifyReadiness(fakeReadinessClient(launch, mismatchCalls, {
      invokeReadiness: async () => {
        mismatchCalls.push("invokeReadiness");
        return [readinessEntryFor({ ...honestReadinessFor(launch), schemaDigest: sha256Hex("wrong") })];
      },
      getState: async () => {
        mismatchCalls.push("getState");
        return { model: null };
      },
    }));
    expect(mismatch).toMatchObject({ ok: false, reason: expect.stringContaining("schema digest") });
    expect(mismatchCalls).toEqual(["getCommands", "invokeReadiness"]);

    const failingClient = (operation: keyof PiReadinessClient): PiReadinessClient => fakeReadinessClient(launch, [], {
      [operation]: async (): Promise<never> => {
        throw new Error(`rpc ${operation} ${"x".repeat(10_000)}`);
      },
    });
    for (const operation of ["getCommands", "invokeReadiness", "setModel", "getState"] as const) {
      const refused = await directive.verifyReadiness(failingClient(operation));
      expect(refused).toMatchObject({ ok: false, reason: expect.stringContaining("failed") });
      if (refused.ok) throw new Error(`${operation} unexpectedly passed`);
      expect(refused.reason).toContain("retry the same issued request");
      expect(Buffer.byteLength(refused.reason, "utf8"), operation).toBeLessThan(2_000);
    }

    for (const [label, malformed, reason] of [
      ["commands-not-array", { getCommands: async () => undefined as never }, "malformed command inventory"],
      ["commands-with-non-record", { getCommands: async () => [null] as never }, "malformed command inventory"],
      ["readiness-entries-not-array", { invokeReadiness: async () => null as never }, "malformed entry list"],
      ["state-not-record", { getState: async () => null as never }, "no exact provider/model record"],
      ["model-not-record", { getState: async () => ({ model: "wrong-shape" }) as never }, "no exact provider/model record"],
    ] as const) {
      const refused = await directive.verifyReadiness(fakeReadinessClient(launch, [], malformed));
      expect(refused, label).toMatchObject({ ok: false, reason: expect.stringContaining(reason) });
    }
    const throwingCommand = Object.defineProperty({}, "name", {
      get: () => { throw new Error(`malformed command getter ${"y".repeat(10_000)}`); },
    });
    const thrownResponse = await directive.verifyReadiness(fakeReadinessClient(launch, [], {
      getCommands: async () => [throwingCommand] as never,
    }));
    expect(thrownResponse).toMatchObject({ ok: false, reason: expect.stringContaining("malformed command getter") });
    if (!thrownResponse.ok) expect(Buffer.byteLength(thrownResponse.reason, "utf8")).toBeLessThan(2_000);
  });

  it("refuses every child readiness and route state in the gate's one vocabulary, never invoking an unlisted command", async () => {
    const launch = bridgeLaunchExpectation(JUDGE_V1_CELL, "tool-call-gate-vocabulary", { kind: "single", index: 0 });
    const directive = issuedLaunchDirective(launch);
    const readinessEntry = readinessEntryFor(honestReadinessFor(launch));
    const calls: string[] = [];
    const refusal = async (overrides: Partial<PiReadinessClient>): Promise<string> => {
      calls.length = 0;
      const verdict = await directive.verifyReadiness(fakeReadinessClient(launch, calls, overrides));
      if (verdict.ok) throw new Error(`expected a refusal for ${JSON.stringify(Object.keys(overrides))}`);
      return verdict.reason;
    };

    for (const commands of [[], [{ name: EMISSION_READINESS_COMMAND, source: "prompt" }]]) {
      const reason = await refusal({ getCommands: async () => { calls.push("getCommands"); return commands; } });
      expect(reason).toContain(`the expected readiness command /${EMISSION_READINESS_COMMAND} is not registered in the child`);
      expect(reason).toContain(EMISSION_STARTUP_REMEDIATIONS["readiness-command-absent"]);
      expect(calls).toEqual(["getCommands"]);
    }

    for (const [entries, detail] of [
      [[], "readiness invocation produced 0 entries; exactly one is required"],
      [[readinessEntry, readinessEntry], "readiness invocation produced 2 entries; exactly one is required"],
      [[{ ...readinessEntry, customType: "other" }], `did not produce one ${EMISSION_READINESS_ENTRY_TYPE} custom entry`],
    ] as const) {
      const reason = await refusal({ invokeReadiness: async () => { calls.push("invokeReadiness"); return entries; } });
      expect(reason).toContain(detail);
      expect(reason).toContain(EMISSION_STARTUP_REMEDIATIONS["malformed-readiness"]);
      expect(calls).toEqual(["getCommands", "invokeReadiness"]);
    }

    const wrongRoute = await refusal({
      getState: async () => { calls.push("getState"); return { model: { provider: "openai-codex", id: "gpt-6-sol" } }; },
    });
    expect(wrongRoute).toContain("the bound route (openai-codex/gpt-6-sol via an unreported api at an unreported base URL)");
    expect(wrongRoute).toContain(`not the expected constrained route (${launch.expectation.route.provider}/${launch.expectation.route.model})`);
    expect(wrongRoute).toContain(EMISSION_STARTUP_REMEDIATIONS["route-bind-refused"]);
    expect(calls).toEqual([
      "getCommands",
      "invokeReadiness",
      `setModel:${launch.expectation.route.provider}/${launch.expectation.route.model}`,
      "getState",
    ]);

    const noModel = await refusal({ getState: async () => { calls.push("getState"); return { model: null }; } });
    expect(noModel).toContain("the constrained route binding failed: Emission readiness RPC get_state returned no exact provider/model record");
    expect(noModel).toContain(EMISSION_STARTUP_REMEDIATIONS["route-bind-refused"]);
  });

  it("returns bounded refusals when custom-entry extraction or readiness-payload gate evaluation throws", async () => {
    const launch = bridgeLaunchExpectation(JUDGE_V1_CELL, "tool-call-hostile-readiness", { kind: "single", index: 0 });
    const directive = issuedLaunchDirective(launch);

    const throwingDataEntry = Object.defineProperty(
      { customType: EMISSION_READINESS_ENTRY_TYPE },
      "data",
      { get: () => { throw new Error(`custom entry data accessor failed ${"d".repeat(10_000)}`); } },
    );
    const throwingPayload = new Proxy<Record<string, unknown>>({}, {
      get: () => { throw new Error(`readiness payload accessor failed ${"p".repeat(10_000)}`); },
    });
    for (const [label, entry, diagnostic] of [
      ["entry data", throwingDataEntry, "custom entry data accessor failed"],
      ["readiness payload", { customType: EMISSION_READINESS_ENTRY_TYPE, data: throwingPayload }, "readiness payload accessor failed"],
    ] as const) {
      const setModel = vi.fn();
      const getState = vi.fn();
      const result = await directive.verifyReadiness(fakeReadinessClient(launch, [], {
        invokeReadiness: async () => [entry],
        setModel,
        getState,
      }));
      expect(result.ok, label).toBe(false);
      if (result.ok) throw new Error(`${label} unexpectedly passed`);
      expect(result.reason, label).toContain("Emission readiness RPC invoke_readiness response failed");
      expect(result.reason, label).toContain(diagnostic);
      expect(Buffer.byteLength(result.reason, "utf8"), label).toBeLessThan(2_000);
      expect(setModel, label).not.toHaveBeenCalled();
      expect(getState, label).not.toHaveBeenCalled();
    }
  });

  it("retains capabilities until exact tool-result/session cleanup, allowing a fresh retry after refusal", () => {
    const bus = new SynchronousEventBus();
    advertiseInstalledLaunchPort(bus);
    const bridge = registerPiEmissionLaunchBridge(bus as PiSubagentLaunchEventBus, steadyCheckout);
    const first = bridgeLaunchExpectation(REVIEWER_V2_CELL, "tool-call-cleanup-a", { kind: "single", index: 0 });
    const sibling = bridgeLaunchExpectation(REVIEWER_V2_CELL, "tool-call-cleanup-b", { kind: "single", index: 0 });
    expect(bridge.stage(admissionOf(first), [first])).toEqual({ ok: true });
    expect(bridge.stage(admissionOf(sibling), [sibling])).toEqual({ ok: true });
    expect(bridge.stage(admissionOf(first), [first])).toMatchObject({ ok: false });

    expect(bridge.stage(admissionOf(first), [])).toMatchObject({ ok: false, reason: expect.stringContaining("already staged") });

    bridge.removeToolCall(first.sessionId, first.toolCallId);
    expect(bridge.stage(admissionOf(first), [first])).toEqual({ ok: true });
    bridge.removeSession(first.sessionId);
    for (const launch of [first, sibling]) {
      const envelope = launchResolveEnvelope(launch);
      bus.emit(LOOM_SUBAGENT_LAUNCH_CHANNEL, envelope);
      expect(envelope["reply"]).toEqual({ kind: "not-admitted" });
    }
  });
});

/**
 * loom#226, tier 1: one run, one revision. The resolve handshake is where the
 * parent sees each child of an admitted batch just before it starts, so the
 * bridge judges every child there against the batch's Admission Revision.
 */
describe("the launcher port's dispatch guard", () => {
  const MOVED = engineRevisionOf(`sha256:${"f".repeat(64)}`);

  /** A checkout the test moves, counting each observation. */
  const movableCheckout = () => {
    const state = { revision: FIXTURE_ADMISSION_REVISION, observations: 0 };
    const observe: PiCheckoutObserver = () => {
      state.observations += 1;
      return { kind: "observed", revision: state.revision };
    };
    return { state, observe };
  };

  const resolveSlot = (bus: SynchronousEventBus, launch: FixtureLaunch) => {
    const envelope = launchResolveEnvelope(launch);
    bus.emit(LOOM_SUBAGENT_LAUNCH_CHANNEL, envelope);
    return envelope;
  };

  const checkoutMovedHeadline = `checkout moved: admitted at ${FIXTURE_ADMISSION_REVISION}, now ${MOVED} — /reload and resume`;

  it("regression pin for #226: a chunk whose checkout moves after its first child refuses every later child with one cause", () => {
    // Run wg-w1-20261117-a4, Wave 1 chunk 1: 8 children. The spec-check child
    // starts before the parallel session's merge and captures; the 7 reviewer
    // children start after it and used to load the moved checkout and die at
    // readiness, each recorded as "absent or unusable".
    const bus = new SynchronousEventBus();
    advertiseInstalledLaunchPort(bus);
    const checkout = movableCheckout();
    const bridge = registerPiEmissionLaunchBridge(bus as PiSubagentLaunchEventBus, checkout.observe);
    const toolCallId = "tool-call-wg-w1-chunk-1";
    const specCheck = bridgeLaunchExpectation(REVIEWER_V2_CELL, toolCallId, { kind: "parallel", index: 0 });
    const reviewers = [1, 2, 3, 4, 5, 6, 7].map((index) =>
      bridgeLaunchExpectation(REVIEWER_V2_CELL, toolCallId, { kind: "parallel", index }));
    // The spec-check child carries no emission launch: only the reviewers stage one.
    expect(bridge.stage(admissionOf(specCheck), reviewers)).toEqual({ ok: true });

    expect(resolveSlot(bus, specCheck)["reply"]).toEqual({ kind: "not-admitted" });

    checkout.state.revision = MOVED;
    const replies = reviewers.map((reviewer) => resolveSlot(bus, reviewer));
    for (const envelope of replies) {
      expect(envelope["replyCount"]).toBe(1);
      expect(envelope["reply"]).toMatchObject({ kind: "refused", reason: expect.stringContaining(checkoutMovedHeadline) });
      expect(String((envelope["reply"] as { reason: string }).reason)).toContain("adopt-engine-revision");
    }
    expect(new Set(replies.map((envelope) => JSON.stringify(envelope["reply"])))).toHaveProperty("size", 1);
    // Observed once for the spec-check child and once for the first refusal; the
    // batch's later children reuse its one cause.
    expect(checkout.state.observations).toBe(2);
    // The admitted spec-check slot is not among the refused ones.
    expect(bridge.settleToolCall(specCheck.sessionId, toolCallId)).toEqual({
      kind: "refused",
      move: { kind: "checkout-moved", admittedAt: FIXTURE_ADMISSION_REVISION, now: MOVED },
      slots: reviewers.map(({ slot }) => slot),
    });
  });

  it("hands the refusal over and drops the batch in one settlement step", () => {
    const bus = new SynchronousEventBus();
    advertiseInstalledLaunchPort(bus);
    const bridge = registerPiEmissionLaunchBridge(bus as PiSubagentLaunchEventBus, checkoutAt(MOVED));
    const launch = bridgeLaunchExpectation(REVIEWER_V2_CELL, "tool-call-settled", { kind: "single", index: 0 });
    expect(bridge.stage(admissionOf(launch), [launch])).toEqual({ ok: true });
    expect(resolveSlot(bus, launch)["reply"]).toMatchObject({ kind: "refused" });

    expect(bridge.settleToolCall(launch.sessionId, launch.toolCallId)).toMatchObject({
      kind: "refused",
      slots: [launch.slot],
    });
    // The batch is gone with its refusal: nothing is handed over twice, and a
    // late child of the call is no Loom dispatch.
    expect(bridge.settleToolCall(launch.sessionId, launch.toolCallId)).toBeNull();
    expect(resolveSlot(bus, launch)["reply"]).toEqual({ kind: "not-admitted" });
    // The call can be admitted afresh.
    expect(bridge.stage(admissionOf(launch), [launch])).toEqual({ ok: true });
  });

  it("settles a batch whose guard refused no child with no refusal", () => {
    const bus = new SynchronousEventBus();
    advertiseInstalledLaunchPort(bus);
    const bridge = registerPiEmissionLaunchBridge(bus as PiSubagentLaunchEventBus, steadyCheckout);
    const launch = bridgeLaunchExpectation(REVIEWER_V2_CELL, "tool-call-clean", { kind: "single", index: 0 });
    expect(bridge.stage(admissionOf(launch), [launch])).toEqual({ ok: true });
    expect(resolveSlot(bus, launch)["reply"]).toMatchObject({ kind: "emission-rpc" });
    expect(bridge.settleToolCall(launch.sessionId, launch.toolCallId)).toBeNull();
    // Nothing staged under the call: still no refusal.
    expect(bridge.settleToolCall(launch.sessionId, "tool-call-never-staged")).toBeNull();
  });

  it("keeps the batch refused after the checkout moves back, and never mints a directive for a refused slot", () => {
    const bus = new SynchronousEventBus();
    advertiseInstalledLaunchPort(bus);
    const checkout = movableCheckout();
    const bridge = registerPiEmissionLaunchBridge(bus as PiSubagentLaunchEventBus, checkout.observe);
    const first = bridgeLaunchExpectation(REVIEWER_V2_CELL, "tool-call-sticky", { kind: "parallel", index: 0 });
    const second = bridgeLaunchExpectation(REVIEWER_V2_CELL, "tool-call-sticky", { kind: "parallel", index: 1 });
    expect(bridge.stage(admissionOf(first), [first, second])).toEqual({ ok: true });

    checkout.state.revision = MOVED;
    expect(resolveSlot(bus, first)["reply"]).toMatchObject({ kind: "refused" });
    checkout.state.revision = FIXTURE_ADMISSION_REVISION;
    expect(resolveSlot(bus, second)["reply"]).toMatchObject({ kind: "refused", reason: expect.stringContaining(checkoutMovedHeadline) });
    // A refused slot's launch is gone: a replay is refused again, never admitted.
    expect(resolveSlot(bus, first)["reply"]).toMatchObject({ kind: "refused" });
    // Each refused slot is recorded once, in refusal order.
    expect(bridge.settleToolCall(first.sessionId, first.toolCallId)?.slots).toEqual([first.slot, second.slot]);
  });

  it("refuses, fail closed, when the checkout cannot be hashed", () => {
    const bus = new SynchronousEventBus();
    advertiseInstalledLaunchPort(bus);
    const bridge = registerPiEmissionLaunchBridge(
      bus as PiSubagentLaunchEventBus,
      () => ({ kind: "unreadable", cause: "ENOENT: engine/src/cli.ts" }),
    );
    const launch = bridgeLaunchExpectation(REVIEWER_V2_CELL, "tool-call-unreadable", { kind: "single", index: 0 });
    expect(bridge.stage(admissionOf(launch), [launch])).toEqual({ ok: true });
    expect(resolveSlot(bus, launch)["reply"]).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining(`checkout unreadable: admitted at ${FIXTURE_ADMISSION_REVISION}, the checkout could not be hashed (ENOENT: engine/src/cli.ts)`),
    });
    expect(bridge.settleToolCall(launch.sessionId, launch.toolCallId)?.move.kind).toBe("checkout-unreadable");
  });

  it("judges only batches Loom staged, and an admission rollback drops the batch with whatever it held", () => {
    const bus = new SynchronousEventBus();
    advertiseInstalledLaunchPort(bus);
    const checkout = movableCheckout();
    checkout.state.revision = MOVED;
    const bridge = registerPiEmissionLaunchBridge(bus as PiSubagentLaunchEventBus, checkout.observe);
    const unstaged = bridgeLaunchExpectation(REVIEWER_V2_CELL, "tool-call-not-loom", { kind: "single", index: 0 });
    expect(resolveSlot(bus, unstaged)["reply"]).toEqual({ kind: "not-admitted" });
    expect(checkout.state.observations).toBe(0);

    const staged = bridgeLaunchExpectation(REVIEWER_V2_CELL, "tool-call-forgotten", { kind: "single", index: 0 });
    expect(bridge.stage(admissionOf(staged), [])).toEqual({ ok: true });
    expect(resolveSlot(bus, staged)["reply"]).toMatchObject({ kind: "refused" });
    bridge.removeToolCall(staged.sessionId, staged.toolCallId);
    expect(bridge.settleToolCall(staged.sessionId, staged.toolCallId)).toBeNull();
  });

  it("admits a child whose checkout still hashes to the Admission Revision and binds readiness to it", () => {
    const bus = new SynchronousEventBus();
    advertiseInstalledLaunchPort(bus);
    const bridge = registerPiEmissionLaunchBridge(bus as PiSubagentLaunchEventBus, checkoutAt(MOVED));
    const launch = bridgeLaunchExpectation(REVIEWER_V2_CELL, "tool-call-admitted-at-moved", { kind: "single", index: 0 });
    // Admitted at MOVED, dispatched at MOVED: one revision, admitted.
    expect(bridge.stage(admissionOf(launch, MOVED), [launch])).toEqual({ ok: true });
    expect(resolveSlot(bus, launch)["reply"]).toMatchObject({ kind: "emission-rpc" });
    expect(bridge.settleToolCall(launch.sessionId, launch.toolCallId)).toBeNull();
  });
});
