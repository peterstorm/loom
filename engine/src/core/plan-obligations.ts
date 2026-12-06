/**
 * Plan Obligations: the Tasks a plan issues to its decomposition.
 *
 * A plan's `### AD-N:` decision owes one ADR Task (decompose rule 6), and a
 * declared `## Pipeline` owes one codegen Task plus one Task per node body
 * (rule 8). These used to be prose a decompose agent could forget: nothing
 * checked that AD-3 had its ADR, so a decision's record was silently dropped
 * (loom#328 B9).
 *
 * Each decompose Task now names what it answers in `plan_obligations`, a list
 * of typed references (`{"kind":"decision","id":"AD-3"}`, never a description
 * the engine would have to read), and this module decides from the plan's own
 * parse whether every issued obligation is answered exactly once.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { match } from "ts-pattern";
import { DECISION_RECORD_AGENT } from "./model-profiles";
import type { PlanDecision } from "./parse-plan-models";
import { dependsOnAny } from "./task-dependencies";
import { isRecord } from "./plain-record";
import { nonEmpty, nonEmptyOf, type NonEmpty } from "./orchestration-contract/identity";

/** One plan obligation a Task answers, by typed reference. */
export type PlanObligationRef =
  | Readonly<{ kind: "decision"; id: string }>
  | Readonly<{ kind: "pipeline-codegen" }>
  | Readonly<{ kind: "pipeline-node"; node: string }>;

export type PlanObligationParse =
  | Readonly<{ ok: true; value: readonly PlanObligationRef[] }>
  | Readonly<{ ok: false; errors: NonEmpty<string> }>;

const DECISION_ID = /^AD-[1-9]\d*$/;

/** A reference in the operator's and decompose agent's words. */
export const describePlanObligation = (ref: PlanObligationRef): string =>
  match(ref)
    .with({ kind: "decision" }, ({ id }) => `decision ${id}`)
    .with({ kind: "pipeline-codegen" }, () => "the pipeline codegen")
    .with({ kind: "pipeline-node" }, ({ node }) => `pipeline node '${node}'`)
    .exhaustive();

/** The reference as the payload spells it, for a remedy the agent can paste. */
const wireOf = (ref: PlanObligationRef): string => JSON.stringify(ref);

/**
 * An obligation's identity: its kind and the one field that names it, never
 * its display wording, so rewording `describePlanObligation` cannot change
 * which references are the same obligation.
 */
const obligationKey = (ref: PlanObligationRef): string =>
  JSON.stringify(match(ref)
    .with({ kind: "decision" }, ({ kind, id }) => [kind, id])
    .with({ kind: "pipeline-codegen" }, ({ kind }) => [kind])
    .with({ kind: "pipeline-node" }, ({ kind, node }) => [kind, node])
    .exhaustive());

const sameObligation = (left: PlanObligationRef, right: PlanObligationRef): boolean =>
  obligationKey(left) === obligationKey(right);

/** Exactly `keys`, or the error naming the first surplus key. */
function surplusKey(raw: Readonly<Record<string, unknown>>, keys: readonly string[]): string | null {
  return Object.keys(raw).find((key) => !keys.includes(key)) ?? null;
}

function parseRef(raw: unknown, at: string): Readonly<{ ok: true; value: PlanObligationRef }> | Readonly<{ ok: false; error: string }> {
  if (!isRecord(raw)) return { ok: false, error: `${at} must be an object {kind, ...}, got ${JSON.stringify(raw)}` };
  const surplus = (keys: readonly string[], spelled: string): string | null => {
    const key = surplusKey(raw, keys);
    return key === null ? null : `${at} ${spelled} carries no other key; found '${key}'`;
  };
  if (raw.kind === "decision") {
    const extra = surplus(["kind", "id"], "{kind:'decision', id}");
    if (extra !== null) return { ok: false, error: extra };
    return typeof raw.id === "string" && DECISION_ID.test(raw.id)
      ? { ok: true, value: Object.freeze({ kind: "decision", id: raw.id }) }
      : { ok: false, error: `${at} decision id must match AD-<n>, got ${JSON.stringify(raw.id)}` };
  }
  if (raw.kind === "pipeline-codegen") {
    const extra = surplus(["kind"], "{kind:'pipeline-codegen'}");
    return extra === null ? { ok: true, value: Object.freeze({ kind: "pipeline-codegen" }) } : { ok: false, error: extra };
  }
  if (raw.kind === "pipeline-node") {
    const extra = surplus(["kind", "node"], "{kind:'pipeline-node', node}");
    if (extra !== null) return { ok: false, error: extra };
    return typeof raw.node === "string" && raw.node.trim() !== "" && raw.node.trim() === raw.node
      ? { ok: true, value: Object.freeze({ kind: "pipeline-node", node: raw.node }) }
      : { ok: false, error: `${at} pipeline node must be the node's name as the plan's table spells it, got ${JSON.stringify(raw.node)}` };
  }
  return {
    ok: false,
    error: `${at} kind must be 'decision', 'pipeline-codegen' or 'pipeline-node', got ${JSON.stringify(raw.kind)}`,
  };
}

