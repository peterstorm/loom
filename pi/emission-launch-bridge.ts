/**
 * Installed subagent launcher port (AD-4 / FR-008 / FR-031).
 *
 * The synchronous request/reply bridge between this extension and the shared
 * normal subagent launcher: capability probing, staging of each admitted
 * batch (its Admission Revision and its emission-enabled launches), the
 * launcher's resolve handshake, and the readiness verifier the launcher runs
 * before any Task prompt.
 *
 * The resolve handshake is the one point where the parent sees each child of a
 * batch just before it starts, so it is also the batch's dispatch guard
 * (loom#226, ADR-0121): every child of a staged batch is judged against the
 * batch's Admission Revision by `judgeChildDispatch`, and a child whose
 * checkout moved is refused with the batch's one Checkout Move before it can
 * load another engine. The batch's refusal is kept as data (`settleToolCall`
 * returns it as it drops the batch) for settlement, which then leaves the
 * refused slots retriable. The verifier is
 * RPC I/O plus response parsing only: its steps run in the one launcher order
 * of `pi/emission-readiness-sequence.ts`, and every child readiness and route
 * state it observes is decided by the pure gate in `pi/emission-readiness-gate.ts`, so
 * the bridge carries no refusal vocabulary of its own beyond RPC transport
 * failures. Also owns the launch-slot vocabulary the result side uses to
 * authenticate a launcher's pre-prompt startup refusal.
 */

import type { SpawnEmissionExpectation } from "../engine/src/core/issued-emission-capability";
import { isRecord } from "../engine/src/core/plain-record";
import {
  boundedThrownCause,
  describeUnknown,
  failure,
  success,
  type DomainResult,
} from "../engine/src/core/orchestration-contract/identity";
import type { ContextDigest } from "../engine/src/core/orchestration-contract";
import type { IssuedEmissionBinding, IssuedEmissionBindingOf } from "../engine/src/core/emission-tool";
import {
  admissionRevisionOf,
  judgeChildDispatch,
  openBatchDispatch,
  renderCheckoutMove,
  type BatchDispatchRefusal,
  type BatchDispatchRevision,
  type CheckoutObservation,
} from "../engine/src/core/checkout-move";
import type { PiSubagentLaunchSlot } from "../engine/src/core/pi-launch-slot";
import { selectPiSpawnMode } from "../engine/src/core/pi-spawn-input";
import type { EngineRevision } from "../engine/src/types";
import { LOOM_COMMANDS } from "../engine/src/utils/loom-package-root";
import { EMISSION_READINESS_COMMAND, EMISSION_READINESS_ENTRY_TYPE } from "./emission-readiness-protocol";
import type { EmissionStartupExpectation, ReadinessObservation, RouteObservation } from "./emission-readiness-gate";
import {
  runEmissionStartupSequence,
  type ChannelObservation,
  type EmissionStartupSteps,
} from "./emission-readiness-sequence";

export const LOOM_SUBAGENT_LAUNCH_CHANNEL = "loom:subagent-launch:v2";

type PiSubagentReadinessClient = Readonly<{
  getCommands: () => Promise<readonly Readonly<{ name: string; source?: string }>[]>;
  invokeReadiness: () => Promise<readonly unknown[]>;
  setModel: (provider: string, modelId: string) => Promise<void>;
  getState: () => Promise<Readonly<{
    model: null | Readonly<{ provider?: string; id?: string; [key: string]: unknown }>;
  }>>;
}>;

type PiEmissionRpcDirective = Readonly<{
  kind: "emission-rpc";
  bindingEnv: string;
  expectedProvider: string;
  expectedModel: string;
  expectedToolName: string;
  verifyReadiness: (
    client: PiSubagentReadinessClient,
  ) => Promise<Readonly<{ ok: true }> | Readonly<{ ok: false; reason: string }>>;
}>;

export type PiSubagentLaunchReply =
  | Readonly<{ kind: "not-admitted" }>
  | Readonly<{ kind: "refused"; reason: string }>
  | Readonly<{ kind: "emission-rpc"; directive: PiEmissionRpcDirective }>;

