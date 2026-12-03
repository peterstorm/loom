/**
 * The word tags as guard text (loom#286, ADR-0117): the one test vocabulary
 * every guard suite spells a substitution's output with. Rendered by the codec
 * itself, so a suite reads the code unit the guard reads.
 *
 * Guard text only: a suite hands these to the grammar's own readers (the move
 * resolver, the matching views, the substitution views). A whole decision
 * reads its command line as outside text, where a tag's code unit is U+FFFD
 * (loom#314, ADR-0125), so a decision test spells a real substitution
 * (`$(cat f)`, a quoted `cat` heredoc word) instead.
 *
 * `tests/core/shell-word-parts.test.ts` does NOT use this: it tests the codec,
 * so it keeps an independent oracle of its own.
 */
import { KNOWN_WORD_PART, OPAQUE_PART, renderWordParts } from "../../src/core/shell-word-parts";

/** A substitution's output the guard cannot know. */
export const OPAQUE = renderWordParts([OPAQUE_PART]);

/** A known heredoc word's output: a static operand. */
export const KNOWN = renderWordParts([KNOWN_WORD_PART]);
