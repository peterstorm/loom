/**
 * Loom-owned Pi spawn model-routing policy.
 *
 * Functional core: immutable policy data and total functions over
 * caller-supplied values. This module performs no I/O and reads no
 * environment. The imperative shell — the agent renderer and the spawn
 * gate — loads `model-routing.json`, observes the parent session's model
 * ref and probes the model each `served` target's provider serves (the
 * {@link PiRoutingContext}), then calls {@link resolveAgentLaunchBinding} to
 * obtain the binding a child actually runs on.
 *
 * This is the spawn-boundary override the model-profile core deliberately
 * defers to the launcher: `model-profiles.ts` owns the *declared* (pinned)
 * binding for every agent; this module decides, from an explicit config and
 * the observed parent model, whether a child inherits the parent's model
 * instead. Inheritance is never implicit: an absent config, an absent parent
 * ref, or a parent that classifies as anything other than the rule's class
 * all resolve to the declared binding. A rule that selects a served target
 * whose model the shell could not determine is a typed failure, never a
 * fallback to another binding. Falling back is only ever the operator's written
 * choice: a `firstAvailable` target lists the backends to try, in order, and
 * the first one the shell observed as available is the launch route
 * (ADR-0180).
 */

import {
  lowerModelProfile,
  resolveAgentPolicy,
  resolveModelProfile,
  type AgentPolicy,
  type PiBinding,
  type PolicyError,
} from "./model-profiles";
import { NO_BACKEND_OBSERVATION, type BackendObservation } from "./backend-availability";
import { isCliBackend, issuedCliRefusal } from "./cli-backend";
import { describeServedModelUnknown, type ServedModelUnknownCause } from "./served-model-cause";

/** A parsed `provider/model` reference, as a value object (not a raw string). */
export type ModelRef = Readonly<{ provider: string; model: string }>;

/** An open class label defined by the config (e.g. "local", "cloud"). */
export type ModelClass = string;

/**
 * What a matching routing rule directs the child to use.
 * - `parent`: inherit the parent session's provider/model/thinking.
 * - `declared`: explicitly keep the agent's declared (pinned) binding.
 * - `named`: use one exact target declared in the routing config.
 */
export type RoutingRuleUse =
  | Readonly<{ kind: "parent" }>
  | Readonly<{ kind: "declared" }>
  | Readonly<{ kind: "named"; target: string }>;

export type RoutingRuleSelector = Readonly<{
  parentClass: ModelClass;
  parentModel?: string;
  workload?: string;
  profile?: string;
  agent?: string;
}>;

export type RoutingRule = Readonly<{
  id: string;
  when: RoutingRuleSelector;
  use: RoutingRuleUse;
}>;

/**
 * The child a rule's `workload`, `profile` and `agent` are matched against.
 * Every field is required: a rule scoped by a field the caller left out would
 * silently not match, and Loom would then judge a route the child does not
 * run on.
 */
export type RoutingWorkload = Readonly<{
  workload: string;
  profile: string;
  agent: string;
  /** Why no CLI backend (`core/cli-backend.ts`) can do this work, or null when they can. */
  cliRefusal: string | null;
}>;

export type RoutedPiThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/**
 * A named routing target (`targets` in `model-routing.json`), exactly one of:
 * - `exact` — always this provider/model at this thinking level;
 * - `served` — whatever single model `provider` serves right now, which the
 *   shell probes and hands in as {@link ServedModels}. With no pinned
 *   thinking level (`thinking: null`) the child takes the parent thinking
 *   level its resolver was given: the parent session's live level for an
 *   interactive child ({@link resolveEffectivePiBindingFromParent} with the
 *   session's level), the Agent's declared level for every headless launch
 *   ({@link resolveEffectivePiBinding}, whose ref-only parent has none).
 * - `first-available` — the first of its entries that is available: another
 *   target's name, or {@link PARENT_ENTRY} for the parent session's own model.
 */
export type SingleRoutingTarget =
  | Readonly<{ kind: "exact"; provider: string; model: string; thinking: RoutedPiThinkingLevel }>
  | Readonly<{ kind: "served"; provider: string; thinking: RoutedPiThinkingLevel | null }>;

/** One backend of a `firstAvailable` list: the name the config gives it, and what it stands for. */
export type BackendEntry = Readonly<{ name: string; use: Readonly<{ kind: "parent" }> | SingleRoutingTarget }>;

export type RoutingTarget =
  | SingleRoutingTarget
  | Readonly<{ kind: "first-available"; entries: readonly [BackendEntry, ...BackendEntry[]] }>;

/** The `firstAvailable` entry that means the parent session's own model; no target may take its name. */
export const PARENT_ENTRY = "parent";

export type ModelRoutingConfig = Readonly<{
  schemaVersion: 1;
  defaultClass: ModelClass;
  /** Class → glob patterns over `provider/model`. A ref matching any pattern
   *  takes that class; otherwise it is `defaultClass`. */
  modelClasses: Readonly<Record<ModelClass, readonly string[]>>;
  targets: Readonly<Record<string, RoutingTarget>>;
  /** Evaluated in order; the first rule whose `when` matches decides the use. */
  rules: readonly RoutingRule[];
}>;