/**
 * Parse a Task's `plan_obligations`: required (an omission is refused, never
 * read as none), an array of distinct typed references. Every error names the
 * Task through `label`.
 */
export function parsePlanObligationRefs(raw: unknown, label: string): PlanObligationParse {
  if (raw === undefined) {
    return { ok: false, errors: nonEmptyOf(`${label}: missing required 'plan_obligations' (use [] when the Task answers no plan obligation)`) };
  }
  if (!Array.isArray(raw)) return { ok: false, errors: nonEmptyOf(`${label}: 'plan_obligations' must be an array of typed references`) };
  const errors: string[] = [];
  const refs: PlanObligationRef[] = [];
  for (const [index, entry] of (raw as readonly unknown[]).entries()) {
    const parsed = parseRef(entry, `${label}: plan_obligations[${index}]`);
    if (!parsed.ok) errors.push(parsed.error);
    else if (refs.some((ref) => sameObligation(ref, parsed.value))) {
      errors.push(`${label}: plan_obligations repeats ${describePlanObligation(parsed.value)}`);
    } else refs.push(parsed.value);
  }
  const defects = nonEmpty(errors);
  return defects === null ? { ok: true, value: Object.freeze(refs) } : { ok: false, errors: defects };
}

/**
 * The payload-internal half of the rule, decided at parse: a decision is
 * answered only by the ADR writer, and an ADR writer answers exactly one
 * decision and nothing else.
 */
export function answerRoleErrors(agent: string, refs: readonly PlanObligationRef[], label: string): readonly string[] {
  const decisions = refs.filter((ref): ref is Extract<PlanObligationRef, { kind: "decision" }> => ref.kind === "decision");
  if (agent !== DECISION_RECORD_AGENT) {
    return decisions.map(({ id }) =>
      `${label}: answers decision ${id}, but only an ${DECISION_RECORD_AGENT} Task writes an ADR; give ${id} its own ${DECISION_RECORD_AGENT} Task`);
  }
  return decisions.length === 1 && refs.length === 1
    ? []
    : [`${label}: an ${DECISION_RECORD_AGENT} Task answers exactly one plan decision; name it in plan_obligations as {"kind":"decision","id":"AD-<n>"}`];
}

/** What the plan issues: its decisions and, when declared, its pipeline's nodes. */
export type IssuedPlanObligations = Readonly<{
  decisions: readonly PlanDecision[];
  pipeline: Readonly<{ nodes: readonly string[] }> | null;
}>;

/** What the rule reads of one decompose Task. */
export type ObligationTaskView = Readonly<{
  id: string;
  agent: string;
  dependsOn: readonly string[];
  answers: readonly PlanObligationRef[];
}>;

export type PlanObligationProblem =
  | Readonly<{ kind: "unanswered"; obligation: PlanObligationRef; title: string | null }>
  | Readonly<{ kind: "answered-twice"; obligation: PlanObligationRef; taskIds: readonly string[] }>
  | Readonly<{ kind: "unissued"; taskId: string; obligation: PlanObligationRef }>
  | Readonly<{ kind: "node-before-codegen"; taskId: string; node: string; codegenTaskId: string }>;

type Issued = Readonly<{ obligation: PlanObligationRef; title: string | null }>;

function issuedList({ decisions, pipeline }: IssuedPlanObligations): readonly Issued[] {
  return [
    ...decisions.map(({ id, title }) => ({ obligation: { kind: "decision", id } as const, title })),
    ...(pipeline === null
      ? []
      : [
          { obligation: { kind: "pipeline-codegen" } as const, title: null },
          ...pipeline.nodes.map((node) => ({ obligation: { kind: "pipeline-node", node } as const, title: null })),
        ]),
  ];
}

