/**
 * A contract whose types file holds a lifecycle's states, before and after a
 * Contract Revision that loses data a later transition needs (loom#250,
 * ADR-0222): `BackoffExpired` returns to `Queued`, and `Queued` no longer
 * carries the attempt, so the next failure cannot be counted. The plan's table
 * names the transition; only the table and the types together show the loss.
 */

/** The lifecycle block as a plan writes it, with a fenced chart the parser of the declarations does not see. */
export const DELIVERY_BLOCK = [
  "### LC-1: Delivery lifecycle",
  "",
  "**Machine file:** `src/delivery-machine.ts`",
  "**States:** Queued, Sending, Paused, Abandoned",
  "",
  "```mermaid",
  "stateDiagram-v2",
  "  Paused --> Queued: BackoffExpired",
  "```",
  "",
  "| Event | From | To |",
  "|---|---|---|",
  "| SendStarted | Queued | Sending |",
  "| SendFailed | Sending | Paused, or Abandoned at the last attempt |",
  "| BackoffExpired | Paused | Queued |",
].join("\n");

export const DELIVERY_PLAN = `# Plan\n\n## Lifecycles\n\n${DELIVERY_BLOCK}\n\n## Contracts\n\n### CT-1: Delivery types\n`;

/** The types as they were frozen: every live state counts its attempts. */
export const DELIVERY_TYPES = [
  "export type Delivery =",
  "  | Readonly<{ kind: 'Queued'; attempt: number }>",
  "  | Readonly<{ kind: 'Sending'; attempt: number }>",
  "  | Readonly<{ kind: 'Paused'; attempt: number; until: number }>",
  "  | Readonly<{ kind: 'Abandoned' }>;",
  "",
].join("\n");

/** The types as the revision leaves them: `Queued` lost its attempt. */
export const LOSSY_DELIVERY_TYPES = DELIVERY_TYPES.replace("'Queued'; attempt: number", "'Queued'");