/**
 * What one provider serves now: its one model, or the typed cause that is
 * unknown (`core/served-model-cause.ts`). Decided by `core/served-model.ts`.
 */
export type ServedModel =
  | Readonly<{ kind: "served"; ref: ModelRef }>
  | Readonly<{ kind: "unknown"; cause: ServedModelUnknownCause }>;

/** Provider → what it serves now, for the providers {@link providersToObserve} names. */
export type ServedModels = Readonly<Record<string, ServedModel>>;

/**
 * Everything a launch is routed under, as the shell observed it once: the
 * parsed config (null when absent or unusable), the parent session's model
 * ref (null when unknown), and what each provider a reachable served target
 * names is serving. Every reader that resolves a launch — the validator, the
 * render, the route gate, the interactive launcher — resolves it from one of
 * these, so they agree on the model a served target stands for.
 */
export type PiRoutingContext = Readonly<{
  config: ModelRoutingConfig | null;
  parentRef: ModelRef | null;
  served: ServedModels;
  /** What the shell observed about the backends of `firstAvailable` lists. Absent is nothing observed: no login is proven. */
  backends?: BackendObservation;
}>;

/** No routing: every launch is its declared binding. */
export const NO_ROUTING: PiRoutingContext = Object.freeze({ config: null, parentRef: null, served: Object.freeze({}) });

/**
 * The binding a child actually spawns with. Wider than `PiBinding`: when a
 * rule inherits the parent, provider/model/thinking are the active parent's,
 * not one of the pinned Codex bindings. Ref-only legacy callers retain the
 * declared thinking level because they have no parent thinking value.
 */
const isRoutedPiThinkingLevel = (value: unknown): value is RoutedPiThinkingLevel =>
  value === "off" || value === "minimal" || value === "low" || value === "medium" ||
  value === "high" || value === "xhigh" || value === "max";

export type EffectivePiBinding = Readonly<{
  provider: string;
  model: string;
  thinking: RoutedPiThinkingLevel;
}>;

/**
 * Why routing refused. `served-model-unknown` is a rule selecting a served
 * target whose provider's model the shell could not determine: the launch
 * is refused rather than routed anywhere else. It carries the rule, the
 * target, the provider and the typed `cause`; `message` is that cause
 * rendered once (`describeServedModelUnknown`), for the callers that print.
 */
export type RoutingPolicyError =
  | Readonly<{ kind: "invalid-model-ref" | "invalid-routing-config"; message: string }>
  | Readonly<{
      kind: "served-model-unknown";
      ruleId: string;
      target: string;
      provider: string;
      cause: ServedModelUnknownCause;
      message: string;
    }>
  /** The rule names one CLI backend, and that program cannot do this child's work. */
  | Readonly<{ kind: "backend-unfit"; ruleId: string; target: string; provider: string; message: string }>
  /** Every backend of a `firstAvailable` list was skipped; `skipped` says why, in the order tried. */
  | Readonly<{
      kind: "no-backend-available";
      ruleId: string;
      target: string;
      skipped: readonly SkippedBackend[];
      message: string;
    }>;

/** A backend a `firstAvailable` list passed over, and why. */
export type SkippedBackend = Readonly<{ entry: string; reason: string }>;

export type RoutingPolicyResult<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; error: RoutingPolicyError }>;

const ok = <T>(value: T): RoutingPolicyResult<T> => Object.freeze({ ok: true, value });
const err = (error: RoutingPolicyError): RoutingPolicyResult<never> =>
  Object.freeze({ ok: false, error: Object.freeze(error) });

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const hasNoWhitespace = (value: string): boolean => !/\s/.test(value);

const unknownFields = (record: Readonly<Record<string, unknown>>, allowed: readonly string[]): readonly string[] => {
  const known = new Set(allowed);
  return Object.keys(record).filter((key) => !known.has(key));
};

/**
 * Parse an untrusted `provider/model` reference into a value object. Requires
 * exactly one `/`, non-empty parts, and no whitespace. A ref that does not
 * parse is a typed failure, never a raw string leaking downstream.
 */
export function parseModelRef(raw: unknown): RoutingPolicyResult<ModelRef> {
  if (typeof raw !== "string") {
    return err({
      kind: "invalid-model-ref",
      message: `model ref must be a string; received ${JSON.stringify(raw)}`,
    });
  }
  if (!hasNoWhitespace(raw) || raw.includes("*")) {
    return err({ kind: "invalid-model-ref", message: `model ref must be exact and contain no whitespace or wildcard: ${JSON.stringify(raw)}` });
  }
  const parts = raw.split("/");
  if (parts.length !== 2 || parts[0].trim() === "" || parts[1].trim() === "") {
    return err({
      kind: "invalid-model-ref",
      message: `model ref must be exactly 'provider/model' with non-empty parts; received ${JSON.stringify(raw)}`,
    });
  }
  return ok(Object.freeze({ provider: parts[0], model: parts[1] }));
}

