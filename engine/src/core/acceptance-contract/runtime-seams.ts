/**
 * The runtime-seam check (ADR-0088, ADR-0109, ADR-0140): whether a
 * contract's acceptance files, each read with its Acceptance Support Modules,
 * name every declared runtime seam in code; and, when one does not, whether
 * the gap is refused or deferred to the contract's first GREEN judgement
 * because a pending Task of a later Wave writes a support module of that file.
 *
 * One per-contract judgement (`judgeGateRuntimeSeams`) is shared by the Wave
 * Gate start preflight and the completion stamp, so the two cannot disagree
 * about the same bytes. Pure: the shell supplies the observations.
 */

import { match } from "ts-pattern";
import type { DomainResult, NonEmpty } from "../orchestration-contract";
import { samePlanPath } from "../plan-path-match";
import type { AcceptanceExpectation, ContractGateExpectation } from "./gate";
import { allOk, err, freeze, mapNonEmpty, nonEmpty, nonEmptyOf, ok } from "./kernel";
import type {
  AcceptanceContract,
  ContractTaskView,
  DeferredSeamFile,
  FrozenPathObservations,
  RuntimeSeam,
  RuntimeSeamDeferral,
  SeamOwner,
} from "./model";
import { acceptanceSupportModules } from "./support-modules";

/** One acceptance file that, with the support modules read with it (ADR-0109),
 *  does not reference one declared runtime seam. */
export type RuntimeSeamGap = Readonly<{ path: string; supportModules: readonly string[]; seam: RuntimeSeam }>;

/**
 * `text` without its comments and string literals, so only code can reference
 * a seam: a `// encodeNodeCheckpoint` comment or a string naming it does not.
 * An approximation over C-family syntax (one-line quoted strings first, then
 * line and block comments), which is what acceptance tests are written in.
 */
