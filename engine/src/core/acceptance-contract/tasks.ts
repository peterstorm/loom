/**
 * What a contract derives from the TaskGraph's Tasks: its frozen paths, the
 * one Task that writes them, the claimants that complete its Requirements,
 * each Requirement's completion Wave, the red window, and the persisted form
 * population stamps.
 */

import { match } from "ts-pattern";
import type { DomainResult, NonEmpty } from "../orchestration-contract";
import { samePlanPath } from "../plan-path-match";
import { ACCEPTANCE_RED_WINDOW, type VerificationPolicy } from "../verification-policy";
import { allOk, err, freeze, mapNonEmpty, nonEmpty, nonEmptyOf, ok } from "./kernel";
import type { AcceptanceContract, ContractTaskView, LateContractReason, PlanContract, RuntimeSeam } from "./model";

/** Every path the freeze covers: the types file (if any), then each acceptance file. */
export function frozenPaths(contract: Pick<AcceptanceContract, "types" | "acceptance">): NonEmpty<string> {
  const acceptance = contract.acceptance.map(({ path }) => path);
  return contract.types.kind === "file"
    ? Object.freeze([contract.types.path, ...acceptance])
    : Object.freeze([acceptance[0], ...acceptance.slice(1)]);
}

/**
 * The contract's types file once an Acceptance Freeze covers it: `frozen`, or
 * `revised` until the next gate re-records its roster. Null while the contract
 * Task may still change it, and for a contract that shares no types file.
 */
export function settledTypesPath({ types, freeze: stamp }: Pick<AcceptanceContract, "types" | "freeze">): string | null {
  return match(stamp)
    .with({ state: "awaiting-red" }, () => null)
    .with({ state: "frozen" }, { state: "revised" }, () => types.kind === "file" ? types.path : null)
    .exhaustive();
}

/** One frozen path of a contract, named with the contract that freezes it. */
export type WriterFrozenPath = Readonly<{ path: string; contract: string }>;

/**
 * Every frozen path of each contract `taskId` writes (its `contractTask`), in
 * contract order then freeze order: the paths a contract writer may hold
 * byte-identical when it re-freezes a revised contract (ADR-0104).
 */
export function writerFrozenPaths(
  contracts: readonly Pick<AcceptanceContract, "id" | "contractTask" | "types" | "acceptance">[],
  taskId: string,
): readonly WriterFrozenPath[] {
  return Object.freeze(contracts
    .filter(({ contractTask }) => contractTask === taskId)
    .flatMap((contract) => frozenPaths(contract).map((path) => freeze({ path, contract: contract.id }))));
}

/** The Requirements the contract's acceptance files decide, in declaration order. */
export function coveredAnchors(contract: Pick<AcceptanceContract, "acceptance">): readonly string[] {
  return Object.freeze([...new Set(contract.acceptance.flatMap(({ anchors }) => anchors))]);
}

/** Why a contract's frozen paths do not have exactly one writer. */
export type ContractWriterProblem =
  | Readonly<{ kind: "unwritten"; path: string }>
  | Readonly<{ kind: "shared"; path: string; taskIds: NonEmpty<string> }>
  | Readonly<{ kind: "split"; taskIds: NonEmpty<string> }>;

/**
 * The contract Task: the one Task whose file_list holds every frozen path,
 * with no other Task listing any of them. The one owner of that rule — plan
 * validation renders its problems, population refuses on them. Hands back the
 * writer Task itself, one of `tasks`' own elements, so a caller that reads
 * more than its id never looks it up again.
 */
export function contractWriterTask<T extends Pick<ContractTaskView, "id" | "file_list">>(
  paths: NonEmpty<string>,
  tasks: readonly T[],
): DomainResult<T, NonEmpty<ContractWriterProblem>> {
  const writerOf = (path: string): DomainResult<T, ContractWriterProblem> => {
    // Exact, not suffix-tolerant: the freeze hashes `root/path`, so the
    // writer must list that very path, not a deeper one that merely ends in it.
    const [writer, ...others] = tasks.filter((task) => (task.file_list ?? []).some((file) => samePlanPath(file, path)));
    if (writer === undefined) return err(freeze({ kind: "unwritten", path }));
    return others.length > 0
      ? err(freeze({ kind: "shared", path, taskIds: nonEmptyOf(writer.id, ...others.map(({ id }) => id)) }))
      : ok(writer);
  };
  const writers = allOk(mapNonEmpty(paths, writerOf));
  if (!writers.ok) return writers;
  const [first, ...rest] = writers.value;
  const split = [...new Set(rest.map(({ id }) => id))].filter((id) => id !== first.id);
  return split.length === 0 ? ok(first) : err(nonEmptyOf(freeze({ kind: "split", taskIds: nonEmptyOf(first.id, ...split) })));
}