type PiSubagentLaunchResolveRequest = Readonly<{
  kind: "resolve";
  sessionId: string;
  toolCallId: string;
  slot: PiSubagentLaunchSlot;
  agent: string;
  task: string;
  cwd: string;
  effectiveModel: Readonly<{ provider: string; id: string }>;
  respond: (reply: Exclude<PiSubagentLaunchReply, { kind: "not-admitted" }>) => void;
}>;

type PiSubagentLaunchCapabilityReply = Readonly<{ kind: "available"; version: 2 }>;

type PiSubagentLaunchCapabilityProbe = Readonly<{
  kind: "capability";
  version: 2;
  respond: (reply: unknown) => void;
}>;

export type PiSubagentLaunchEventBus = Readonly<{
  emit: (channel: string, event: unknown) => void;
  on: (channel: string, handler: (event: unknown) => void) => () => void;
}>;

/** One emission-enabled child of a staged batch. It carries no batch identity
 *  of its own: `stage` takes the batch's identity once, from its admission. */
export type PiEmissionLaunchExpectation = Readonly<{
  slot: PiSubagentLaunchSlot;
  agent: string;
  task: string;
  cwd: string;
  expectation: Extract<SpawnEmissionExpectation, { kind: "emission-enabled" }>;
}>;

/**
 * One admitted batch, as the launcher port stages it: its tool call and its
 * **Admission Revision**, the Runtime Revision the parent admitted it at.
 * Every child of the batch is dispatched only while the checkout still hashes
 * to it, and an emission-enabled child's readiness must report it.
 */
export type PiLaunchBatchAdmission = Readonly<{
  sessionId: string;
  toolCallId: string;
  admittedAt: EngineRevision;
}>;

type PiEmissionLaunchStage =
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; reason: string }>;

type PiEmissionLaunchAvailability =
  | Readonly<{ kind: "available" }>
  | Readonly<{ kind: "unavailable"; reason: string }>;

export type PiEmissionLaunchBridge = Readonly<{
  probe: () => PiEmissionLaunchAvailability;
  /** Stage one admitted batch under its identity: its Admission Revision and
   *  its emission-enabled launches, at most one per slot. */
  stage: (admission: PiLaunchBatchAdmission, launches: readonly PiEmissionLaunchExpectation[]) => PiEmissionLaunchStage;
  /** Settlement's one step: drop the finished batch and return what its
   *  dispatch guard refused, or null when it refused no child (or nothing was
   *  staged). The refusal cannot be read after the batch is gone, nor the
   *  batch dropped without handing the refusal over. */
  settleToolCall: (sessionId: string, toolCallId: string) => BatchDispatchRefusal | null;
  /** Admission rollback only: drop a batch that never dispatched, so it holds
   *  no refusal to hand over. */
  removeToolCall: (sessionId: string, toolCallId: string) => void;
  removeSession: (sessionId: string) => void;
}>;

/** How the bridge observes the checkout a child about to start would load. */
export type PiCheckoutObserver = () => CheckoutObservation;

const batchKey = (sessionId: string, toolCallId: string): string => `${sessionId}\u0000${toolCallId}`;

const slotKey = (slot: PiSubagentLaunchSlot): string => `${slot.kind}\u0000${slot.index}`;

export const exactFields = (record: Readonly<Record<string, unknown>>, fields: readonly string[]): boolean => {
  const keys = Object.keys(record);
  return keys.length === fields.length && fields.every((field) => Object.hasOwn(record, field));
};

const parsePiSubagentLaunchCapabilityReply = (
  raw: unknown,
): DomainResult<PiSubagentLaunchCapabilityReply, Readonly<{ reason: string }>> => {
  const expected = 'exactly { kind: "available", version: 2 }';
  if (!isRecord(raw)) {
    return failure(Object.freeze({
      reason: `expected ${expected}; received ${describeUnknown(raw)}`,
    }));
  }
  if (!exactFields(raw, ["kind", "version"])) {
    return failure(Object.freeze({
      reason: `expected ${expected}; received an object with incompatible fields`,
    }));
  }
  if (raw.kind !== "available") {
    return failure(Object.freeze({
      reason: `expected ${expected}; received an object with an incompatible kind`,
    }));
  }
  if (raw.version !== 2) {
    return failure(Object.freeze({
      reason: `expected ${expected}; received an object with an incompatible version`,
    }));
  }
  return success(Object.freeze({ kind: "available" as const, version: 2 as const }));
};

