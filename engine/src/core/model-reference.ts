/**
 * A model by provider and id, and the thinking levels Pi runs one at: the words
 * the routing config and the session's choice of backends are both written in
 * (functional core: no I/O).
 */

/** A parsed reference to a model, as a value object (not a raw string). */
export type ModelRef = Readonly<{ provider: string; model: string }>;

export const modelName = ({ provider, model }: ModelRef): string => `${provider}/${model}`;

/** A model's full name cut at its first slash, since an id may hold more of them; null without a provider or without an id. */
export function cutModelName(name: string): ModelRef | null {
  const slash = name.indexOf("/");
  return slash < 1 || slash === name.length - 1 ? null : Object.freeze({ provider: name.slice(0, slash), model: name.slice(slash + 1) });
}

/** The one model `name` stands for; null when it is no name, or a pattern for several. */
export const exactModelRef = (name: string): ModelRef | null => /[\s*]/u.test(name) ? null : cutModelName(name);

/** The model Pi names by its two parts; null when their full name would be read as another, as with a slash in the provider. */
export function modelRefOf(provider: string, model: string): ModelRef | null {
  const ref = exactModelRef(modelName({ provider, model }));
  return ref?.provider === provider ? ref : null;
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type RoutedPiThinkingLevel = (typeof THINKING_LEVELS)[number];

export const isRoutedPiThinkingLevel = (value: unknown): value is RoutedPiThinkingLevel =>
  (THINKING_LEVELS as readonly unknown[]).includes(value);