/** The contract Task's id — `contractWriterTask` for callers that need only that. */
export function contractWriter(
  paths: NonEmpty<string>,
  tasks: readonly Pick<ContractTaskView, "id" | "file_list">[],
): DomainResult<string, NonEmpty<ContractWriterProblem>> {
  const writer = contractWriterTask(paths, tasks);
  return writer.ok ? ok(writer.value.id) : writer;
}

/** One writer problem as the operator message plan validation and population
 *  both report. */
export function renderContractWriterProblem(problem: ContractWriterProblem): string {
  return match(problem)
    .with({ kind: "unwritten" }, ({ path }) => `'${path}' is in no task's file_list — decompose must emit the contract task that writes it`)
    .with({ kind: "shared" }, ({ path, taskIds }) =>
      `'${path}' is in the file_list of ${taskIds.join(" and ")} — a frozen path has exactly one writer, the contract task`)
    .with({ kind: "split" }, ({ taskIds }) =>
      `frozen paths are written by ${taskIds.join(" and ")} — one contract task writes the types file and every acceptance file`)
    .exhaustive();
}

/** Which of these anchors a Task claims, in its spec_anchors order; none for
 *  the contract Task, whose tests are red by design — the one claimant rule
 *  derivation, the contract role and plan-binding validation share. */
function claimedAnchors(
  contract: Pick<AcceptanceContract, "contractTask">,
  task: Pick<ContractTaskView, "id" | "spec_anchors">,
  anchors: readonly string[],
): readonly string[] {
  return task.id === contract.contractTask ? [] : (task.spec_anchors ?? []).filter((anchor) => anchors.includes(anchor));
}

/** Whether a Task other than the contract Task claims any of these anchors. */
export const claims = (
  contract: Pick<AcceptanceContract, "contractTask">,
  task: Pick<ContractTaskView, "id" | "spec_anchors">,
  anchors: readonly string[],
): boolean => claimedAnchors(contract, task, anchors).length > 0;

/** The Wave of a contract's contract Task; undefined when the Task is not in the roster. */
export function contractWave(
  contract: Pick<AcceptanceContract, "contractTask">,
  tasks: readonly ContractTaskView[],
): number | undefined {
  return tasks.find(({ id }) => id === contract.contractTask)?.wave;
}

/** The Tasks that claim any Requirement the contract covers, other than its contract Task. */
export function contractClaimants<T extends ContractTaskView>(
  contract: Pick<AcceptanceContract, "contractTask" | "acceptance">,
  tasks: readonly T[],
): readonly T[] {
  const covered = coveredAnchors(contract);
  return tasks.filter((task) => claims(contract, task, covered));
}

/** Each covered anchor's completion Wave; an anchor nobody claims is absent. */
export function dueWaves(contract: AcceptanceContract, tasks: readonly ContractTaskView[]): Readonly<Record<string, number>> {
  return freeze(Object.fromEntries(coveredAnchors(contract).flatMap((anchor) => {
    const waves = tasks.filter((task) => claims(contract, task, [anchor])).map(({ wave }) => wave);
    return waves.length === 0 ? [] : [[anchor, Math.max(...waves)] as const];
  })));
}

/**
 * Build each plan contract's persisted form. Plan-binding validation has
 * already refused every case this rejects; it stays total so population can
 * never persist a contract without its one contract Task. Each contract
 * carries the decomposition's reason for its being late, when it gave one.
 */
export function acceptanceContractsFromPlan(
  contracts: readonly PlanContract[],
  tasks: readonly ContractTaskView[],
  lateReasons: readonly LateContractReason[] = [],
): DomainResult<readonly AcceptanceContract[], readonly string[]> {
  const errors: string[] = [];
  const built = contracts.flatMap((planContract): AcceptanceContract[] => {
    const declaration = planContract.declaration;
    if (declaration.kind === "malformed") {
      errors.push(`${planContract.id}: the declaration is malformed`);
      return [];
    }
    const writer = contractWriter(frozenPaths(declaration), tasks);
    if (!writer.ok) {
      errors.push(...writer.error.map((problem) => `${planContract.id}: ${renderContractWriterProblem(problem)}`));
      return [];
    }
    const late = lateReasons.find(({ contract }) => contract === planContract.id);
    return [freeze({
      schemaVersion: 1,
      id: planContract.id,
      title: planContract.title,
      statement: declaration.statement,
      contractTask: writer.value,
      types: declaration.types,
      acceptance: declaration.acceptance,
      supportedDomain: declaration.supportedDomain,
      ...seamsOf(declaration.runtimeSeams),
      ...(late === undefined ? {} : { lateReason: late.reason }),
      freeze: freeze({ state: "awaiting-red" }),
      revisions: Object.freeze([]),
    })];
  });
  return errors.length > 0 ? err(Object.freeze(errors)) : ok(Object.freeze(built));
}