/**
 * Every problem of a roster against the plan's issued obligations: each one
 * unanswered or answered twice, in plan order; then each answer the plan did
 * not issue, in roster order; then each node Task that does not wait for the
 * codegen Task. Empty means every obligation is answered exactly once.
 */
export function planObligationProblems(
  issued: IssuedPlanObligations,
  roster: readonly ObligationTaskView[],
): readonly PlanObligationProblem[] {
  const issuedObligations = issuedList(issued);
  const answerers = (obligation: PlanObligationRef): readonly string[] =>
    roster.filter((task) => task.answers.some((ref) => sameObligation(ref, obligation))).map(({ id }) => id);
  const coverage = issuedObligations.flatMap(({ obligation, title }): PlanObligationProblem[] => {
    const taskIds = answerers(obligation);
    if (taskIds.length === 0) return [{ kind: "unanswered", obligation, title }];
    return taskIds.length > 1 ? [{ kind: "answered-twice", obligation, taskIds }] : [];
  });
  const unissued = roster.flatMap((task) => task.answers
    .filter((ref) => !issuedObligations.some(({ obligation }) => sameObligation(obligation, ref)))
    .map((obligation): PlanObligationProblem => ({ kind: "unissued", taskId: task.id, obligation })));
  const codegen = roster.filter((task) => task.answers.some((ref) => ref.kind === "pipeline-codegen"));
  const codegenIds = new Set(codegen.map(({ id }) => id));
  const byId = new Map(roster.map((task) => [task.id, task] as const));
  const ordering = codegen.length !== 1 ? [] : roster.flatMap((task) => task.answers.flatMap((ref): PlanObligationProblem[] =>
    ref.kind === "pipeline-node" && !codegenIds.has(task.id) &&
      !dependsOnAny(task.dependsOn, codegenIds, (id) => byId.get(id)?.dependsOn ?? [])
      ? [{ kind: "node-before-codegen", taskId: task.id, node: ref.node, codegenTaskId: codegen[0].id }]
      : []));
  return Object.freeze([...coverage, ...unissued, ...ordering]);
}

const UNANSWERED_REMEDY: Readonly<Record<PlanObligationRef["kind"], string>> = {
  decision: "add one adr-writer-agent Task (decompose rule 6)",
  "pipeline-codegen": "add the wave-1 codegen Task (decompose rule 8)",
  "pipeline-node": "add the Task that fills its body (decompose rule 8)",
};

/** One problem in the operator's and decompose agent's words, naming the remedy. */
export function renderPlanObligationProblem(problem: PlanObligationProblem): string {
  return match(problem)
    .with({ kind: "unanswered" }, ({ obligation, title }) => {
      const what = obligation.kind === "decision"
        ? `decision ${obligation.id}${title === null ? "" : ` (${JSON.stringify(title)})`} has no ADR Task`
        : `${describePlanObligation(obligation)} has no Task`;
      return `Plan obligation unanswered: ${what}; ${UNANSWERED_REMEDY[obligation.kind]} with plan_obligations [${wireOf(obligation)}]`;
    })
    .with({ kind: "answered-twice" }, ({ obligation, taskIds }) => {
      const subject = obligation.kind === "decision"
        ? `Plan decision ${obligation.id}`
        : `Plan obligation ${describePlanObligation(obligation)}`;
      const remedy = obligation.kind === "decision"
        ? "exactly one adr-writer-agent Task writes its ADR"
        : "exactly one Task answers it";
      return `${subject} is answered by more than one Task (${taskIds.join(", ")}); ${remedy}`;
    })
    .with({ kind: "unissued" }, ({ taskId, obligation }) =>
      match(obligation)
        .with({ kind: "decision" }, ({ id }) =>
          `Task ${taskId} answers decision ${id}, which the plan's ## Architectural Decisions does not declare; remove it, or fix the id`)
        .with({ kind: "pipeline-codegen" }, () =>
          `Task ${taskId} answers the pipeline codegen, but the plan declares no ## Pipeline; remove it`)
        .with({ kind: "pipeline-node" }, ({ node }) =>
          `Task ${taskId} answers pipeline node '${node}', which the plan's ## Pipeline table does not name; remove it, or spell the node as the table does`)
        .exhaustive())
    .with({ kind: "node-before-codegen" }, ({ taskId, node, codegenTaskId }) =>
      `Task ${taskId} fills pipeline node '${node}' but does not depend on the codegen Task ${codegenTaskId}; a node body is ` +
      `written into generated code, so it must depend on ${codegenTaskId}, directly or transitively`)
    .exhaustive();
}