/** One glob segment: a lone `*` matches any ref segment; otherwise exact. */
function segmentMatches(patternSegment: string, refSegment: string): boolean {
  return patternSegment === "*" || patternSegment === refSegment;
}

/** A `provider/model` glob matches a ref when both segments match. */
function globMatches(pattern: string, ref: ModelRef): boolean {
  const segments = pattern.split("/");
  if (segments.length !== 2) return false;
  return segmentMatches(segments[0], ref.provider) && segmentMatches(segments[1], ref.model);
}

const modelPatternsOverlap = (left: string, right: string): boolean => {
  const [leftProvider, leftModel] = left.split("/");
  const [rightProvider, rightModel] = right.split("/");
  return (leftProvider === "*" || rightProvider === "*" || leftProvider === rightProvider) &&
    (leftModel === "*" || rightModel === "*" || leftModel === rightModel);
};

/**
 * Why a pattern can NEVER match any model ref, or `null` when it can.
 *
 * A ref is exactly two non-empty, whitespace-free segments (parseModelRef
 * rejects anything else), and a pattern segment is either `*` or an exact
 * match — so a pattern that is not itself exactly two non-empty,
 * whitespace-free segments is dead: it silently classifies every intended
 * ref as `defaultClass`, which for a typo'd local class is exactly the
 * "local children inherit the local parent" policy failing with no error
 * anywhere. Rejecting it at parse time makes the typo loud.
 */
export function unmatchablePatternReason(pattern: string): string | null {
  const segments = pattern.split("/");
  if (segments.length !== 2) {
    return `pattern must be exactly 'provider/model' (two '/'-separated segments); received ${JSON.stringify(pattern)}`;
  }
  for (const segment of segments) {
    if (segment === "") {
      return `pattern must not contain an empty segment: ${JSON.stringify(pattern)}`;
    }
    if (!hasNoWhitespace(segment)) {
      return `pattern segments must not contain whitespace: ${JSON.stringify(pattern)}`;
    }
  }
  return null;
}

/**
 * Classify a model ref under a config: the first class whose patterns match
 * the ref wins; otherwise the config's `defaultClass`. Total — a ref always
 * yields exactly one class.
 */
export function classifyModelRef(ref: ModelRef, config: ModelRoutingConfig): ModelClass {
  for (const [modelClass, patterns] of Object.entries(config.modelClasses)) {
    for (const pattern of patterns) {
      if (globMatches(pattern, ref)) return modelClass;
    }
  }
  return config.defaultClass;
}

const selectorsOverlap = (left: RoutingRuleSelector, right: RoutingRuleSelector): boolean => {
  for (const field of ["parentClass", "workload", "profile", "agent"] as const) {
    if (left[field] !== undefined && right[field] !== undefined && left[field] !== right[field]) return false;
  }
  if (left.parentModel !== undefined && right.parentModel !== undefined &&
      !modelPatternsOverlap(left.parentModel, right.parentModel)) return false;
  return true;
};

const selectorSpecificity = (selector: RoutingRuleSelector): number => Object.keys(selector).length;

const invalidConfig = (message: string): RoutingPolicyResult<never> =>
  err({ kind: "invalid-routing-config", message });

/**
 * Parse an untrusted routing config object. Fail-closed on any malformed
 * field: a config that cannot be parsed is a typed failure, so the shell can
 * choose to fall back to the declared binding (never a silent partial parse).
 */
export function parseModelRoutingConfig(raw: unknown): RoutingPolicyResult<ModelRoutingConfig> {
  if (!isRecord(raw)) {
    return invalidConfig("routing config must be an object");
  }
  const unknownTopLevel = unknownFields(raw, ["schemaVersion", "defaultClass", "modelClasses", "targets", "rules"]);
  if (unknownTopLevel.length > 0) {
    return invalidConfig(`routing config contains unknown field ${unknownTopLevel[0]}`);
  }
  if (raw.schemaVersion !== 1) {
    return invalidConfig(`routing config schemaVersion must be 1; received ${JSON.stringify(raw.schemaVersion)}`);
  }
  if (!isNonEmptyString(raw.defaultClass)) {
    return invalidConfig("routing config defaultClass must be a non-empty string");
  }
  const modelClasses = parseModelClasses(raw.modelClasses);
  if (!modelClasses.ok) return modelClasses;
  const targets = parseTargets(raw.targets);
  if (!targets.ok) return targets;
  if (!Array.isArray(raw.rules)) {
    return invalidConfig("routing config rules must be an array");
  }
  const producibleClasses = new Set<ModelClass>([...Object.keys(modelClasses.value), raw.defaultClass]);
  const rules = parseRules(raw.rules, producibleClasses, targets.value);
  if (!rules.ok) return rules;
  return ok(
    Object.freeze({
      schemaVersion: 1,
      defaultClass: raw.defaultClass,
      modelClasses: Object.freeze(modelClasses.value),
      targets: Object.freeze(targets.value),
      rules: Object.freeze(rules.value),
    }),
  );
}