/** The contract field for declared runtime seams: omitted when the plan declared none. */
function seamsOf(seams: readonly RuntimeSeam[]): Readonly<{ runtimeSeams?: NonEmpty<RuntimeSeam> }> {
  const declared = nonEmpty(seams);
  return declared === null ? {} : { runtimeSeams: declared };
}

/**
 * Contracts are observed only through a Wave Gate test report, so a plan that
 * declares one needs a project check that writes a report; without one, RED
 * and GREEN would go unobserved and the contracts would be prose.
 */
export function acceptanceObservationProblem(
  contracts: readonly PlanContract[],
  projectChecks: readonly Readonly<{ reportPolicy: Readonly<{ kind: string }> }>[],
): string | null {
  if (contracts.length === 0 || projectChecks.some(({ reportPolicy }) => reportPolicy.kind === "required-file")) return null;
  return `The plan declares Contracts (${contracts.map(({ id }) => id).join(", ")}), whose RED and GREEN only a Wave Gate ` +
    "test report can observe. Install .loom/verification-manifest.json with a project check that writes a JUnit report " +
    "(\"report\": { \"kind\": \"required-file\", ... }) before populating the task graph.";
}

/** The Waves in which a contract's pending testcases fail a full-suite run:
 *  from its contract Wave through the last Wave completing one of its anchors.
 *  Null when its contract Task is not in the roster. */
function redWindow(contract: AcceptanceContract, tasks: readonly ContractTaskView[]): Readonly<{ start: number; end: number }> | null {
  const start = contractWave(contract, tasks);
  return start === undefined ? null : freeze({ start, end: Math.max(start, ...Object.values(dueWaves(contract, tasks))) });
}

const inWindow = (window: Readonly<{ start: number; end: number }> | null, task: ContractTaskView): boolean =>
  window !== null && task.wave >= window.start && task.wave <= window.end;

/** The Tasks whose full-suite run would see some contract's pending testcases fail. */
export function redWindowTaskIds(
  contracts: readonly AcceptanceContract[],
  tasks: readonly ContractTaskView[],
): ReadonlySet<string> {
  const windows = contracts.map((contract) => redWindow(contract, tasks));
  return new Set(tasks.filter((task) => windows.some((window) => inWindow(window, task))).map(({ id }) => id));
}

/**
 * The policy a Task carries once its place against the red windows is known.
 * Inside a window a full-suite run sees the contract's pending acceptance
 * testcases fail, so a required task-level regression obligation could never
 * be met: it becomes the engine-only waiver `acceptance-red-window`, and the
 * Wave Gate's acceptance-aware suite is the Task's regression authority. An
 * authored waiver keeps its own reason, and outside every window the policy
 * is unchanged. The one rule population stamps on the roster, `add-task`
 * stamps on the Task it appends, and `adopt-red-window-waivers` stamps on a
 * Task an engine before that appended.
 */
export function redWindowPolicy(policy: VerificationPolicy, inRedWindow: boolean): VerificationPolicy {
  return inRedWindow && policy.regression.kind === "required"
    ? freeze({ ...policy, regression: freeze({ kind: "waived" as const, reason: ACCEPTANCE_RED_WINDOW }) })
    : policy;
}

/** A Task's role in one Acceptance Contract — the one rule the implementation
 *  brief reads; redWindowTaskIds is its set-valued sibling for population. */
export type ContractRole =
  | Readonly<{ kind: "contract-task" }>
  | Readonly<{ kind: "claimant"; anchors: NonEmpty<string> }>
  | Readonly<{ kind: "red-window" }>
  | Readonly<{ kind: "none" }>;

/**
 * Which role a Task plays in a contract: the one Task writing its frozen
 * surface; a claimant completing some of its Requirements; a Task running
 * inside its red window, whose full-suite run sees pending testcases fail;
 * or none.
 */
export function contractRole(
  contract: AcceptanceContract,
  task: ContractTaskView,
  tasks: readonly ContractTaskView[],
): ContractRole {
  if (task.id === contract.contractTask) return freeze({ kind: "contract-task" });
  const anchors = nonEmpty(claimedAnchors(contract, task, coveredAnchors(contract)));
  if (anchors !== null) return freeze({ kind: "claimant", anchors });
  return inWindow(redWindow(contract, tasks), task) ? freeze({ kind: "red-window" }) : freeze({ kind: "none" });
}

/** The acceptance files of each contract a Task runs in the red window of: their failures are the plan's, not the Wave's. */
export function pendingAcceptanceFiles(
  contracts: readonly AcceptanceContract[],
  task: ContractTaskView,
  tasks: readonly ContractTaskView[],
): readonly string[] {
  return contracts
    .filter((contract) => contractRole(contract, task, tasks).kind === "red-window")
    .flatMap(({ acceptance }) => acceptance.map(({ path }) => path));
}