export const parsePiSubagentLaunchSlot = (raw: unknown): PiSubagentLaunchSlot | null => {
  if (!isRecord(raw) || !exactFields(raw, ["kind", "index"]) ||
      (raw.kind !== "single" && raw.kind !== "parallel" && raw.kind !== "chain") ||
      typeof raw.index !== "number" || !Number.isSafeInteger(raw.index) || raw.index < 0 ||
      (raw.kind === "single" && raw.index !== 0)) return null;
  if (raw.kind === "single") return Object.freeze({ kind: "single" as const, index: 0 as const });
  return raw.kind === "parallel"
    ? Object.freeze({ kind: "parallel" as const, index: raw.index })
    : Object.freeze({ kind: "chain" as const, index: raw.index });
};

/** Correlation-tier fields every resolve event must carry before the bridge
 *  replies at all: without these the event cannot be correlated or answered,
 *  so it is dropped silently (exactly as today). */
type PiSubagentLaunchResolveCorrelation = Readonly<{
  sessionId: string;
  toolCallId: string;
  slot: PiSubagentLaunchSlot;
  respond: (reply: Exclude<PiSubagentLaunchReply, { kind: "not-admitted" }>) => void;
}>;

type PiSubagentLaunchResolveParse =
  | Readonly<{ kind: "silent" }>
  | Readonly<{ kind: "malformed"; correlation: PiSubagentLaunchResolveCorrelation; reason: string }>
  | Readonly<{ kind: "resolved"; request: PiSubagentLaunchResolveRequest }>;

/** A type-guard, not a truthiness cast: the narrowing carries the reply
 *  signature so the parsed correlation is a validated type, not a `Function`. */
const isPiSubagentLaunchResponder = (
  value: unknown,
): value is PiSubagentLaunchResolveCorrelation["respond"] => typeof value === "function";

const malformedResolve = (
  correlation: PiSubagentLaunchResolveCorrelation,
  reason: string,
): PiSubagentLaunchResolveParse => Object.freeze({ kind: "malformed" as const, correlation, reason });

/** Parse, never cast: a correlated resolve with a malformed agent/task/cwd or
 *  effectiveModel is still ANSWERABLE, so it gets one bounded field-specific
 *  refusal instead of a silent drop or an untyped comparison downstream. The
 *  effectiveModel is admitted only with EXACTLY the string fields provider and
 *  id, so `launchRequestMismatch` reads a guaranteed shape — no optional
 *  chain, no partial trust. */
const parsePiSubagentLaunchResolveRequest = (raw: unknown): PiSubagentLaunchResolveParse => {
  if (!isRecord(raw) || raw.kind !== "resolve" ||
      typeof raw.sessionId !== "string" || typeof raw.toolCallId !== "string" ||
      !isPiSubagentLaunchResponder(raw.respond)) return Object.freeze({ kind: "silent" as const });
  const slot = parsePiSubagentLaunchSlot(raw.slot);
  if (slot === null) return Object.freeze({ kind: "silent" as const });
  const correlation: PiSubagentLaunchResolveCorrelation = Object.freeze({
    sessionId: raw.sessionId,
    toolCallId: raw.toolCallId,
    slot,
    respond: raw.respond,
  });
  if (typeof raw.agent !== "string") return malformedResolve(correlation, "expected a string agent");
  if (typeof raw.task !== "string") return malformedResolve(correlation, "expected a string task");
  if (typeof raw.cwd !== "string") return malformedResolve(correlation, "expected a string cwd");
  const effectiveModel = raw.effectiveModel;
  if (!isRecord(effectiveModel) || !exactFields(effectiveModel, ["provider", "id"])) {
    return malformedResolve(
      correlation,
      "expected effectiveModel to be a record with exactly the string fields provider and id",
    );
  }
  if (typeof effectiveModel.provider !== "string") {
    return malformedResolve(correlation, "expected a string effectiveModel provider");
  }
  if (typeof effectiveModel.id !== "string") {
    return malformedResolve(correlation, "expected a string effectiveModel id");
  }
  return Object.freeze({
    kind: "resolved" as const,
    request: Object.freeze({
      kind: "resolve" as const,
      sessionId: correlation.sessionId,
      toolCallId: correlation.toolCallId,
      slot: correlation.slot,
      agent: raw.agent,
      task: raw.task,
      cwd: raw.cwd,
      effectiveModel: Object.freeze({ provider: effectiveModel.provider, id: effectiveModel.id }),
      respond: correlation.respond,
    }),
  });
};

