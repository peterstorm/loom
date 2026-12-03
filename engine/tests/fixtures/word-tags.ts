/**
 * The word tags as guard text (loom#286, ADR-0117): the one test vocabulary
 * every guard suite spells a substitution's output with. Rendered by the codec
 * itself, so a suite reads the character the guard reads.
 *
 * `tests/core/shell-word-parts.test.ts` does NOT use this: it tests the codec,
 * so it keeps an independent oracle of its own.
 */
import { KNOWN_WORD_PART, OPAQUE_PART, renderWordParts } from "../../src/core/shell-word-parts";

/** A substitution's output the guard cannot know. */
export const OPAQUE = renderWordParts([OPAQUE_PART]);

/** A known heredoc word's output: a static operand. */
export const KNOWN = renderWordParts([KNOWN_WORD_PART]);