/** Parse `modelClasses`: every pattern live, and no two classes able to claim one ref. */
function parseModelClasses(raw: unknown): RoutingPolicyResult<Record<ModelClass, string[]>> {
  if (!isRecord(raw)) {
    return invalidConfig("routing config modelClasses must be an object");
  }
  const modelClasses: Record<ModelClass, string[]> = {};
  for (const [modelClass, patterns] of Object.entries(raw)) {
    if (!isNonEmptyString(modelClass)) {
      return invalidConfig("routing config modelClasses keys must be non-empty strings");
    }
    if (!Array.isArray(patterns) || patterns.length === 0) {
      return invalidConfig(`routing config modelClasses['${modelClass}'] must be a non-empty array`);
    }
    const copy: string[] = [];
    for (const pattern of patterns) {
      if (!isNonEmptyString(pattern)) {
        return invalidConfig(`routing config modelClasses['${modelClass}'] patterns must be non-empty strings`);
      }
      const dead = unmatchablePatternReason(pattern);
      if (dead !== null) {
        return invalidConfig(`routing config modelClasses['${modelClass}'] pattern can never match: ${dead}`);
      }
      copy.push(pattern);
    }
    modelClasses[modelClass] = copy;
  }
  const overlap = overlappingClasses(modelClasses);
  return overlap === null
    ? ok(modelClasses)
    : invalidConfig(`routing model classes ${overlap[0]} and ${overlap[1]} overlap`);
}

/** The first pair of classes whose patterns can match the same ref, or null. */
function overlappingClasses(modelClasses: Readonly<Record<ModelClass, readonly string[]>>): readonly [ModelClass, ModelClass] | null {
  const classEntries = Object.entries(modelClasses);
  for (let left = 0; left < classEntries.length; left++) {
    for (let right = left + 1; right < classEntries.length; right++) {
      for (const leftPattern of classEntries[left][1]) {
        for (const rightPattern of classEntries[right][1]) {
          if (modelPatternsOverlap(leftPattern, rightPattern)) return [classEntries[left][0], classEntries[right][0]];
        }
      }
    }
  }
  return null;
}

/** A provider name a served target may name: what a model ref's provider part may be. */
const isProviderName = (value: unknown): value is string =>
  isNonEmptyString(value) && hasNoWhitespace(value) && !value.includes("/") && !value.includes("*");

/**
 * Parse one single target: exactly one of `model` (an exact ref, with an exact
 * `thinkingLevel`) or `served` (a provider name, with an optional
 * `thinkingLevel` — without one, the parent thinking level the resolver is
 * given, see {@link RoutingTarget}).
 */
function parseTarget(name: string, target: Readonly<Record<string, unknown>>): RoutingPolicyResult<SingleRoutingTarget> {
  const label = `routing config target ${JSON.stringify(name)}`;
  const unknownTarget = unknownFields(target, ["model", "served", "thinkingLevel"]);
  if (unknownTarget.length > 0) return invalidConfig(`${label} contains unknown field ${unknownTarget[0]}`);
  if ((target.model === undefined) === (target.served === undefined)) {
    return invalidConfig(`${label} must name exactly one of model (an exact provider/model ref) or served (a provider)`);
  }
  if (target.served !== undefined) {
    if (!isProviderName(target.served)) return invalidConfig(`${label} served must be a provider name`);
    if (target.thinkingLevel !== undefined && !isRoutedPiThinkingLevel(target.thinkingLevel)) {
      return invalidConfig(`${label} thinkingLevel must be an exact thinking level when present`);
    }
    return ok(Object.freeze({ kind: "served", provider: target.served, thinking: target.thinkingLevel ?? null }));
  }
  const model = parseModelRef(target.model);
  if (!model.ok) return invalidConfig(`${label}: ${model.error.message}`);
  if (!isRoutedPiThinkingLevel(target.thinkingLevel)) return invalidConfig(`${label} must have an exact thinkingLevel`);
  return ok(Object.freeze({
    kind: "exact",
    provider: model.value.provider,
    model: model.value.model,
    thinking: target.thinkingLevel,
  }));
}

/** Parse the optional `targets` map of named Pi targets. */
function parseTargets(raw: unknown): RoutingPolicyResult<Record<string, RoutingTarget>> {
  if (raw === undefined) return ok({});
  if (!isRecord(raw)) return invalidConfig("routing config targets must be an object");
  const single: Record<string, SingleRoutingTarget> = {};
  const lists: [name: string, target: Readonly<Record<string, unknown>>][] = [];
  for (const [name, target] of Object.entries(raw)) {
    if (!isNonEmptyString(name) || !isRecord(target)) {
      return invalidConfig(`routing config target ${JSON.stringify(name)} must be an object naming a model or a served provider`);
    }
    if (target.firstAvailable !== undefined) {
      lists.push([name, target]);
      continue;
    }
    const parsed = parseTarget(name, target);
    if (!parsed.ok) return parsed;
    single[name] = parsed.value;
  }
  if (lists.length > 0 && Object.hasOwn(raw, PARENT_ENTRY)) {
    return invalidConfig(`no routing config target may be named ${JSON.stringify(PARENT_ENTRY)}, which a firstAvailable list reads as the parent's model`);
  }
  const targets: Record<string, RoutingTarget> = { ...single };
  for (const [name, target] of lists) {
    const parsed = parseFirstAvailable(name, target, single);
    if (!parsed.ok) return parsed;
    targets[name] = parsed.value;
  }
  return ok(targets);
}