const codeOf = (text: string): string => text
  .replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g, " ")
  .replace(/\/\*[\s\S]*?\*\//g, " ")
  .replace(/\/\/[^\n]*/g, " ");

/** Whether the code of `text` names `symbol` as a whole identifier. */
const mentions = (text: string, symbol: string): boolean =>
  new RegExp(`(^|[^\\w$])${symbol.replace(/\$/g, "\\$")}(?![\\w$])`).test(codeOf(text));

/**
 * Every (acceptance file, runtime seam) pair where neither the file's observed
 * code nor its observed Acceptance Support Modules' (ADR-0109) reference the
 * seam (ADR-0088), in declaration order. Comments and string literals do not
 * count. An acceptance test that never names the production seam cannot be
 * running through it, as the fugue-dags DAG test that skipped the host's
 * checkpoint encoding showed. A file the shell could not read is the
 * frozen-path check's to refuse.
 */
export function runtimeSeamGaps(
  contract: Pick<AcceptanceContract, "acceptance" | "runtimeSeams">,
  observations: FrozenPathObservations,
): readonly RuntimeSeamGap[] {
  const seams = contract.runtimeSeams ?? [];
  const textOf = (path: string): string | null => {
    const observation = observations.get(path);
    return observation?.kind === "digest" ? observation.text : null;
  };
  return Object.freeze(contract.acceptance.flatMap(({ path }) => {
    const text = textOf(path);
    if (text === null) return [];
    const supportModules = acceptanceSupportModules(path, textOf);
    const texts = [text, ...supportModules.flatMap((module) => textOf(module) ?? [])];
    return seams
      .filter(({ symbol }) => !texts.some((read) => mentions(read, symbol)))
      .map((seam) => freeze({ path, supportModules, seam }));
  }));
}

/** The operator sentence for runtime-seam gaps (ADR-0109's wording). */
export const renderRuntimeSeamGaps = (gaps: readonly RuntimeSeamGap[]): string =>
  "acceptance tests must run through the production path; " +
  gaps.map(({ path, supportModules, seam }) => {
    const reader = supportModules.length === 0
      ? `'${path}' does not`
      : `'${path}' and its support modules (${supportModules.map((module) => `'${module}'`).join(", ")}) do not`;
    return `${reader} reference runtime seam ${seam.symbol}${seam.source === null ? "" : ` (${seam.source})`}`;
  }).join("; ");

/** The Task fields a deferral reads: where the Task runs, what it writes, and
 *  whether it has settled (`completed`). */
export type SeamOwnerTaskView = Pick<ContractTaskView, "id" | "wave" | "file_list"> & Readonly<{ status: string }>;

/**
 * How a seam check judges a gap.
 * - `strict`: every gap refuses. `occasion` says why the check runs: `settle`
 *   when the gate settles acceptance bytes (a freeze, a revision, the
 *   re-stamp after one), `first-green` when it is a deferred check falling due.
 * - `deferrable`: a gap defers when its file has an owner, a Task of a Wave
 *   after `wave` that is not `completed` and lists one of the file's support
 *   modules; a gap with no owner refuses.
 */
export type RuntimeSeamCheck =
  | Readonly<{ kind: "strict"; occasion: "settle" | "first-green" }>
  | Readonly<{ kind: "deferrable"; wave: number; tasks: readonly SeamOwnerTaskView[] }>;

/** What one seam check decides about one contract's observed acceptance files. */
export type RuntimeSeamDecision =
  | Readonly<{ kind: "satisfied" }>
  | Readonly<{ kind: "deferred"; deferral: RuntimeSeamDeferral }>
  /** Only the gaps that could not defer: those with no owner, or every gap under a strict check. */
  | Readonly<{ kind: "refused"; gaps: NonEmpty<RuntimeSeamGap> }>;

const SATISFIED: RuntimeSeamDecision = freeze({ kind: "satisfied" });

/** The owners of a file with these support modules under a deferrable check:
 *  per module in discovery order, each unsettled Task of a later Wave listing it. */
function seamOwners(supportModules: readonly string[], wave: number, tasks: readonly SeamOwnerTaskView[]): readonly SeamOwner[] {
  return supportModules.flatMap((module) => tasks
    .filter((task) => task.wave > wave && task.status !== "completed" && (task.file_list ?? []).some((file) => samePlanPath(file, module)))
    .map((task) => freeze({ task: task.id, wave: task.wave, module })));
}

/** A gap whose file has at least one owner. */
type OwnedGap = Readonly<{ gap: RuntimeSeamGap; owners: NonEmpty<SeamOwner> }>;

/** One deferred file per acceptance file the gaps name, in gap order. */
function deferredFiles(owned: NonEmpty<OwnedGap>): NonEmpty<DeferredSeamFile> {
  const [first, ...rest] = [...new Set(owned.map(({ gap }) => gap.path))].map((path): DeferredSeamFile => {
    const [head, ...others] = owned.filter(({ gap }) => gap.path === path);
    return freeze({
      path,
      seams: nonEmptyOf(head.gap.seam.symbol, ...others.map(({ gap }) => gap.seam.symbol)),
      owners: head.owners,
    });
  });
  return nonEmptyOf(first, ...rest);
}

/**
 * The one runtime-seam decision (ADR-0140): satisfied when every acceptance
 * file, with its support modules, names every seam; otherwise refused under a
 * strict check, and under a deferrable one deferred when every gap's file has
 * an owner, else refused with the gaps that have none.
 */
export function decideRuntimeSeams(
  contract: Pick<AcceptanceContract, "acceptance" | "runtimeSeams">,
  observations: FrozenPathObservations,
  check: RuntimeSeamCheck,
): RuntimeSeamDecision {
  const gaps = nonEmpty(runtimeSeamGaps(contract, observations));
  if (gaps === null) return SATISFIED;
  if (check.kind === "strict") return freeze({ kind: "refused", gaps });
  const owned = allOk(mapNonEmpty(gaps, (gap): DomainResult<OwnedGap, RuntimeSeamGap> => {
    const owners = nonEmpty(seamOwners(gap.supportModules, check.wave, check.tasks));
    return owners === null ? err(gap) : ok(freeze({ gap, owners }));
  }));
  return owned.ok
    ? freeze({ kind: "deferred", deferral: freeze({ wave: check.wave, files: deferredFiles(owned.value) }) })
    : freeze({ kind: "refused", gaps: owned.error });
}

/** Whether a gate judges the contract GREEN: it is past its contract Wave
 *  and at least one covered Requirement is due by this Wave. */
const judgesGreen = (expected: ContractGateExpectation, wave: number): boolean =>
  expected.phase === "green" && Object.values(expected.dueWave).some((due) => due <= wave);

/**
 * The seam check a Wave Gate's completion owes one contract it judges, or
 * null when it owes none (ADR-0140):
 * - the contract Wave's RED freeze: deferrable;
 * - the first gate after a Contract Revision: deferrable while the contract
 *   still carries a deferral and no covered Requirement is due, else strict;
 * - a frozen contract carrying a deferral, at a gate where a covered
 *   Requirement is due (its first GREEN judgement): strict;
 * - anything else: none, so a frozen contract is not re-read (ADR-0109).
 */
export function gateRuntimeSeamCheck(
  contract: Pick<AcceptanceContract, "freeze" | "runtimeSeamDeferral">,
  expected: ContractGateExpectation,
  wave: number,
  tasks: readonly SeamOwnerTaskView[],
): RuntimeSeamCheck | null {
  const deferrable: RuntimeSeamCheck = freeze({ kind: "deferrable", wave, tasks });
  if (expected.phase === "red") return deferrable;
  const owed = contract.runtimeSeamDeferral !== undefined;
  const green = judgesGreen(expected, wave);
  return match(contract.freeze)
    .returnType<RuntimeSeamCheck | null>()
    .with({ state: "revised" }, () => owed && !green
      ? deferrable
      : freeze({ kind: "strict", occasion: owed ? "first-green" : "settle" }))
    .with({ state: "frozen" }, () => owed && green ? freeze({ kind: "strict", occasion: "first-green" }) : null)
    .with({ state: "awaiting-red" }, () => null)
    .exhaustive();
}

/** One contract's seam check at one gate, and what it decided. */
export type GateRuntimeSeamJudgement = Readonly<{
  contract: AcceptanceContract;
  check: RuntimeSeamCheck;
  decision: RuntimeSeamDecision;
}>;

/** What one gate's completion decides about one contract's runtime seams from
 *  these observations, or null when the gate owes it no seam check: the one
 *  judgement the start preflight and the completion stamp share. */
export function judgeGateRuntimeSeams(
  contract: AcceptanceContract,
  expected: ContractGateExpectation,
  wave: number,
  tasks: readonly SeamOwnerTaskView[],
  observations: FrozenPathObservations,
): GateRuntimeSeamJudgement | null {
  const check = gateRuntimeSeamCheck(contract, expected, wave, tasks);
  return check === null ? null : freeze({ contract, check, decision: decideRuntimeSeams(contract, observations, check) });
}

/** Every seam judgement one gate's completion would make, in contract order. */
export function gateRuntimeSeamJudgements(
  contracts: readonly AcceptanceContract[],
  expectation: AcceptanceExpectation,
  tasks: readonly SeamOwnerTaskView[],
  observations: FrozenPathObservations,
): readonly GateRuntimeSeamJudgement[] {
  return Object.freeze(contracts.flatMap((contract) => {
    const expected = expectation.contracts.find(({ contract: id }) => id === contract.id);
    const judged = expected === undefined ? null : judgeGateRuntimeSeams(contract, expected, expectation.wave, tasks, observations);
    return judged === null ? [] : [judged];
  }));
}

/** What the Wave Gate start makes of the seam judgements its completion would
 *  make: refused when any is, naming every refusal, else clear with each
 *  deferral the completion would record. */
export type RuntimeSeamPreflight =
  | Readonly<{ kind: "clear"; deferrals: readonly string[] }>
  | Readonly<{ kind: "refused"; message: string }>;

const SEAM_REMEDY = "Name each seam in code in the acceptance file or in an Acceptance Support Module it imports by a relative path " +
  "inside its own test directory (ADR-0109). At the contract Wave's RED freeze a gap defers instead when that support module " +
  "exists and a pending Task of a later Wave lists it in its file_list (ADR-0140).";

/** The start preflight over `judgements` (ADR-0140): the completion's own
 *  refusal sentences, before any reviewer is spawned. */
export function runtimeSeamPreflight(wave: number, judgements: readonly GateRuntimeSeamJudgement[]): RuntimeSeamPreflight {
  const refusals = judgements.flatMap(({ contract, check, decision }) =>
    decision.kind === "refused" ? [renderRuntimeSeamRefusal(contract.id, check, decision.gaps)] : []);
  if (refusals.length > 0) {
    return freeze({
      kind: "refused",
      message: `wave ${wave}'s Wave Gate would refuse its completion for runtime seams, so it cannot start: ${refusals.join("; ")}. ${SEAM_REMEDY}`,
    });
  }
  return freeze({
    kind: "clear",
    deferrals: Object.freeze(judgements.flatMap(({ contract, decision }) =>
      decision.kind === "deferred" ? [renderRuntimeSeamDeferral(contract.id, decision.deferral)] : [])),
  });
}

/** The operator sentence for a refused seam check. A deferred check falling
 *  due says so before ADR-0109's sentence; every other refusal is that
 *  sentence alone, exactly as before deferral existed. */
const renderRuntimeSeamRefusal = (contract: string, check: RuntimeSeamCheck, gaps: readonly RuntimeSeamGap[]): string =>
  check.kind === "strict" && check.occasion === "first-green"
    ? `${contract}: its deferred runtime-seam check is due at this first GREEN judgement (ADR-0140); ${renderRuntimeSeamGaps(gaps)}`
    : `${contract}: ${renderRuntimeSeamGaps(gaps)}`;

/** The operator sentence for a deferral: per file, the seams still owed and
 *  the later Tasks writing its support modules. */
const renderRuntimeSeamDeferral = (contract: string, deferral: RuntimeSeamDeferral): string =>
  `${contract}: runtime seams deferred at Wave ${deferral.wave} to its first GREEN judgement (ADR-0140); ` +
  deferral.files.map(({ path, seams, owners }) =>
    `'${path}' and its support modules do not yet reference ${seams.join(", ")}; ` +
    `a later Wave writes ${owners.map(({ task, wave, module }) => `'${module}' (${task}, Wave ${wave})`).join(", ")}`).join("; ");

/** The contract with a seam decision applied: satisfied drops any deferral
 *  (the same contract when it carries none), deferred records it, and
 *  refused hands back the gaps for the caller to word. */
export function applyRuntimeSeamDecision(
  contract: AcceptanceContract,
  decision: RuntimeSeamDecision,
): DomainResult<AcceptanceContract, NonEmpty<RuntimeSeamGap>> {
  return match(decision)
    .returnType<DomainResult<AcceptanceContract, NonEmpty<RuntimeSeamGap>>>()
    .with({ kind: "satisfied" }, () => {
      if (contract.runtimeSeamDeferral === undefined) return ok(contract);
      const { runtimeSeamDeferral: _settled, ...rest } = contract;
      return ok(freeze(rest));
    })
    .with({ kind: "deferred" }, ({ deferral }) => ok(freeze({ ...contract, runtimeSeamDeferral: deferral })))
    .with({ kind: "refused" }, ({ gaps }) => err(gaps))
    .exhaustive();
}

/** A gate judgement applied to its contract, a refusal worded as the gate words it. */
export function settleRuntimeSeams({ contract, check, decision }: GateRuntimeSeamJudgement): DomainResult<AcceptanceContract, string> {
  const settled = applyRuntimeSeamDecision(contract, decision);
  return settled.ok ? settled : err(renderRuntimeSeamRefusal(contract.id, check, settled.error));
}
