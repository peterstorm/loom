/**
 * The transition one implementation settlement receipt records: the single
 * declaration of the set, in a leaf module so that the receipt types
 * (`implementation-completion.ts`), the Attempt Fault projection
 * (`attempt-fault.ts`), the Environment Block Cap and Distill snapshot
 * retention all read one union without an import cycle.
 *
 * Pure.
 */
export type ImplementationSettlementKind =
  | "implemented"
  | "retry-required"
  | "escalation-required"
  | "infrastructure-blocked"
  | "escalation-remediated";