/**
 * Parse one `firstAvailable` target: a non-empty list of distinct entries,
 * each {@link PARENT_ENTRY} or the name of a single target. A list cannot name
 * another list, so the order tried is the order written.
 */
function parseFirstAvailable(
  name: string,
  target: Readonly<Record<string, unknown>>,
  single: Readonly<Record<string, SingleRoutingTarget>>,
): RoutingPolicyResult<RoutingTarget> {
  const label = `routing config target ${JSON.stringify(name)}`;
  const unknownTarget = unknownFields(target, ["firstAvailable"]);
  if (unknownTarget.length > 0) return invalidConfig(`${label} contains unknown field ${unknownTarget[0]} beside firstAvailable`);
  const { firstAvailable } = target;
  if (!Array.isArray(firstAvailable)) return invalidConfig(`${label} firstAvailable must be an array`);
  const names: readonly unknown[] = firstAvailable;
  const entries: BackendEntry[] = [];
  for (const entry of names) {
    if (!isNonEmptyString(entry)) return invalidConfig(`${label} firstAvailable entries must be target names or ${JSON.stringify(PARENT_ENTRY)}`);
    if (entries.some((seen) => seen.name === entry)) return invalidConfig(`${label} firstAvailable names ${JSON.stringify(entry)} twice`);
    if (entry !== PARENT_ENTRY && !Object.hasOwn(single, entry)) {
      return invalidConfig(`${label} firstAvailable names ${JSON.stringify(entry)}, which is not a model or served target`);
    }
    entries.push(Object.freeze({ name: entry, use: entry === PARENT_ENTRY ? Object.freeze({ kind: "parent" as const }) : single[entry] }));
  }
  const [head, ...rest] = entries;
  if (head === undefined) return invalidConfig(`${label} firstAvailable must name at least one backend`);
  return ok(Object.freeze({ kind: "first-available", entries: Object.freeze([head, ...rest] as const) }));
}

/** Parse the ordered rules: unique ids, and no two equal-specificity rules able to match one workload. */
function parseRules(
  raw: readonly unknown[],
  producibleClasses: ReadonlySet<ModelClass>,
  targets: Readonly<Record<string, RoutingTarget>>,
): RoutingPolicyResult<RoutingRule[]> {
  const ruleIds = new Set<string>();
  const rules: RoutingRule[] = [];
  for (let index = 0; index < raw.length; index++) {
    const rule = raw[index];
    if (!isRecord(rule)) {
      return invalidConfig(`routing rule ${index} must be an object`);
    }
    const unknownRule = unknownFields(rule, ["id", "when", "use"]);
    if (unknownRule.length > 0) {
      return invalidConfig(`routing rule ${index} contains unknown field ${unknownRule[0]}`);
    }
    if (!isNonEmptyString(rule.id)) {
      return invalidConfig(`routing rule ${index} id must be a non-empty string`);
    }
    if (ruleIds.has(rule.id)) {
      return invalidConfig(`duplicate routing rule id ${rule.id}`);
    }
    ruleIds.add(rule.id);
    const selector = parseRuleSelector(rule.when, index, producibleClasses);
    if (!selector.ok) return selector;
    const use = parseRuleUse(rule.use, index, targets);
    if (!use.ok) return use;
    rules.push(Object.freeze({ id: rule.id, when: selector.value, use: use.value }));
  }
  for (let left = 0; left < rules.length; left++) {
    for (let right = left + 1; right < rules.length; right++) {
      if (selectorSpecificity(rules[left].when) === selectorSpecificity(rules[right].when) &&
          selectorsOverlap(rules[left].when, rules[right].when)) {
        return invalidConfig(
          `equal-specificity routing rules ${rules[left].id} and ${rules[right].id} can match the same workload`,
        );
      }
    }
  }
  return ok(rules);
}

/** Parse one rule's `when`: a producible parent class plus optional exact narrowing fields. */
function parseRuleSelector(
  when: unknown,
  index: number,
  producibleClasses: ReadonlySet<ModelClass>,
): RoutingPolicyResult<RoutingRuleSelector> {
  if (!isRecord(when) || !isNonEmptyString(when.parentClass)) {
    return invalidConfig(`routing rule ${index} when.parentClass must be a non-empty string`);
  }
  const unknownWhen = unknownFields(when, ["parentClass", "parentModel", "workload", "profile", "agent"]);
  if (unknownWhen.length > 0) {
    return invalidConfig(`routing rule ${index} when contains unknown field ${unknownWhen[0]}`);
  }
  if (!producibleClasses.has(when.parentClass)) {
    return invalidConfig(
      `routing rule ${index} when.parentClass ${JSON.stringify(when.parentClass)} is not produced by modelClasses or defaultClass`,
    );
  }
  const selector: Record<string, string> = { parentClass: when.parentClass };
  for (const field of ["parentModel", "workload", "profile", "agent"] as const) {
    const value = when[field];
    if (value === undefined) continue;
    if (!isNonEmptyString(value)) {
      return invalidConfig(`routing rule ${index} when.${field} must be a non-empty string`);
    }
    if (field === "parentModel") {
      const dead = unmatchablePatternReason(value);
      if (dead !== null) {
        return invalidConfig(`routing rule ${index} when.parentModel can never match: ${dead}`);
      }
    }
    selector[field] = value;
  }
  return ok(Object.freeze(selector) as RoutingRuleSelector);
}

