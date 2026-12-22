/**
 * What a remediation owes the Change Gate (ADR-0163): a receipt for exactly
 * the bytes it is about to install, in which every step passed, was not owed,
 * or is excepted by name with a reason.
 *
 * An exception is a DECLARED claim, kept with the registration. It may cover
 * a step that could not decide, and any answer of `mutation` and `fix-proof`:
 * an equivalent mutant cannot be killed, and some repairs have no test that
 * fails without them. It never covers a lint, typecheck or test that failed.
 *
 * Pure and total.
 */

import { match } from "ts-pattern";
import { z } from "zod/v4";
import type { ChangeGateMode, ChangeGateStep, StepRecord, StepVerdict } from "./change-gate";
import { recordedSteps, type ReadChangeGateReceipt } from "./change-gate-receipt";
import { failure, success, type DomainResult } from "./orchestration-contract/identity";

const exceptionSchema = z.strictObject({
  step: z.enum(["lint", "typecheck", "affected-tests", "mutation", "fix-proof"]),
  reason: z.string().trim().min(1).max(2_000),
}).readonly();
const exceptionsSchema = z.array(exceptionSchema).max(5).readonly()
  .refine((entries) => new Set(entries.map(({ step }) => step)).size === entries.length, "names a step twice");

export type GateException = z.infer<typeof exceptionSchema>;

const evidenceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("unchanged") }).readonly(),
  z.strictObject({
    kind: z.literal("receipt"),
    base: z.string().regex(/^[0-9a-f]{40,64}$/),
    digest: z.string().regex(/^[0-9a-f]{64}$/),
    mode: z.enum(["change", "fix"]),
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

export type RemediationGateQuestion = Readonly<{
  /** The digest of the bytes the remediation would install, computed by the engine now. */
  digest: string;
  /** `fix` when the remediation repairs a critical finding: it then owes a fix proof. */
  mode: ChangeGateMode;
  receipts: readonly ReadChangeGateReceipt[];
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

/** The newest receipt that judged these very bytes and asked for as much as this remediation owes. */
function newestAnswer({ digest, mode, receipts }: RemediationGateQuestion): ReadChangeGateReceipt | undefined {
  return receipts
    .filter((receipt) => receipt.digest === digest && (mode === "change" || receipt.mode === "fix"))
    .toSorted((left, right) => Date.parse(left.startedAt) - Date.parse(right.startedAt))
    .at(-1);
}

/** The evidence to register, or every reason the remediation may not start. */
export function judgeRemediationGate(question: RemediationGateQuestion): DomainResult<RemediationGateEvidence, string> {
  const receipt = newestAnswer(question);
  if (receipt === undefined) {
    return failure(`no Change Gate receipt covers the bytes this remediation would install; run \`${gateCommand(question.mode)}\`, then start again without editing a file`);
  }
  const { exceptions } = question;
  const objections = recordedSteps(receipt).flatMap((record) =>
    objection(record, exceptions.some(({ step }) => step === record.step)) ?? []);
  if (objections.length > 0) return failure(`the Change Gate does not allow this remediation: ${objections.join("; ")}`);
  const { base, digest, mode, startedAt } = receipt;
  return success(Object.freeze({ kind: "receipt", base, digest, mode, startedAt, exceptions }));
}
