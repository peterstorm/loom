/**
 * The one home of Reservation Liveness fixtures (ADR-0123): the session and
 * agent ids the suites share, the held reservation an executing Task carries,
 * graph observations, and the roster line a Pi grant writes.
 */
import {
  NO_GRAPH_AGENTS,
  type GraphAgentObservation,
  type GraphAgentsObservation,
  type ObservedGraphAgents,
} from "../../src/core/reservation-liveness";
import { createImplementationAttemptAuthority, type ImplementationAttemptAuthority, type ImplementationAuthorityDigest } from "../../src/core/implementation-completion";
import type { DeclaredArtifactBaseline } from "../../src/core/artifact-baseline";
import { parseAgentId, parseAgentType, parseSessionId, type AgentId, type AgentType, type SessionId } from "../../src/machine/evidence";
import type { StateManager } from "../../src/state-manager";
import type { Task, TaskGraph } from "../../src/types";
import { labelledValue } from "./parse-result";

const parsedOrThrow = <T>(label: string, parsed: T | null): T => {
  if (parsed === null) throw new Error(`fixture ${label} does not parse`);
  return parsed;
};

/** A session id, parsed as production parses one. */
export const fixtureSession = (raw: string): SessionId => parsedOrThrow(`session ${raw}`, parseSessionId(raw));
/** An agent id, parsed as production parses one. */
export const fixtureAgent = (raw: string): AgentId => parsedOrThrow(`agent ${raw}`, parseAgentId(raw));
/** An agent type, parsed as production parses one. */
export const fixtureAgentType = (raw: string): AgentType => parsedOrThrow(`agent type ${raw}`, parseAgentType(raw));

/** The session every Reservation Liveness suite runs its agents in. */
export const FIXTURE_SESSION = fixtureSession("11111111-2222-3333-4444-555555555555");
/** The implementer those suites put to work. */
export const FIXTURE_AGENT = fixtureAgent("a0123456789abcdef");
/** Its sibling. */
export const SIBLING_AGENT = fixtureAgent("afedcba9876543210");
/** The implementation agent type. */
export const IMPLEMENTER = fixtureAgentType("code-implementer-agent");

/** A graph one live implementer serves whose binding is still pending: every unclaimed reservation is held. */
export const LIVE_UNBOUND_IMPLEMENTER: GraphAgentObservation = Object.freeze({
  agents: Object.freeze([Object.freeze({
    sessionId: FIXTURE_SESSION,
    agentId: FIXTURE_AGENT,
    agentType: IMPLEMENTER,
    liveness: Object.freeze({ kind: "live", evidence: Object.freeze({ kind: "transcript-active", idleMs: 1_000 }) }),
  })]),
  claims: Object.freeze([]),
  unjudgeable: Object.freeze([]),
});

/** The graph's agents as observed at `observedAtMs`: by default none, so every reservation past its start window is reclaimable. */
export const graphObservedAt = (
  observedAtMs: number,
  graph: GraphAgentObservation = NO_GRAPH_AGENTS,
): ObservedGraphAgents => Object.freeze({ kind: "observed", observedAtMs, graph });

/** The observation registration takes now: no agent serves the graph. */
export const noAgentsNow = (): GraphAgentsObservation => graphObservedAt(Date.now());

/** How a held reservation's attempt was registered; every field defaults to the plainest registration. */
export type HeldReservationOptions = Readonly<{
  wave?: number;
  reservationId?: string;
  headSha?: string;
  /** The Task-scope baseline the attempt captured; when given, the Task also carries it (and the dirty set) as its attempt baselines. */
  taskScopeBaseline?: readonly DeclaredArtifactBaseline[];
  dirtySetBaseline?: readonly DeclaredArtifactBaseline[];
}>;

/** The exact attempt authority of a reservation `taskId` took at `reservedAt`. */
export function heldAuthority(taskId: string, reservedAt: string, options: HeldReservationOptions = {}): ImplementationAttemptAuthority {
  return labelledValue("held reservation", createImplementationAttemptAuthority({
    taskId,
    wave: options.wave ?? 1,
    semanticAttempt: 1,
    reservationId: options.reservationId ?? `held-${taskId}`,
    headSha: options.headSha ?? "1".repeat(40),
    reservedAt,
    taskScopeBaseline: options.taskScopeBaseline ?? [],
    dirtySetBaseline: options.dirtySetBaseline ?? [],
  }));
}

/** The Task fields a reservation held since `reservedAt` gives its Task. */
export type HeldReservationFields = Pick<
  Task,
  "active_implementation_attempt" | "reserved_at" | "attempt_artifact_baseline" | "attempt_repository_baseline"
>;

/**
 * The Task fields of a reservation held since `reservedAt`: its exact attempt
 * authority and the matching `reserved_at` (ADR-0098: every executing Task
 * holds one), plus the attempt baselines when the options name them.
 * Reservation Liveness judges the authority, so a fixture that sets
 * `reserved_at` alone holds nothing it can judge.
 */
export function heldReservation(taskId: string, reservedAt: string, options: HeldReservationOptions = {}): HeldReservationFields {
  const authority = heldAuthority(taskId, reservedAt, options);
  return {
    active_implementation_attempt: authority,
    reserved_at: authority.reservedAt,
    ...(options.taskScopeBaseline === undefined ? {} : {
      attempt_artifact_baseline: [...options.taskScopeBaseline],
      attempt_repository_baseline: [...(options.dirtySetBaseline ?? [])],
    }),
  };
}

/** `graph` with `taskId` executing under the reservation `held`. */
export const holding = (graph: TaskGraph, taskId: string, held: HeldReservationFields): TaskGraph => ({
  ...graph,
  executing_tasks: [taskId],
  tasks: graph.tasks.map((task) => task.id === taskId ? { ...task, ...held } : task),
});

/** Put an attempt of `taskId` in flight in `manager`'s TaskGraph, reserved when none of its files existed. Its authority digest. */
export async function startAttempt(manager: StateManager, taskId: string): Promise<ImplementationAuthorityDigest> {
  const task = manager.load().tasks.find(({ id }) => id === taskId);
  if (task === undefined) throw new Error(`fixture: the TaskGraph holds no ${taskId}`);
  const scope = [...new Set([...(task.file_list ?? []), ...(task.files_modified ?? [])])];
  const options = { wave: task.wave, dirtySetBaseline: [], taskScopeBaseline: scope.map((artifact) => ({ artifact, snapshot: { kind: "missing" as const } })) };
  const at = new Date().toISOString();
  const held = heldReservation(taskId, at, options);
  await manager.update((graph) => holding(graph, taskId, held));
  return heldAuthority(taskId, at, options).authorityDigest;
}

/**
 * The roster line a Pi write grant writes (ADR-0123): its grant id, no agent
 * type, and the host column naming the process serving it. `pid` pins the
 * host when the test knows it.
 */
export const piGrantRosterLine = (pid?: number): RegExp =>
  new RegExp(`^pi-grant-[0-9a-f]{16}\\t\\thost:${pid ?? "[1-9][0-9]*"}:([0-9]+|-|\\?)$`, "u");

/** The grant id of a Pi grant's roster line. */
export function piGrantIdOf(rosterLine: string): string {
  const id = rosterLine.split("\t")[0];
  if (id === undefined || !piGrantRosterLine().test(rosterLine)) throw new Error(`not a Pi grant roster line: ${JSON.stringify(rosterLine)}`);
  return id;
}