/** Parse one rule's `use`; a `named` use must reference a declared target. */
function parseRuleUse(
  use: unknown,
  index: number,
  targets: Readonly<Record<string, RoutingTarget>>,
): RoutingPolicyResult<RoutingRuleUse> {
  if (!isRecord(use) ||
      (use.kind !== "parent" && use.kind !== "declared" && use.kind !== "named")) {
    return invalidConfig(`routing rule ${index} use.kind must be 'parent', 'declared', or 'named'`);
  }
  const allowedUseFields = use.kind === "named" ? ["kind", "target"] : ["kind"];
  const unknownUse = unknownFields(use, allowedUseFields);
  if (unknownUse.length > 0) {
    return invalidConfig(`routing rule ${index} use contains unknown field ${unknownUse[0]}`);
  }
  if (use.kind !== "named") return ok(Object.freeze({ kind: use.kind }));
  if (!isNonEmptyString(use.target) || !Object.hasOwn(targets, use.target)) {
    return invalidConfig(`routing rule ${index} references an unknown named target`);
  }
  return ok(Object.freeze({ kind: "named", target: use.target }));
}

/** Whether a rule's `when` can match a launch under `parent`, whatever its workload, profile and Agent. */
const ruleCanMatchParent = (rule: RoutingRule, parent: ModelRef, parentClass: ModelClass): boolean =>
  rule.when.parentClass === parentClass &&
  (rule.when.parentModel === undefined || globMatches(rule.when.parentModel, parent));

/**
 * Whether the config reads `provider` through its live listing: some target is
 * served by it. An exact or parent backend on such a provider is available only
 * while the provider serves that very model.
 */
const isServedProvider = (config: ModelRoutingConfig, provider: string): boolean =>
  Object.values(config.targets).some((target) => target.kind === "served" && target.provider === provider);

/** The providers a launch under `parentRef` may need observed, split by how: a live listing, or a saved login. */
export type ProvidersToObserve = Readonly<{ served: readonly string[]; logins: readonly string[] }>;

/**
 * The providers whose state a launch under `parentRef` may need: those of the
 * served targets and of the `firstAvailable` entries named by every rule that
 * can match this parent. The shell observes exactly these, once per routing
 * context, so a config whose targets this parent can never reach costs no
 * probe, and no parent (or no config) needs none.
 */
export function providersToObserve(config: ModelRoutingConfig | null, parentRef: ModelRef | null): ProvidersToObserve {
  const served = new Set<string>();
  const logins = new Set<string>();
  if (config !== null && parentRef !== null) {
    const parentClass = classifyModelRef(parentRef, config);
    for (const rule of config.rules) {
      if (rule.use.kind !== "named" || !ruleCanMatchParent(rule, parentRef, parentClass)) continue;
      const target = config.targets[rule.use.target];
      if (target.kind === "served") served.add(target.provider);
      if (target.kind !== "first-available") continue;
      for (const { use } of target.entries) {
        const provider = use.kind === "parent" ? parentRef.provider : use.provider;
        (isServedProvider(config, provider) ? served : logins).add(provider);
      }
    }
  }
  return Object.freeze({ served: Object.freeze([...served].sort()), logins: Object.freeze([...logins].sort()) });
}

/** The binding a single target stands for under this parent, or why its served model is unknown. */
function singleTargetBinding(
  ruleId: string,
  name: string,
  target: SingleRoutingTarget,
  parent: EffectivePiBinding,
  served: ServedModels,
): RoutingPolicyResult<EffectivePiBinding> {
  if (target.kind === "exact") {
    return ok(Object.freeze({ provider: target.provider, model: target.model, thinking: target.thinking }));
  }
  const refuse = (cause: ServedModelUnknownCause): RoutingPolicyResult<never> => err({
    kind: "served-model-unknown",
    ruleId,
    target: name,
    provider: target.provider,
    cause,
    message: `routing rule ${ruleId} selects target ${JSON.stringify(name)}, served by provider '${target.provider}', ` +
      `whose model is unknown: ${describeServedModelUnknown(target.provider, cause)}`,
  });
  const observed = served[target.provider];
  if (observed === undefined) return refuse({ kind: "not-probed" });
  if (observed.kind === "unknown") return refuse(observed.cause);
  // The snapshot's key and its model must agree; a mis-keyed snapshot is an error, never a route.
  if (observed.ref.provider !== target.provider) {
    return refuse({ kind: "foreign-model", provider: observed.ref.provider, model: observed.ref.model });
  }
  return ok(Object.freeze({
    provider: observed.ref.provider,
    model: observed.ref.model,
    thinking: target.thinking ?? parent.thinking,
  }));
}