const launchRequestMismatch = (
  request: PiSubagentLaunchResolveRequest,
  launch: PiEmissionLaunchExpectation,
): "agent" | "task" | "cwd" | "effective route" | null => {
  if (request.agent !== launch.agent) return "agent";
  if (request.task !== launch.task) return "task";
  if (request.cwd !== launch.cwd) return "cwd";
  if (request.effectiveModel.provider !== launch.expectation.route.provider ||
      request.effectiveModel.id !== launch.expectation.route.model) return "effective route";
  return null;
};

const emissionBindingEnvironment = (
  expectation: Extract<SpawnEmissionExpectation, { kind: "emission-enabled" }>,
): string => JSON.stringify({
  requestId: expectation.binding.requestId,
  contextDigest: expectation.contextDigest,
  kind: expectation.binding.kind.kind,
  version: expectation.binding.version,
  toolName: expectation.binding.toolName,
  schemaDigest: expectation.binding.schemaDigest,
});

type PiReadinessVerification = Awaited<ReturnType<PiEmissionRpcDirective["verifyReadiness"]>>;
type PiReadinessRefusal = Extract<PiReadinessVerification, { ok: false }>;

const readinessRefusal = (reason: string): PiReadinessRefusal => Object.freeze({ ok: false as const, reason });

const readinessRpcRefusal = (operation: string, thrown: unknown): PiReadinessRefusal => {
  const cause = boundedThrownCause(thrown, operation);
  return readinessRefusal(
    `Emission readiness RPC ${operation} failed (${cause.name}: ${cause.message}). ` +
      "Inspect the child RPC channel, then retry the same issued request after restoring the launcher.",
  );
};

/** One readiness RPC step: await the call, then parse its response. A throw
 * from the call is refused as `<operation>`, a throw while parsing the
 * response as `<operation> response`; a parse failure is an RPC protocol
 * violation refused with its reason. Child readiness states are never refused
 * here — they parse into the gate's observations and the gate decides. */
const readinessExchange = async <T, R>(
  operation: string,
  call: () => Promise<T>,
  parseResponse: (response: T) => DomainResult<R, string>,
): Promise<DomainResult<R, PiReadinessRefusal>> => {
  let response: T;
  try {
    response = await call();
  } catch (thrown) {
    return failure(readinessRpcRefusal(operation, thrown));
  }
  try {
    const parsed = parseResponse(response);
    return parsed.ok ? success(parsed.value) : failure(readinessRefusal(parsed.error));
  } catch (thrown) {
    return failure(readinessRpcRefusal(`${operation} response`, thrown));
  }
};

/** Whether discovery listed the readiness command as an extension command. A
 *  malformed inventory breaks the RPC protocol; it is not an absent command. */
const parseReadinessCommandListing = (commands: unknown): DomainResult<boolean, string> => {
  if (!Array.isArray(commands) || !commands.every((command) =>
    isRecord(command) && typeof command.name === "string" &&
    (command.source === undefined || typeof command.source === "string"))) {
    return failure("Emission readiness RPC get_commands returned a malformed command inventory");
  }
  return success(commands.some((command) =>
    command.name === EMISSION_READINESS_COMMAND && command.source === "extension"));
};

