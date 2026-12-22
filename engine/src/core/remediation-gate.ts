/**
 * What a remediation owes the Change Gate (ADR-0163): a receipt for exactly
 * the bytes it is about to install, in which every step passed, was not owed,
 * or is excepted by name with a reason.
 *
 * An exception is a DECLARED claim, kept with the registration. It may cover
 * a step that could not decide, and a failed `mutation` or `fix-proof`: an
 * equivalent mutant cannot be killed, and some repairs have no test that fails
 * without them. It never covers a lint, typecheck or test that failed, and one
 * that names a step which passed or was not owed is itself refused.
 *
 * Pure and total.
 */

import { match } from "ts-pattern";
import { z } from "zod/v4";
import { CHANGE_GATE_STEPS, type ChangeGateMode, type ChangeGateStep, type StepRecord, type StepVerdict } from "./change-gate";
import { receiptBaseSchema, receiptDigestSchema, receiptModeSchema, type ReadChangeGateReceipt } from "./change-gate-receipt";
import { failure, success, type DomainResult } from "./orchestration-contract/identity";

const exceptionSchema = z.strictObject({
  step: z.enum(CHANGE_GATE_STEPS),
  reason: z.string().trim().min(1).max(2_000),
}).readonly();
const exceptionsSchema = z.array(exceptionSchema).max(CHANGE_GATE_STEPS.length).readonly()
  .refine((entries) => new Set(entries.map(({ step }) => step)).size === entries.length, "names a step twice");

export type GateException = z.infer<typeof exceptionSchema>;

const evidenceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("unchanged") }).readonly(),
  z.strictObject({
    kind: z.literal("receipt"),
    base: receiptBaseSchema,
    digest: receiptDigestSchema,
    mode: receiptModeSchema,
    startedAt: z.iso.datetime(),
    exceptions: exceptionsSchema,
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
  parseWith(exceptionsSchema, raw, "changeGateExceptions");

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

/** Steps whose failure can be excepted. The others name something wrong in the change. */
const EXCEPTABLE_FAILURE: ReadonlySet<ChangeGateStep> = new Set(["mutation", "fix-proof"]);

/** Why one step stands in the way, or null when it does not. */
function objection({ step, verdict }: StepRecord, excepted: boolean): string | null {
  const needsException = (answer: string): string | null =>
    excepted ? null : `${step} ${answer}. Settle it, or except the step by name in changeGateExceptions with the reason`;
  return match<StepVerdict, string | null>(verdict)
    .with({ kind: "passed" }, { kind: "not-owed" }, ({ kind }) =>
      excepted ? `changeGateExceptions names ${step}, which ${kind === "passed" ? "passed" : "was not owed"}` : null)
    .with({ kind: "undecided" }, ({ reason }) => needsException(`was undecided (${reason})`))
    .with({ kind: "failed" }, ({ findings }) => EXCEPTABLE_FAILURE.has(step)
      ? needsException(`failed (${findings.join("; ")})`)
      : `${step} failed, which no exception covers (${findings.join("; ")})`)
    .exhaustive();
}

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
  const objections = records.flatMap((record) =>
    objection(record, exceptions.some(({ step }) => step === record.step)) ?? []);
  if (objections.length > 0) return failure(`the Change Gate does not allow this remediation: ${objections.join("; ")}`);
  const { base, digest, mode, startedAt } = receipt;
  return success(Object.freeze({ kind: "receipt", base, digest, mode, startedAt, exceptions }));
}
