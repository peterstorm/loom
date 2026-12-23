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
import { CHANGE_GATE_STEPS, type ChangeGateOutcome, type ChangeGateStep, type ChangeGateSteps, type StepRecord, type StepVerdict } from "./change-gate";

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
  | Readonly<{ kind: "blocked"; verdict: "failed" | "undecided"; answer: string; exceptable: boolean }>;

export function standingOfStep({ step, verdict }: StepRecord, exceptions: readonly GateException[]): StepStanding {
  const exception = exceptions.find((entry) => entry.step === step);
  const settled = (answer: string): StepStanding => exception === undefined ? { kind: "clear" } : { kind: "needless", answer };
  const open = (verdict: "failed" | "undecided", answer: string, exceptable: boolean): StepStanding =>
    exceptable && exception !== undefined ? { kind: "excepted", exception } : { kind: "blocked", verdict, answer, exceptable };
  return match<StepVerdict, StepStanding>(verdict)
    .with({ kind: "passed" }, () => settled("passed"))
    .with({ kind: "not-owed" }, () => settled("was not owed"))
    .with({ kind: "undecided" }, ({ reason }) => open("undecided", `was undecided (${reason})`, true))
    .with({ kind: "failed" }, ({ findings }) => open("failed", `failed (${findings.join("; ")})`, EXCEPTABLE_FAILURE.has(step)))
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

const TRAILER_LINE = new RegExp(`^${EXCEPTION_TRAILER}[ \\t]*:(.*)$`, "i");

/**
 * The lines of a commit message that name the trailer's key where Git reads
 * no trailer, such as above a last paragraph of other text. `trailers` is
 * what Git read, a line each.
 */
export function strayExceptionLines(message: string, trailers: readonly string[]): readonly string[] {
  const valueOf = (line: string): string | null => TRAILER_LINE.exec(line)?.[1]?.trim() ?? null;
  // Git joins a folded trailer into one line, so a line of the message holds only its start.
  const read = trailers.flatMap((line) => valueOf(line) ?? []);
  return message.split("\n").filter((line) => {
    const value = valueOf(line);
    return value !== null && !read.some((whole) => value === "" ? whole === "" : whole.startsWith(value));
  });
}

/** What the change's newest commit says about exceptions. */
export type CommitExceptions =
  /** No commit of the change's own, or one that declares nothing. */
  | Readonly<{ kind: "none" }>
  | (DeclaredExceptions & Readonly<{ kind: "declared"; commit: string }>)
  /** It declares some, and none counts, because the bytes are no longer the ones it spoke for. */
  | Readonly<{ kind: "suspended"; commit: string; reason: string }>
  /** Nobody could tell. No exception counts. */
  | Readonly<{ kind: "unreadable"; reason: string }>;

/** The gate's answer once exceptions are counted, with a line for each that counted, was ignored or was suspended. */
export function answerUnder(steps: ChangeGateSteps, declared: CommitExceptions): Readonly<{ outcome: ChangeGateOutcome; lines: readonly string[] }> {
  const { exceptions, malformed } = declared.kind === "declared" ? declared : { exceptions: [], malformed: [] };
  const records: readonly StepRecord[] = steps;
  const standings = records.map((record) => standingOfStep(record, exceptions));
  const open = standings.flatMap((standing) => standing.kind === "blocked" ? [standing.verdict] : []);
  const notes = match(declared)
    .returnType<readonly string[]>()
    .with({ kind: "none" }, () => [])
    .with({ kind: "declared" }, ({ commit }) => {
      const by = `by commit ${commit.slice(0, 12)}`;
      return [
        ...standings.flatMap((standing) => standing.kind === "excepted" ? [`Excepted ${by}: ${standing.exception.step}: ${standing.exception.reason}`] : []),
        ...malformed.map((value) => `Ignored ${by}, not a trailer "<step>: <reason>" for a step named once: ${value}`),
      ];
    })
    .with({ kind: "suspended" }, ({ commit, reason }) => [`Exceptions of commit ${commit.slice(0, 12)} do not count: ${reason}`])
    .with({ kind: "unreadable" }, ({ reason }) => [`Exceptions could not be read, so none counts: ${reason}`])
    .exhaustive();
  return { outcome: open.includes("failed") ? "failed" : open.length > 0 ? "undecided" : "passed", lines: notes };
}