/** The one invocation's entries as the gate's readiness observation: exactly
 *  one bound readiness custom entry is observed; any other answer is malformed
 *  readiness. A non-list breaks the RPC protocol. */
const parseReadinessEntries = (entries: unknown): DomainResult<ReadinessObservation, string> => {
  if (!Array.isArray(entries)) return failure("Emission readiness RPC invocation returned a malformed entry list");
  if (entries.length !== 1) {
    return success(Object.freeze({
      kind: "malformed" as const,
      reason: `readiness invocation produced ${entries.length} entries; exactly one is required`,
    }));
  }
  const entry = entries[0];
  if (!isRecord(entry) || entry.customType !== EMISSION_READINESS_ENTRY_TYPE || !Object.hasOwn(entry, "data")) {
    return success(Object.freeze({
      kind: "malformed" as const,
      reason: `readiness invocation did not produce one ${EMISSION_READINESS_ENTRY_TYPE} custom entry`,
    }));
  }
  return success(Object.freeze({ kind: "observed" as const, payload: entry.data }));
};

/** The child's route after `set_model`, as the gate's route observation. */
const parseRouteState = (state: unknown): RouteObservation => {
  if (!isRecord(state) || !isRecord(state.model) ||
      typeof state.model.provider !== "string" || typeof state.model.id !== "string") {
    return Object.freeze({
      kind: "failed" as const,
      reason: "Emission readiness RPC get_state returned no exact provider/model record",
    });
  }
  return Object.freeze({
    kind: "bound" as const,
    model: Object.freeze({
      provider: state.model.provider,
      id: state.model.id,
      api: typeof state.model.api === "string" ? state.model.api : null,
      baseUrl: typeof state.model.baseUrl === "string" ? state.model.baseUrl : null,
    }),
  });
};

const startupExpectationOf = (
  launch: PiEmissionLaunchExpectation,
  admittedAt: EngineRevision,
): EmissionStartupExpectation => Object.freeze({
  binding: launch.expectation.binding,
  contextDigest: launch.expectation.contextDigest,
  revision: admittedAt,
  readinessCommand: EMISSION_READINESS_COMMAND,
  route: Object.freeze({
    kind: "issued-model" as const,
    provider: launch.expectation.route.provider,
    modelId: launch.expectation.route.model,
  }),
});

/** The installed launcher hands the verifier a client over an answering RPC
 *  channel (its own channel check precedes the verifier), so the verifier's
 *  channel step is the observed fact, not a further exchange: a channel that
 *  stops answering surfaces as the next exchange's RPC refusal. */
const CHANNEL_ANSWERING: ChannelObservation = Object.freeze({ channelAlive: true, channelDiagnostic: null });

/**
 * The verifier's adapter of the launcher step port
 * (`pi/emission-readiness-sequence.ts`): each step is one RPC exchange whose
 * response is parsed into the gate's observations, and every transport or
 * protocol failure is the bounded RPC refusal. Exactly one readiness
 * invocation, and none for an unlisted command — the sequence guarantees it,
 * and the installed launcher also enforces the count and refuses prompt
 * delivery if a verifier cheats. Route selection follows readiness: set_model,
 * then the exact provider/model get_state observes.
 */
const verifierSteps = (client: PiSubagentReadinessClient): EmissionStartupSteps<PiReadinessRefusal> => Object.freeze({
  observeChannel: async () => success(CHANNEL_ANSWERING),
  discoverReadinessCommand: () => readinessExchange("get_commands", () => client.getCommands(), (commands) => {
    const listed = parseReadinessCommandListing(commands);
    return listed.ok ? success(Object.freeze({ commandListed: listed.value })) : listed;
  }),
  observeReadiness: () => readinessExchange("invoke_readiness", () => client.invokeReadiness(), (entries) => {
    const observation = parseReadinessEntries(entries);
    return observation.ok ? success(Object.freeze({ readiness: observation.value })) : observation;
  }),
  bindRoute: async (route) => {
    const bound = await readinessExchange("set_model", () => client.setModel(route.provider, route.modelId), () => success(undefined));
    if (!bound.ok) return bound;
    return readinessExchange("get_state", () => client.getState(), (state) => success(parseRouteState(state)));
  },
  // The gate reads the child's payload: a hostile payload's throw is a
  // bounded refusal of the invocation's response, never a rejected verifier.
  gateThrew: (thrown) => readinessRpcRefusal("invoke_readiness response", thrown),
});

