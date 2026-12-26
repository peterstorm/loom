/**
 * A model by provider and id, and the thinking levels Pi runs one at: the words
 * the routing config and the session's choice of backends are both written in
 * (functional core: no I/O).
 */

/** A parsed reference to a model, as a value object (not a raw string). */
export type ModelRef = Readonly<{ provider: string; model: string }>;

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type RoutedPiThinkingLevel = (typeof THINKING_LEVELS)[number];

export const isRoutedPiThinkingLevel = (value: unknown): value is RoutedPiThinkingLevel =>
  (THINKING_LEVELS as readonly unknown[]).includes(value);
