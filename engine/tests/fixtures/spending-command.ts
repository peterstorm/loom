/**
 * A command of about two kilobytes that spends a whole reading budget (ADR-0199). It moves into a directory whose one word
 * has 256 spellings, each read on through a few hundred groups of one. It writes nothing and names nothing guarded, so
 * only the budget can refuse it, and every reader of a line places its moves, so every one of them spends. The word is
 * quoted: matching reads its groups all the same, and bash makes one word of it, so no word of the line is left out.
 */
export const SPENDING_COMMAND = `cd "${"{1..16}".repeat(2)}${"{1..1}".repeat(400)}"`;

/** A command of the same shape that is read to its end: one word of two spellings. */
export const READABLE_COMMAND = `cd {1..2}${"{1..1}".repeat(4)}`;
