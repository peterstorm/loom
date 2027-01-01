/**
 * Contract Status (CT-1): what each Acceptance Contract has frozen, which
 * Requirement it covers is due in which Wave, whether a Contract Revision
 * happened, and how its acceptance tests stood at each completed Wave Gate —
 * projected from a parsed TaskGraph, then rendered as lines.
 *
 * Two pure steps (AD-1): `contractStatusView` derives the view ADT from the
 * frozen surface in `contract-status-types.ts`; `renderContractStatus`
 * formats it. Both are total over every graph the State File parser admits:
 * no filesystem, no clock, no throw. The due-Wave rule is `dueWaves`, owned by
 * the acceptance-contract module and never re-derived here.
 */

import { match } from "ts-pattern";
import type { TaskGraph } from "../types";
import {
  acceptanceTrend,
  coveredAnchors,
  dueWaves,
  isLate,
  renderAcceptanceStanding,
  renderUnjudgedWaves,
  unjudgedWaves,
  type AcceptanceContract,
  type ContractTaskView,
  type GateAcceptanceFacts,
} from "./acceptance-contract";
import {
  NO_ACCEPTANCE_CONTRACTS,
  type AnchorDue,
  type ContractFreezeStatus,
  type ContractStatusView,
  type ContractStatusViewFn,
  type CoveredAnchorStatus,
  type RenderContractStatusFn,
} from "./contract-status-types";

/** The freeze as the operator reads it; a revised freeze keeps only its
 *  re-stamped paths, because its roster is cleared until the next Wave Gate. */
function freezeStatus(contract: AcceptanceContract): ContractFreezeStatus {
  return match(contract.freeze)
    .with({ state: "awaiting-red" }, (): ContractFreezeStatus => Object.freeze({ state: "awaiting-red" }))
    .with({ state: "frozen" }, ({ wave, roster }): ContractFreezeStatus => Object.freeze({ state: "frozen", wave, roster }))
    .with({ state: "revised" }, ({ paths }): ContractFreezeStatus => Object.freeze({ state: "revised", paths }))
    .exhaustive();
}

/** Each covered anchor in `coveredAnchors()` order, with its due Wave, or
 *  unclaimed when no Task other than the contract Task claims it. */
function coveredStatus(contract: AcceptanceContract, tasks: readonly ContractTaskView[]): readonly CoveredAnchorStatus[] {
  const waves = dueWaves(contract, tasks);
  return Object.freeze(coveredAnchors(contract).map((anchor): CoveredAnchorStatus => Object.freeze({
    anchor,
    due: Object.freeze<AnchorDue>(Object.hasOwn(waves, anchor) ? { kind: "wave", wave: waves[anchor]! } : { kind: "unclaimed" }),
  })));
}

/** What each completed Wave Gate archived of the acceptance files, in completion order. */
const archivedAcceptance = ({ wave_gate_history: history }: TaskGraph): readonly GateAcceptanceFacts[] =>
  (history ?? []).flatMap(({ wave, completionSuite: { acceptance } }) => acceptance === undefined ? [] : [{ wave, facts: acceptance.facts }]);

export const contractStatusView: ContractStatusViewFn = (graph) => {
  const gates = archivedAcceptance(graph);
  return Object.freeze((graph.acceptance_contracts ?? []).map((contract): ContractStatusView => Object.freeze({
    id: contract.id,
    title: contract.title,
    contractTask: contract.contractTask,
    freeze: freezeStatus(contract),
    covered: coveredStatus(contract, graph.tasks),
    revisions: contract.revisions.length,
    seamDeferral: contract.runtimeSeamDeferral ?? null,
    unjudged: unjudgedWaves(contract, graph),
    lateReason: contract.lateReason ?? null,
    trend: acceptanceTrend(contract, gates),
  })));
};

const revisionCount = (count: number): string => `${count} ${count === 1 ? "revision" : "revisions"}`;

function freezeLines({ freeze, revisions }: ContractStatusView): readonly string[] {
  return match(freeze)
    .with({ state: "awaiting-red" }, () => ["awaiting RED"])
    .with({ state: "frozen" }, ({ wave, roster }) => [
      `frozen at Wave ${wave}`,
      ...roster.map(({ file, name, anchors }) => `${file} › ${name} — ${anchors.join(", ")}`),
    ])
    .with({ state: "revised" }, ({ paths }) => [
      `revised (${revisionCount(revisions)}); roster cleared until the next Wave Gate re-records it`,
      ...paths.map(({ path }) => path),
    ])
    .exhaustive();
}

const coveredLine = ({ anchor, due }: CoveredAnchorStatus): string =>
  match(due)
    .with({ kind: "wave" }, ({ wave }) => `${anchor} due Wave ${wave}`)
    .with({ kind: "unclaimed" }, () => `${anchor} unclaimed`)
    .exhaustive();

/** A deferred runtime-seam check (ADR-0140): when it was granted, then per
 *  acceptance file the seams still owed and the later Tasks writing its
 *  support modules. */
const seamDeferralLines = ({ seamDeferral }: ContractStatusView): readonly string[] => seamDeferral === null ? [] : [
  `runtime seams deferred at Wave ${seamDeferral.wave}; checked at the first GREEN judgement`,
  ...seamDeferral.files.map(({ path, seams, owners }) =>
    `${path}: ${seams.join(", ")} — owed by ${owners.map(({ task, wave, module }) => `${task} (Wave ${wave}, ${module})`).join(", ")}`),
];

/** The Waves nothing judges, with the plan's reason once they make the contract late (ADR-0227). */
function unjudgedLines({ unjudged, lateReason }: ContractStatusView): readonly string[] {
  if (unjudged === null) return [];
  const waves = renderUnjudgedWaves(unjudged);
  if (!isLate(unjudged)) return [waves];
  return [`${waves} (${lateReason === null ? "no reason recorded" : `reason: ${lateReason}`})`];
}

function contractLines(view: ContractStatusView): readonly string[] {
  return [
    `${view.id}  ${view.title}  (contract Task ${view.contractTask})`,
    ...freezeLines(view),
    ...seamDeferralLines(view),
    ...view.covered.map(coveredLine),
    ...unjudgedLines(view),
    ...view.trend.map(renderAcceptanceStanding),
    ...(view.revisions > 0 ? [`revisions: ${view.revisions}`] : []),
  ];
}

/** One line for each contract that is built in Waves no gate judges, naming them: what population tells the operator. */
export const unjudgedWavesNotice = (graph: TaskGraph): readonly string[] =>
  Object.freeze(contractStatusView(graph).flatMap((view) => unjudgedLines(view).map((line) => `${view.id}: ${line}`)));

/** Per contract, how its acceptance tests stood at Wave `wave`'s gate: what that gate's completion tells the operator. */
export const waveAcceptanceNotice = (graph: TaskGraph, wave: number): readonly string[] =>
  Object.freeze(contractStatusView(graph).flatMap(({ id, trend }) => trend
    .filter((standing) => standing.wave === wave)
    .map((standing) => `${id}: ${renderAcceptanceStanding(standing)}`)));

export const renderContractStatus: RenderContractStatusFn = (graph) => {
  const views = contractStatusView(graph);
  return Object.freeze(views.length === 0 ? [NO_ACCEPTANCE_CONTRACTS] : views.flatMap(contractLines));
};
