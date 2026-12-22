/**
 * An exception to a Change Gate step (ADR-0163, ADR-0165): a DECLARED reason
 * why the change stands although the step gave no pass.
 *
 * It may cover a step that could not decide, and a failed `mutation` or
 * `fix-proof`: an equivalent mutant cannot be killed, and some repairs have no
 * test that fails without them. It never covers a lint, typecheck or test that
 * failed. A remediation declares its exceptions in the start input, a pull
 * request in a trailer of its newest commit.
 *
 * Pure and total.
 */

import { match } from "ts-pattern";
import { z } from "zod/v4";
import { CHANGE_GATE_STEPS, type ChangeGateStep, type StepRecord, type StepVerdict } from "./change-gate";

const exceptionSchema = z.strictObject({
  step: z.enum(CHANGE_GATE_STEPS),
  reason: z.string().trim().min(1).max(2_000),
}).readonly();

export type GateException = z.infer<typeof exceptionSchema>;

/** At most one exception per step. */
export const gateExceptionsSchema = z.array(exceptionSchema).max(CHANGE_GATE_STEPS.length).readonly()
  .refine((entries) => new Set(entries.map(({ step }) => step)).size === entries.length, "names a step twice");

/** Steps whose failure can be excepted. The others name something wrong in the change. */
const EXCEPTABLE_FAILURE: ReadonlySet<ChangeGateStep> = new Set(["mutation", "fix-proof"]);

/** How one step stands once its exception, if any, is counted. */
export type StepStanding =
  | Readonly<{ kind: "clear" }>
  | Readonly<{ kind: "excepted"; exception: GateException }>
  /** The exception names a step that passed or was not owed. */
  | Readonly<{ kind: "needless"; answer: string }>
  | Readonly<{ kind: "blocked"; answer: string; exceptable: boolean }>;

export function standingOfStep({ step, verdict }: StepRecord, exceptions: readonly GateException[]): StepStanding {
  const exception = exceptions.find((entry) => entry.step === step);
  const settled = (answer: string): StepStanding => exception === undefined ? { kind: "clear" } : { kind: "needless", answer };
  const open = (answer: string, exceptable: boolean): StepStanding =>
    exceptable && exception !== undefined ? { kind: "excepted", exception } : { kind: "blocked", answer, exceptable };
  return match<StepVerdict, StepStanding>(verdict)
    .with({ kind: "passed" }, () => settled("passed"))
    .with({ kind: "not-owed" }, () => settled("was not owed"))
    .with({ kind: "undecided" }, ({ reason }) => open(`was undecided (${reason})`, true))
    .with({ kind: "failed" }, ({ findings }) => open(`failed (${findings.join("; ")})`, EXCEPTABLE_FAILURE.has(step)))
    .exhaustive();
}

/** The commit trailer that declares an exception: `Change-Gate-Exception: <step>: <reason>`. */
export const EXCEPTION_TRAILER = "Change-Gate-Exception";

export type DeclaredExceptions = Readonly<{ exceptions: readonly GateException[]; malformed: readonly string[] }>;

/** The exceptions a commit's trailer values declare. One that cannot be read covers nothing and is named. */
export function parseExceptionTrailers(values: readonly string[]): DeclaredExceptions {
  return values.reduce<DeclaredExceptions>(({ exceptions, malformed }, value) => {
    const colon = value.indexOf(":");
    const parsed = exceptionSchema.safeParse({ step: value.slice(0, Math.max(colon, 0)).trim(), reason: value.slice(colon + 1) });
    return parsed.success && !exceptions.some(({ step }) => step === parsed.data.step)
      ? { exceptions: [...exceptions, parsed.data], malformed }
      : { exceptions, malformed: [...malformed, value] };
  }, { exceptions: [], malformed: [] });
}
