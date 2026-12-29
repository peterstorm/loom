/**
 * The tags no-unread-failure tells a Result by. Every pattern that looks for
 * one is built from this list, so the rule's early exit cannot miss a tag the
 * rest of it knows.
 */

export const RESULT_TAGS = ["ok", "success"] as const;
export type ResultTag = (typeof RESULT_TAGS)[number];

/** The tags as alternatives of a pattern. */
export const ANY_TAG = `(?:${RESULT_TAGS.join("|")})`;

/** A read of a tag as a property, in a pattern. */
export const TAG_READ = `\\.\\s*${ANY_TAG}(?![\\w$])`;

export const isResultTag = (property: string): property is ResultTag => RESULT_TAGS.some((tag) => tag === property);
