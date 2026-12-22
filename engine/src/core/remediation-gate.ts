/**
 * What a remediation owes the Change Gate (ADR-0163): a receipt for exactly
 * the bytes it is about to install, in which every step passed, was not owed,
 * or is excepted by name with a reason.
 *
 * The exceptions (`gate-exception.ts`) are kept with the registration, so one
 * that names a step which passed or was not owed is itself refused.
 *
 * Pure and total.
 */

import { match } from "ts-pattern";
import { z } from "zod/v4";
import type { ChangeGateMode, StepRecord } from "./change-gate";
import { receiptBaseSchema, receiptDigestSchema, receiptModeSchema, type ReadChangeGateReceipt } from "./change-gate-receipt";
import { gateExceptionsSchema, standingOfStep, type GateException } from "./gate-exception";
import { failure, success, type DomainResult } from "./orchestration-contract/identity";

const evidenceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("unchanged") }).readonly(),
  z.strictObject({
    kind: z.literal("receipt"),
    base: receiptBaseSchema,
    digest: receiptDigestSchema,
    mode: receiptModeSchema,
    startedAt: z.iso.datetime(),
    exceptions: gateExceptionsSchema,
  }).readonly(),
]);

/** The gate answer a remediation was registered on. `unchanged`: nothing differed from HEAD, so there was nothing to judge. */
export type RemediationGateEvidence = z.infer<typeof evidenceSchema>;

const parseWith = <T>(schema: z.ZodType<T>, raw: unknown, label: string): DomainResult<T, string> => {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return success(parsed.data);
  const [issue] = parsed.error.issues;
  return failure(`${[label, ...(issue?.path ?? [])].join(".")}: ${issue?.message ?? "malformed"}`);
};

export const parseGateExceptions = (raw: unknown): DomainResult<readonly GateException[], string> =>
  parseWith(gateExceptionsSchema, raw, "changeGateExceptions");

export const parseRemediationGateEvidence = (raw: unknown): DomainResult<RemediationGateEvidence, string> =>
  parseWith(evidenceSchema, raw, "changeGate");

/** Whether `evidence` could register a remediation that repairs a critical: only a run asked for a fix proof can. */
export const answersForRepair = (evidence: RemediationGateEvidence): boolean =>
  evidence.kind === "receipt" && evidence.mode === "fix";

export type RemediationGateQuestion = Readonly<{
  /** What the remediation would install, observed by the engine now: nothing, or bytes with this digest and every receipt kept for it. */
  change: Readonly<{ kind: "unchanged" }> | Readonly<{ kind: "changed"; digest: string; receipts: readonly ReadChangeGateReceipt[] }>;
  /** `fix` when the remediation repairs a critical finding: it then owes a fix proof. */
  mode: ChangeGateMode;
  exceptions: readonly GateException[];
}>;

/** How to get the receipt this remediation owes. */
export const gateCommand = (mode: ChangeGateMode): string =>
  `helper change-check --base HEAD${mode === "fix" ? " --fix" : ""}`;

/** Why one step stands in the way of the remediation, or null when it does not. */
const objection = (record: StepRecord, exceptions: readonly GateException[]): string | null =>
  match(standingOfStep(record, exceptions))
    .returnType<string | null>()
    .with({ kind: "clear" }, { kind: "excepted" }, () => null)
    .with({ kind: "needless" }, ({ answer }) => `changeGateExceptions names ${record.step}, which ${answer}`)
    .with({ kind: "blocked", exceptable: true }, ({ answer }) =>
      `${record.step} ${answer}. Settle it, or except the step by name in changeGateExceptions with the reason`)
    .with({ kind: "blocked", exceptable: false }, ({ answer }) => `${record.step} ${answer}, which no exception covers`)
    .exhaustive();

/** The newest receipt that judged these very bytes, whatever it asked for: an older pass never outvotes a later answer. */
const newestAnswer = (digest: string, receipts: readonly ReadChangeGateReceipt[]): ReadChangeGateReceipt | undefined =>
  receipts
    .filter((receipt) => receipt.digest === digest)
    .toSorted((left, right) => Date.parse(left.startedAt) - Date.parse(right.startedAt))
    .at(-1);

/** With nothing to judge, a repair has no proof to show and an exception names a step nobody ran. */
function judgeUnchanged(mode: ChangeGateMode, exceptions: readonly GateException[]): DomainResult<RemediationGateEvidence, string> {
  if (mode === "fix") {
    return failure("nothing differs from HEAD, so the repair of a critical has no fix proof; start the remediation before committing the repair");
  }
  return exceptions.length === 0
    ? success(Object.freeze({ kind: "unchanged" }))
    : failure(`changeGateExceptions names ${exceptions.map(({ step }) => step).join(", ")}, but nothing differs from HEAD, so no step ran`);
}

/** The evidence to register, or every reason the remediation may not start. */
export function judgeRemediationGate({ change, mode: owed, exceptions }: RemediationGateQuestion): DomainResult<RemediationGateEvidence, string> {
  if (change.kind === "unchanged") return judgeUnchanged(owed, exceptions);
  const receipt = newestAnswer(change.digest, change.receipts);
  const rerun = `run \`${gateCommand(owed)}\`, then start again without editing a file`;
  if (receipt === undefined) return failure(`no Change Gate receipt covers the bytes this remediation would install; ${rerun}`);
  if (owed === "fix" && receipt.mode !== "fix") {
    return failure(`the newest Change Gate receipt for these bytes asked for no fix proof, which the repair of a critical owes; ${rerun}`);
  }
  const records: readonly StepRecord[] = receipt.steps;
  const objections = records.flatMap((record) => objection(record, exceptions) ?? []);
  if (objections.length > 0) return failure(`the Change Gate does not allow this remediation: ${objections.join("; ")}`);
  const { base, digest, mode, startedAt } = receipt;
  return success(Object.freeze({ kind: "receipt", base, digest, mode, startedAt, exceptions }));
}