/**
 * The verifier the installed launcher runs before the Task prompt: the one
 * launcher step sequence over the verifier's RPC adapter, every child state
 * refused by the gate's one vocabulary (`pi/emission-readiness-gate.ts`).
 */
const readinessVerifier = (
  launch: PiEmissionLaunchExpectation,
  admittedAt: EngineRevision,
): PiEmissionRpcDirective["verifyReadiness"] => async (client) => {
  const run = await runEmissionStartupSequence(startupExpectationOf(launch, admittedAt), verifierSteps(client));
  if (!run.ok) return run.error;
  const decision = run.value.decision;
  return decision.kind === "open" ? Object.freeze({ ok: true as const }) : readinessRefusal(decision.message);
};

/** One staged batch, immutable: what its dispatch guard knows of it (its
 *  Admission Revision, or its refusal) and the emission launches not yet
 *  resolved. Resolving a child replaces the record in the bridge's map. */
type StagedLaunchBatch = Readonly<{
  sessionId: string;
  dispatch: BatchDispatchRevision;
  launches: ReadonlyMap<string, PiEmissionLaunchExpectation>;
}>;

/** The batch's launches by slot; a slot staged twice is refused. */
const parseStagedLaunches = (
  admission: PiLaunchBatchAdmission,
  launches: readonly PiEmissionLaunchExpectation[],
): DomainResult<ReadonlyMap<string, PiEmissionLaunchExpectation>, string> => {
  const bySlot = new Map<string, PiEmissionLaunchExpectation>();
  for (const launch of launches) {
    const key = slotKey(launch.slot);
    if (bySlot.has(key)) {
      return failure(
        `emission launch capability already exists for ${admission.toolCallId}/${launch.slot.kind}[${launch.slot.index}]`,
      );
    }
    bySlot.set(key, Object.freeze(launch));
  }
  return success(bySlot);
};

/** `launches` without the one at `key`. */
const withoutLaunch = (
  launches: ReadonlyMap<string, PiEmissionLaunchExpectation>,
  key: string,
): ReadonlyMap<string, PiEmissionLaunchExpectation> =>
  new Map([...launches].filter(([slot]) => slot !== key));

type StagedChildResolution = Readonly<{
  /** `null` leaves the child to the launcher's ordinary start. */
  reply: Exclude<PiSubagentLaunchReply, { kind: "not-admitted" }> | null;
  batch: StagedLaunchBatch;
}>;

/**
 * The reply to one child of a staged batch, and the batch after it. One run,
 * one revision: a child the dispatch guard refuses gets the batch's one
 * Checkout Move, its staged launch (if any) is dropped, and the batch stays
 * refused for every child it has left. Otherwise the reply is `null` when the
 * child carries no staged launch, a `refused` reply when the child does not
 * match its issued launch (the launch is kept), or the emission-rpc directive,
 * which consumes the launch.
 */
