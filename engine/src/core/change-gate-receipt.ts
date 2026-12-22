/**
 * Reading a Change Gate receipt back (ADR-0163). A receipt is a file a run
 * left, so it is wire data: this parser is the only way it becomes a value
 * another program may rely on. The outcome is derived again from the steps,
 * and a receipt whose stored outcome disagrees with them is refused.
 *
 * Pure and total.
 */

import { z } from "zod/v4";
import { changeGateOutcome, type ChangeGateReceipt, type ChangeGateStep } from "./change-gate";
import { failure, success, type DomainResult } from "./orchestration-contract/identity";

const text = z.string();
const verdict = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("passed"), detail: text }),
  z.strictObject({ kind: z.literal("failed"), findings: z.tuple([text], text).readonly() }),
  z.strictObject({ kind: z.literal("not-owed"), reason: text }),
  z.strictObject({ kind: z.literal("undecided"), reason: text }),
]);

const record = <Step extends ChangeGateStep>(step: Step) =>
  z.strictObject({ step: z.literal(step), verdict, durationMs: z.number().nonnegative() });

/** The fields a registered remediation copies from a receipt. */
export const receiptModeSchema = z.enum(["change", "fix"]);
export const receiptBaseSchema = z.string().regex(/^[0-9a-f]{40,64}$/);
export const receiptDigestSchema = z.string().regex(/^[0-9a-f]{64}$/);

const receiptSchema = z.strictObject({
  kind: z.literal("loom-change-gate-receipt"),
  schemaVersion: z.literal(1),
  mode: receiptModeSchema,
  base: receiptBaseSchema,
  digest: receiptDigestSchema,
  startedAt: z.iso.datetime(),
  outcome: z.enum(["passed", "failed", "undecided"]),
  steps: z.tuple([record("lint"), record("typecheck"), record("affected-tests"), record("mutation"), record("fix-proof")]).readonly(),
});

/** Compiles only while the schema reads everything the gate writes: a variant added to the core and not here is a type error. */
type ReadBack<Written extends z.infer<typeof receiptSchema>> = Written;

/** A receipt as read from disk. Its digest is a claim until it equals one the engine computed from the bytes. */
export type ReadChangeGateReceipt = ReadBack<Readonly<Omit<ChangeGateReceipt, "digest"> & { digest: string }>>;

export function parseChangeGateReceipt(raw: unknown): DomainResult<ReadChangeGateReceipt, string> {
  const parsed = receiptSchema.safeParse(raw);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    return failure(`the receipt is malformed at ${issue?.path.join(".") || "its root"}: ${issue?.message ?? "unknown issue"}`);
  }
  const { outcome, steps } = parsed.data;
  const derived = changeGateOutcome(steps);
  return derived === outcome
    ? success(Object.freeze(parsed.data))
    : failure(`the receipt says ${outcome}, but its steps say ${derived}`);
}