/** Why `provider` can never take this child's work, or null when it can: only a CLI backend is limited so. */
const unfitReason = (provider: string, { cliRefusal }: RoutingWorkload): string | null => isCliBackend(provider) ? cliRefusal : null;

/** Why `provider` cannot take a launch of `model` now, or null when it can. */
function unavailableReason(
  { provider, model }: ModelRef,
  config: ModelRoutingConfig,
  served: ServedModels,
  { logins, outages }: BackendObservation,
  workload: RoutingWorkload,
): string | null {
  const unfit = unfitReason(provider, workload);
  if (unfit !== null) return unfit;
  const outage = Object.hasOwn(outages, provider) ? outages[provider] : undefined;
  if (outage !== undefined) return `${outage.reason} (tried again after ${new Date(outage.until).toISOString()})`;
  if (isServedProvider(config, provider)) {
    const observed = Object.hasOwn(served, provider) ? served[provider] : undefined;
    if (observed === undefined) return describeServedModelUnknown(provider, { kind: "not-probed" });
    if (observed.kind === "unknown") return describeServedModelUnknown(provider, observed.cause);
    return observed.ref.model === model ? null : `${provider} serves ${observed.ref.model} now, not ${model}`;
  }
  if (Object.hasOwn(logins, provider) && logins[provider]) return null;
  return isCliBackend(provider) ? `${provider} is not installed or not signed in` : `Pi has no saved login for provider '${provider}'`;
}

/**
 * The first available backend of a list, or every reason there is none. The
 * session's preferred entry is tried first and its switched-off entries never;
 * the rest keep the order the config gives them.
 */
function firstAvailableBinding(
  ruleId: string,
  name: string,
  entries: readonly BackendEntry[],
  parent: EffectivePiBinding,
  config: ModelRoutingConfig,
  served: ServedModels,
  backends: BackendObservation,
  workload: RoutingWorkload,
): RoutingPolicyResult<EffectivePiBinding> {
  const { first, off } = backends.session;
  const ordered = [...entries.filter((entry) => entry.name === first), ...entries.filter((entry) => entry.name !== first)];
  const skipped: SkippedBackend[] = [];
  const skip = (entry: string, reason: string): void => { skipped.push(Object.freeze({ entry, reason })); };
  for (const { name: entry, use } of ordered) {
    if (off.includes(entry)) {
      skip(entry, "switched off for this session");
      continue;
    }
    const bound = use.kind === "parent" ? ok(Object.freeze({ ...parent })) : singleTargetBinding(ruleId, entry, use, parent, served);
    if (!bound.ok) {
      skip(entry, bound.error.kind === "served-model-unknown"
        ? describeServedModelUnknown(bound.error.provider, bound.error.cause)
        : bound.error.message);
      continue;
    }
    const reason = unavailableReason(bound.value, config, served, backends, workload);
    if (reason === null) return bound;
    skip(entry, reason);
  }
  return err({
    kind: "no-backend-available",
    ruleId,
    target: name,
    skipped: Object.freeze(skipped),
    message: `routing rule ${ruleId} selects target ${JSON.stringify(name)}, and none of its backends is available: ` +
      skipped.map(({ entry, reason }) => `${entry}: ${reason}`).join("; "),
  });
}

/**
 * Resolve the binding a child spawns with. Pure, never throws; it fails only
 * when the deciding rule selects a served target whose model is unknown.
 *
 * - No parent ref or no config → the declared binding (inheritance is not
 *   implicit). The parent's thinking level is the declared one: a ref-only
 *   caller has no other.
 * - Otherwise as {@link resolveEffectivePiBindingFromParent}.
 */
export function resolveEffectivePiBinding(
  declared: PiBinding,
  routing: PiRoutingContext,
  workload: RoutingWorkload,
): RoutingPolicyResult<EffectivePiBinding> {
  const { parentRef } = routing;
  return resolveEffectivePiBindingFromParent(
    declared,
    parentRef === null
      ? null
      : Object.freeze({ provider: parentRef.provider, model: parentRef.model, thinking: declared.thinking }),
    routing,
    workload,
  );
}

/**
 * Resolve the exact launch binding, including the active parent's thinking level.
 *
 * - No parent or no config → the declared binding.
 * - Otherwise classify the parent and choose the uniquely most-specific
 *   matching selector across parent model, workload, profile, and Agent.
 * - `parent` inherits the complete active binding, `declared` keeps the
 *   pinned binding, and `named` selects a configured target: an exact one as
 *   written, a served one as the model `routing.served` says its provider
 *   serves (refused when that is unknown), at its pinned thinking level or
 *   the parent's, and a `firstAvailable` one as its first backend that
 *   `routing.backends` and `routing.served` show available (refused when none is).
 * - No matching rule → the declared binding.
 */