const resolveStagedChild = (
  batch: StagedLaunchBatch,
  request: PiSubagentLaunchResolveRequest,
  observeCheckout: PiCheckoutObserver,
): StagedChildResolution => {
  const key = slotKey(request.slot);
  const verdict = judgeChildDispatch(batch.dispatch, request.slot, observeCheckout);
  if (verdict.kind === "refused") {
    return Object.freeze({
      reply: Object.freeze({
        kind: "refused" as const,
        reason: renderCheckoutMove(verdict.refusal.move, LOOM_COMMANDS.adoptEngineRevision),
      }),
      batch: Object.freeze({ ...batch, dispatch: verdict.refusal, launches: withoutLaunch(batch.launches, key) }),
    });
  }
  const launch = batch.launches.get(key);
  if (launch === undefined) return Object.freeze({ reply: null, batch });

  const mismatch = launchRequestMismatch(request, launch);
  if (mismatch !== null) {
    return Object.freeze({
      reply: Object.freeze({
        kind: "refused" as const,
        reason: `staged emission launch ${request.toolCallId}/${request.slot.kind}[${request.slot.index}] does not match its issued ${mismatch}`,
      }),
      batch,
    });
  }

  return Object.freeze({
    reply: Object.freeze({
      kind: "emission-rpc" as const,
      directive: Object.freeze({
        kind: "emission-rpc" as const,
        bindingEnv: emissionBindingEnvironment(launch.expectation),
        expectedProvider: launch.expectation.route.provider,
        expectedModel: launch.expectation.route.model,
        expectedToolName: launch.expectation.binding.toolName,
        verifyReadiness: readinessVerifier(launch, admissionRevisionOf(batch.dispatch)),
      }),
    }),
    batch: Object.freeze({ ...batch, launches: withoutLaunch(batch.launches, key) }),
  });
};

/** Register the synchronous request/reply adapter consumed by the installed
 * normal subagent launcher. The bridge owns no model process; it retains only
 * admitted batches and their request-bound launch capabilities until
 * result/shutdown cleanup, and judges every child of a staged batch against
 * the batch's Admission Revision through `observeCheckout` before it starts. */
export function registerPiEmissionLaunchBridge(
  events: PiSubagentLaunchEventBus | undefined,
  observeCheckout: PiCheckoutObserver,
): PiEmissionLaunchBridge {
  if (events === undefined) {
    // No launcher can start a child without an event bus to resolve over, so
    // there is no dispatch to guard: a batch without emission launches stages
    // as nothing, and one with them is refused.
    return Object.freeze({
      probe: (): PiEmissionLaunchAvailability => Object.freeze({
        kind: "unavailable" as const,
        reason: "this Pi runtime exposes no extension event bus",
      }),
      stage: (_admission, launches): PiEmissionLaunchStage => launches.length === 0
        ? Object.freeze({ ok: true as const })
        : Object.freeze({
            ok: false as const,
            reason: "Emission launch unavailable: this Pi runtime exposes no extension event bus",
          }),
      settleToolCall: (): BatchDispatchRefusal | null => null,
      removeToolCall: (): void => undefined,
      removeSession: (): void => undefined,
    });
  }

  const batches = new Map<string, StagedLaunchBatch>();
  events.on(LOOM_SUBAGENT_LAUNCH_CHANNEL, (raw) => {
    const parsed = parsePiSubagentLaunchResolveRequest(raw);
    if (parsed.kind === "silent") return;
    if (parsed.kind === "malformed") {
      // Correlation holds but the launch shape does not: answer EXACTLY ONCE
      // with a bounded, field-specific refusal — never throw, never compare
      // against a cast, never mint a directive from untrusted shape.
      parsed.correlation.respond(Object.freeze({
        kind: "refused" as const,
        reason: `staged emission launch resolve is malformed: ${parsed.reason}`,
      }));
      return;
    }
    const request = parsed.request;
    const key = batchKey(request.sessionId, request.toolCallId);
    const batch = batches.get(key);
    // A child of no batch Loom admitted is no Loom dispatch: not admitted.
    if (batch === undefined) return;
    const resolved = resolveStagedChild(batch, request, observeCheckout);
    batches.set(key, resolved.batch);
    if (resolved.reply !== null) request.respond(resolved.reply);
  });

  return Object.freeze({
    probe: (): PiEmissionLaunchAvailability => {
      let replies = 0;
      let malformedReplyReason: string | null = null;
      const probe: PiSubagentLaunchCapabilityProbe = Object.freeze({
        kind: "capability",
        version: 2,
        respond: (reply) => {
          replies += 1;
          const parsed = parsePiSubagentLaunchCapabilityReply(reply);
          if (!parsed.ok && malformedReplyReason === null) malformedReplyReason = parsed.error.reason;
        },
      });
      try {
        events.emit(LOOM_SUBAGENT_LAUNCH_CHANNEL, probe);
      } catch (thrown) {
        const cause = boundedThrownCause(thrown, "emission launcher capability probe");
        return Object.freeze({
          kind: "unavailable" as const,
          reason: `the installed subagent launcher capability probe failed (${cause.name}: ${cause.message})`,
        });
      }
      if (replies !== 1) {
        return Object.freeze({
          kind: "unavailable" as const,
          reason: replies > 1
            ? `multiple launcher capabilities answered ${LOOM_SUBAGENT_LAUNCH_CHANNEL}; reload a single installed launcher`
            : `the installed subagent launcher does not advertise ${LOOM_SUBAGENT_LAUNCH_CHANNEL}`,
        });
      }
      if (malformedReplyReason !== null) {
        return Object.freeze({
          kind: "unavailable" as const,
          reason: `the installed subagent launcher returned an incompatible v2 capability response: ${malformedReplyReason}`,
        });
      }
      return Object.freeze({ kind: "available" as const });
    },
    stage: (admission, launches): PiEmissionLaunchStage => {
      const key = batchKey(admission.sessionId, admission.toolCallId);
      if (batches.has(key)) {
        return Object.freeze({ ok: false as const, reason: `launch batch ${admission.toolCallId} is already staged` });
      }
      const parsed = parseStagedLaunches(admission, launches);
      if (!parsed.ok) return Object.freeze({ ok: false as const, reason: parsed.error });
      batches.set(key, Object.freeze({
        sessionId: admission.sessionId,
        dispatch: openBatchDispatch(admission.admittedAt),
        launches: parsed.value,
      }));
      return Object.freeze({ ok: true as const });
    },
    settleToolCall: (sessionId, toolCallId): BatchDispatchRefusal | null => {
      const key = batchKey(sessionId, toolCallId);
      const dispatch = batches.get(key)?.dispatch;
      batches.delete(key);
      return dispatch?.kind === "refused" ? dispatch : null;
    },
    removeToolCall: (sessionId, toolCallId): void => {
      batches.delete(batchKey(sessionId, toolCallId));
    },
    removeSession: (sessionId): void => {
      for (const [key, batch] of batches) {
        if (batch.sessionId === sessionId) batches.delete(key);
      }
    },
  });
}

