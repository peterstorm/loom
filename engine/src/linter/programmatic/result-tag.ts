/**
 * The tags no-unread-failure tells a Result by, and the names of its payload.
 * Every pattern that looks for a tag is built from the one list, so the rule's
 * early exit cannot miss a tag the rest of it knows.
 */

export const RESULT_TAGS = ["ok", "success"] as const;
export type ResultTag = (typeof RESULT_TAGS)[number];

/** What a success carries under these names, no failure does. */
const PAYLOADS: ReadonlySet<string> = new Set(["value", "data"]);

/** Does reading this property say nothing of why it failed? */
export const isPayload = (property: string): boolean => PAYLOADS.has(property) || isResultTag(property);

/** The tags as alternatives of a pattern. */
export const ANY_TAG = `(?:${RESULT_TAGS.join("|")})`;

/** A read of a tag as a property, in a pattern. */
export const TAG_READ = `\\.\\s*${ANY_TAG}(?![\\w$])`;

export const isResultTag = (property: string): property is ResultTag => RESULT_TAGS.some((tag) => tag === property);