export function resolveEffectivePiBindingFromParent(
  declared: PiBinding,
  parent: EffectivePiBinding | null,
  routing: Pick<PiRoutingContext, "config" | "served" | "backends">,
  workload: RoutingWorkload,
): RoutingPolicyResult<EffectivePiBinding> {
  const declaredEffective: EffectivePiBinding = Object.freeze({
    provider: declared.provider,
    model: declared.model,
    thinking: declared.thinking,
  });
  const { config } = routing;
  if (parent === null || config === null) return ok(declaredEffective);

  const parentClass = classifyModelRef(parent, config);
  const matching = config.rules.filter((rule) => {
    const selector = rule.when;
    if (!ruleCanMatchParent(rule, parent, parentClass)) return false;
    if (selector.workload !== undefined && selector.workload !== workload.workload) return false;
    if (selector.profile !== undefined && selector.profile !== workload.profile) return false;
    return selector.agent === undefined || selector.agent === workload.agent;
  });
  const maxSpecificity = matching.reduce(
    (maximum, rule) => Math.max(maximum, selectorSpecificity(rule.when)),
    -1,
  );
  const rule = matching.find((candidate) => selectorSpecificity(candidate.when) === maxSpecificity);
  if (rule === undefined) return ok(declaredEffective);
  if (rule.use.kind === "parent") return ok(Object.freeze({ ...parent }));
  if (rule.use.kind === "declared") return ok(declaredEffective);
  const target = config.targets[rule.use.target];
  if (target.kind === "first-available") {
    return firstAvailableBinding(rule.id, rule.use.target, target.entries, parent, config, routing.served, routing.backends ?? NO_BACKEND_OBSERVATION, workload);
  }
  const unfit = unfitReason(target.provider, workload);
  if (unfit === null) return singleTargetBinding(rule.id, rule.use.target, target, parent, routing.served);
  return err({
    kind: "backend-unfit",
    ruleId: rule.id,
    target: rule.use.target,
    provider: target.provider,
    message: `routing rule ${rule.id} sends agent ${workload.agent} to ${target.provider}, which cannot do its work: ${unfit}`,
  });
}

/** The workload Pi's `subagent` launcher routes every spawned child under. */
const SUBAGENT_WORKLOAD = "subagent";

/**
 * The workload the launcher matches rules against for a Loom Agent: its bare
 * catalog name and its profile. Loom routes a launch only for work it issues, so
 * `cliRefusal` is the answer for an issued request.
 */
export const agentRoutingWorkload = ({ agent, profile }: AgentPolicy): RoutingWorkload =>
  Object.freeze({ workload: SUBAGENT_WORKLOAD, profile, agent, cliRefusal: issuedCliRefusal(agent) });

/** One Agent's launch under a routing context: its catalog binding and the binding Pi actually launches. */
export type AgentLaunchBinding = Readonly<{ declared: PiBinding; effective: EffectivePiBinding }>;

/** Why an Agent's launch binding cannot be resolved: its profile, or its routing. */
export type LaunchBindingResult =
  | Readonly<{ ok: true; value: AgentLaunchBinding }>
  | Readonly<{ ok: false; error: PolicyError | RoutingPolicyError }>;

/**
 * The binding Pi launches `agent` with: the Agent's catalog profile lowered
 * for Pi, then routed exactly as {@link resolveEffectivePiBinding} under the
 * Agent's own {@link agentRoutingWorkload}, so a rule scoped to an Agent, a
 * profile or the subagent workload applies here as it does in the launcher.
 * The Pi spawn route gate and spawn admission share it, so the route the gate
 * probes is the route the child runs on.
 */
export function resolveAgentLaunchBinding(agent: unknown, routing: PiRoutingContext): LaunchBindingResult {
  const policy = resolveAgentPolicy(agent);
  if (!policy.ok) return policy;
  const profile = resolveModelProfile(policy.value.profile);
  if (!profile.ok) return profile;
  const declared = lowerModelProfile(profile.value, "pi");
  const effective = resolveEffectivePiBinding(declared, routing, agentRoutingWorkload(policy.value));
  if (!effective.ok) return effective;
  return Object.freeze({ ok: true, value: Object.freeze({ declared, effective: effective.value }) });
}

/**
 * The binding `agent`'s generated Pi definition holds, which `render-pi` and
 * the generated-agent validator share: its launch binding, except where only the
 * launch can tell. A `firstAvailable` list's route changes whenever a backend goes
 * down or comes back, so a definition that held it would soon be refused as stale.
 * A CLI backend is no model of Pi's, and whether it fits depends on the task. Both
 * keep the declared binding, and the launcher passes the route itself.
 */
export function resolveAgentDefinitionBinding(agent: unknown, routing: PiRoutingContext): LaunchBindingResult {
  const { config } = routing;
  if (config === null) return resolveAgentLaunchBinding(agent, routing);
  const settledAtLaunch = (target: RoutingTarget): boolean => target.kind === "first-available" || isCliBackend(target.provider);
  const rules = config.rules.map((rule): RoutingRule =>
    rule.use.kind === "named" && settledAtLaunch(config.targets[rule.use.target])
      ? Object.freeze({ ...rule, use: Object.freeze({ kind: "declared" as const }) })
      : rule);
  return resolveAgentLaunchBinding(agent, { ...routing, config: { ...config, rules } });
}