/** The launch slot of the child at `index`, in the batch's dispatched mode as
 *  the one mode selection reads it (`selectPiSpawnMode`), so a schema echo
 *  (`chain: []` beside `tasks`) never names a mode Pi does not run. */
export function piSubagentLaunchSlot(raw: unknown, index: number): PiSubagentLaunchSlot {
  const mode = selectPiSpawnMode(raw);
  if (mode === null) throw new Error("Pi subagent input populates no single spawn mode");
  if (mode.kind !== "single") return Object.freeze({ kind: mode.kind, index });
  if (index !== 0) throw new Error(`single Pi subagent launch cannot address slot ${index}`);
  return Object.freeze({ kind: "single" as const, index: 0 });
}

export type PiReservedEmissionLaunch = Readonly<{
  slot: PiSubagentLaunchSlot;
  binding: IssuedEmissionBindingOf<"reviewer-payload">;
  contextDigest: ContextDigest;
}>;

const isReviewerEmissionBinding = (
  binding: IssuedEmissionBinding,
): binding is IssuedEmissionBindingOf<"reviewer-payload"> =>
  binding.kind.kind === "reviewer-payload";

export const reservedReviewerEmissionLaunch = (
  expectation: SpawnEmissionExpectation,
  rawInput: unknown,
  index: number,
): PiReservedEmissionLaunch | null => {
  if (expectation.kind !== "emission-enabled" || !isReviewerEmissionBinding(expectation.binding)) return null;
  return Object.freeze({
    slot: piSubagentLaunchSlot(rawInput, index),
    binding: expectation.binding,
    contextDigest: expectation.contextDigest,
  });
};
