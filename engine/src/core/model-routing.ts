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
 * instead. Inheritance is never implicit: a config without rules, or none that
 * can be used, an absent parent ref, or a parent that classifies as anything
 * other than the rule's class all resolve to the declared binding. A rule that
 * selects a served target whose model the shell could not determine is a typed
 * failure, never a fallback to another binding. Falling back is only ever the
 * operator's written choice: a `firstAvailable` target lists the backends to try, in order, and
 * the first one the shell observed as available is the launch route
 * (ADR-0180), and what they choose for a session with `/backends` layers on
 * that list (ADR-0191).
 */

import {
  lowerModelProfile,
  resolveAgentPolicy,
  resolveModelProfile,
  workKindOf,
  type AgentPolicy,
  type PiBinding,
  type PolicyError,
  type WorkKind,
} from "./model-profiles";
import { cutModelName, exactModelRef, isRoutedPiThinkingLevel, modelName, type ModelRef, type RoutedPiThinkingLevel } from "./model-reference";
import { NO_BACKEND_OBSERVATION, outageOf, type BackendObservation } from "./backend-availability";
import { byCliBackend, isCliBackend, type ByCliBackend } from "./cli-backend";
import { issuedCliObstacle } from "./cli-machine";
import { describeServedModelUnknown, type ServedModelUnknownCause } from "./served-model-cause";
import {
  chosenBackends,
  chosenName,
  layeredEntries,
  NO_SESSION_BACKENDS,
  picksFor,
  type ChosenBackend,
  type SessionBackends,
} from "./session-backends";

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
  /** The kind of work the child does, which a row of the session's choice may name. */
  work: WorkKind;
  /** Why each CLI backend (`core/cli-backend.ts`) cannot do this work, or null when it can. */
  cliRefusals: ByCliBackend<string | null>;
}>;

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

/** What holds where nobody wrote a config: no rule sends a child anywhere, and what the operator chooses with `/backends` still does. */
export const NO_RULES: ModelRoutingConfig = Object.freeze({
  schemaVersion: 1, defaultClass: "any", modelClasses: Object.freeze({}), targets: Object.freeze({}), rules: Object.freeze([]),
});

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
 * parsed config (null when unusable), the parent session's model ref (null
 * when unknown), and what each provider a reachable served target names is
 * serving. Every reader that resolves a launch — the validator, the
 * render, the route gate, the interactive launcher — resolves it from one of
 * these, so they agree on the model a served target stands for.
 */
export type PiRoutingContext = Readonly<{
  config: ModelRoutingConfig | null;
  parentRef: ModelRef | null;
  served: ServedModels;
  /** What the shell observed about the backends of `firstAvailable` lists. Absent is nothing observed: no login is proven, and no `node` or `bun` found. */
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
 * Parse an untrusted `provider/model` reference into a value object: a
 * provider, a first `/` and an id, which may hold more of them, with no
 * whitespace and no wildcard. A ref that does not parse is a typed failure,
 * never a raw string leaking downstream.
 */
export function parseModelRef(raw: unknown): RoutingPolicyResult<ModelRef> {
  const ref = typeof raw === "string" ? exactModelRef(raw) : null;
  return ref === null
    ? err({ kind: "invalid-model-ref", message: `model ref must be an exact 'provider/model' without whitespace or wildcard; received ${JSON.stringify(raw)}` })
    : ok(ref);
}

/** One side of a pattern: a lone `*` matches any; otherwise exact. */
const partMatches = (pattern: string, part: string): boolean => pattern === "*" || pattern === part;

/** A `provider/model` pattern matches a ref when both its sides match. */
function globMatches(pattern: string, ref: ModelRef): boolean {
  const sides = cutModelName(pattern);
  return sides !== null && partMatches(sides.provider, ref.provider) && partMatches(sides.model, ref.model);
}

/** Whether one ref can match both; each side of a pattern is a `*` or exact, so it is enough that one matches the other's. */
function modelPatternsOverlap(left: string, right: string): boolean {
  const [one, other] = [cutModelName(left), cutModelName(right)];
  const meet = (a: string, b: string): boolean => partMatches(a, b) || partMatches(b, a);
  return one !== null && other !== null && meet(one.provider, other.provider) && meet(one.model, other.model);
}

/**
 * Why a pattern can NEVER match any model ref, or `null` when it can.
 *
 * A ref is a provider and an id without whitespace or `*` (parseModelRef
 * rejects anything else), and each side of a pattern is either `*` or an exact
 * match, so any other pattern is dead: it silently classifies every intended
 * ref as `defaultClass`, which for a typo'd local class is exactly the
 * "local children inherit the local parent" policy failing with no error
 * anywhere. Rejecting it at parse time makes the typo loud.
 */
export function unmatchablePatternReason(pattern: string): string | null {
  const sides = cutModelName(pattern);
  if (sides === null) return `pattern must be 'provider/model', with neither empty; received ${JSON.stringify(pattern)}`;
  if (!hasNoWhitespace(pattern)) return `pattern must not contain whitespace: ${JSON.stringify(pattern)}`;
  return [sides.provider, sides.model].some((side) => side !== "*" && side.includes("*"))
    ? `a '*' stands for a whole provider or a whole model: ${JSON.stringify(pattern)}`
    : null;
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

/**
 * An entry of the list a launch tries: one the config writes, or one the
 * operator chose for this session. `unlisted` is a chosen name the config gives
 * no backend; it is kept to be refused by name, not dropped.
 */
type TriedEntry = BackendEntry | Readonly<{ name: string; use: Readonly<{ kind: "unlisted" }> }>;

const PARENT: BackendEntry = Object.freeze({ name: PARENT_ENTRY, use: Object.freeze({ kind: "parent" }) });

/** What a chosen backend stands for under this config. */
function chosenEntry(config: ModelRoutingConfig, backend: ChosenBackend): TriedEntry {
  const name = chosenName(backend);
  if (backend.kind === "model") return Object.freeze({ name, use: Object.freeze({ kind: "exact", ...backend.ref, thinking: backend.thinking }) });
  if (name === PARENT_ENTRY) return PARENT;
  const target = Object.hasOwn(config.targets, name) ? config.targets[name] : undefined;
  return target === undefined || target.kind === "first-available"
    ? Object.freeze({ name, use: Object.freeze({ kind: "unlisted" }) })
    : Object.freeze({ name, use: target });
}

/** The entries of the list a rule names, or none when it names no list. */
function listOf({ use }: RoutingRule, config: ModelRoutingConfig): readonly BackendEntry[] {
  const target = use.kind === "named" ? config.targets[use.target] : undefined;
  return target?.kind === "first-available" ? target.entries : [];
}

/** One route and below it what this parent's lists hold, so that a choice always has something below it. */
function aboveLists(own: BackendEntry, config: ModelRoutingConfig, parent: ModelRef): readonly BackendEntry[] {
  const parentClass = classifyModelRef(parent, config);
  const others = config.rules.filter((other) => ruleCanMatchParent(other, parent, parentClass)).flatMap((other) => listOf(other, config));
  return [own, ...others].filter(({ name }, index, all) => all.findIndex((entry) => entry.name === name) === index);
}

/** The entries a rule gives a child once the operator has chosen something for it. A list is as written. */
function ruledEntries({ use }: RoutingRule, config: ModelRoutingConfig, parent: ModelRef): readonly BackendEntry[] {
  if (use.kind === "declared") return [];
  if (use.kind === "parent") return aboveLists(PARENT, config, parent);
  const target = config.targets[use.target];
  return target.kind === "first-available" ? target.entries : aboveLists(Object.freeze({ name: use.target, use: target }), config, parent);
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
 * can match this parent, and, once the operator has chosen anything, those of
 * every chosen backend and of the rules' single routes. The shell observes
 * exactly these, once per routing context, so a config whose targets this
 * parent can never reach costs no probe, and no parent (or no usable config) needs none.
 */
export function providersToObserve(
  config: ModelRoutingConfig | null,
  parentRef: ModelRef | null,
  session: SessionBackends = NO_SESSION_BACKENDS,
): ProvidersToObserve {
  if (config === null || parentRef === null) return Object.freeze({ served: Object.freeze([]), logins: Object.freeze([]) });
  const parentClass = classifyModelRef(parentRef, config);
  const rules = config.rules.filter((rule) => ruleCanMatchParent(rule, parentRef, parentClass));
  const chosen = chosenBackends(session).map((backend) => chosenEntry(config, backend));
  const hasChoice = chosen.length > 0 || session.off.length > 0;
  const entries: readonly TriedEntry[] = [...chosen, ...rules.flatMap((rule) => hasChoice ? ruledEntries(rule, config, parentRef) : listOf(rule, config))];
  const providers = entries.flatMap(({ use }) => {
    if (use.kind === "unlisted") return [];
    return [use.kind === "parent" ? parentRef.provider : use.provider];
  });
  const servedAlone = rules.flatMap(({ use }) => {
    const target = use.kind === "named" ? config.targets[use.target] : undefined;
    return target?.kind === "served" ? [target.provider] : [];
  });
  const isServed = (provider: string): boolean => isServedProvider(config, provider);
  const sorted = (names: readonly string[]): readonly string[] => Object.freeze([...new Set(names)].sort());
  return Object.freeze({
    served: sorted([...servedAlone, ...providers.filter(isServed)]),
    logins: sorted(providers.filter((provider) => !isServed(provider))),
  });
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
const unfitReason = (provider: string, { cliRefusals }: RoutingWorkload): string | null => isCliBackend(provider) ? cliRefusals[provider] : null;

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
  const outage = outageOf(outages, { provider, model });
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

/** Who named the list a launch tries: a rule's target, or the operator's choice for this session. */
type ListOrigin = Readonly<{ ruleId: string; target: string; list: string }>;

/** What an entry launches under this parent, or why its served model is unknown. */
const entryBinding = (
  ruleId: string,
  { name, use }: BackendEntry,
  parent: EffectivePiBinding,
  served: ServedModels,
): RoutingPolicyResult<EffectivePiBinding> =>
  use.kind === "parent" ? ok(Object.freeze({ ...parent })) : singleTargetBinding(ruleId, name, use, parent, served);

/** Whether switching off the backend `off` leaves no way to `model` by naming it: it is that backend's own. */
function coversModel({ use }: TriedEntry, model: ModelRef, parent: ModelRef): boolean {
  switch (use.kind) {
    case "unlisted":
      return false;
    case "parent":
      return modelName(parent) === modelName(model);
    case "served":
      return use.provider === model.provider;
    case "exact":
      return use.provider === model.provider && (use.model === model.model || isCliBackend(use.provider));
    default: {
      const unknownUse: never = use;
      return unknownUse;
    }
  }
}

/**
 * Why the session's switched-off names take an entry that launches `model`, or
 * null when none does: the entry's own name, the exact model it launches, or,
 * for a model the operator named, the backend that model belongs to.
 */
function switchedOffReason(entry: TriedEntry, model: ModelRef, off: readonly string[], config: ModelRoutingConfig, parent: ModelRef): string | null {
  const launched = modelName(model);
  const by = off.find((name) => name === entry.name || name === launched ||
    (entry.name === launched && coversModel(chosenEntry(config, { kind: "named", name }), model, parent)));
  if (by === undefined) return null;
  return by === entry.name ? SWITCHED_OFF : `${SWITCHED_OFF}, as ${by}`;
}

const SWITCHED_OFF = "switched off for this session";

/**
 * The first available backend of a list, or every reason there is none. An
 * entry the session has switched off is never used.
 */
function firstAvailableBinding(
  { ruleId, target, list }: ListOrigin,
  entries: readonly TriedEntry[],
  parent: EffectivePiBinding,
  config: ModelRoutingConfig,
  served: ServedModels,
  backends: BackendObservation,
  workload: RoutingWorkload,
): RoutingPolicyResult<EffectivePiBinding> {
  const skipped: SkippedBackend[] = [];
  const skip = (entry: string, reason: string): void => { skipped.push(Object.freeze({ entry, reason })); };
  const { off } = backends.session;
  for (const { name: entry, use } of entries) {
    if (off.includes(entry)) {
      skip(entry, SWITCHED_OFF);
      continue;
    }
    if (use.kind === "unlisted") {
      skip(entry, "the routing config names no such backend");
      continue;
    }
    const bound = entryBinding(ruleId, { name: entry, use }, parent, served);
    if (!bound.ok) {
      skip(entry, bound.error.kind === "served-model-unknown"
        ? describeServedModelUnknown(bound.error.provider, bound.error.cause)
        : bound.error.message);
      continue;
    }
    const reason = switchedOffReason({ name: entry, use }, bound.value, off, config, parent) ??
      unavailableReason(bound.value, config, served, backends, workload);
    if (reason === null) return bound;
    skip(entry, reason);
  }
  return err({
    kind: "no-backend-available",
    ruleId,
    target,
    skipped: Object.freeze(skipped),
    message: `${list}, and none of its backends is available: ` +
      skipped.map(({ entry, reason }) => `${entry}: ${reason}`).join("; "),
  });
}

/**
 * Resolve the binding a child spawns with. Pure, never throws; it fails only
 * when the deciding rule selects a served target whose model is unknown.
 *
 * - No parent ref or no usable config → the declared binding (inheritance is not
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
 * - No parent or no usable config → the declared binding.
 * - Otherwise classify the parent and choose the uniquely most-specific
 *   matching selector across parent model, workload, profile, and Agent.
 * - `parent` inherits the complete active binding, `declared` keeps the
 *   pinned binding, and `named` selects a configured target: an exact one as
 *   written, a served one as the model `routing.served` says its provider
 *   serves (refused when that is unknown), at its pinned thinking level or
 *   the parent's, and a `firstAvailable` one as its first backend that
 *   `routing.backends` and `routing.served` show available (refused when none is).
 * - No matching rule → the declared binding.
 * - A choice the operator made with `/backends` for this child comes before all
 *   of that: its list is tried in place of the rule's route. So it is when they
 *   switched off the one route a rule has.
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
  const backends = routing.backends ?? NO_BACKEND_OBSERVATION;
  const picks = picksFor(backends.session, workload);
  const ruled = rule === undefined ? [] : ruledEntries(rule, config, parent);
  if (picks.length > 0 || isOneRouteOff(rule, ruled, config, parent, routing)) {
    const origin = { ruleId: rule?.id ?? "none", target: "/backends", list: `/backends decides what agent ${workload.agent} may use` };
    const entries = layeredEntries<TriedEntry>(picks, ruled, (backend) => chosenEntry(config, backend));
    return firstAvailableBinding(origin, entries, parent, config, routing.served, backends, workload);
  }
  if (rule === undefined) return ok(declaredEffective);
  if (rule.use.kind === "parent") return ok(Object.freeze({ ...parent }));
  if (rule.use.kind === "declared") return ok(declaredEffective);
  const target = config.targets[rule.use.target];
  if (target.kind === "first-available") {
    const list = `routing rule ${rule.id} selects target ${JSON.stringify(rule.use.target)}`;
    return firstAvailableBinding({ ruleId: rule.id, target: rule.use.target, list }, target.entries, parent, config, routing.served, backends, workload);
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

/** Whether a rule has one route, the first of its entries, and the operator switched that one off. A list skips such an entry by itself. */
function isOneRouteOff(
  rule: RoutingRule | undefined,
  [own]: readonly BackendEntry[],
  config: ModelRoutingConfig,
  parent: EffectivePiBinding,
  { served, backends = NO_BACKEND_OBSERVATION }: Pick<PiRoutingContext, "served" | "backends">,
): boolean {
  if (rule === undefined || own === undefined || listOf(rule, config).length > 0) return false;
  const { off } = backends.session;
  if (off.includes(own.name)) return true;
  const bound = entryBinding(rule.id, own, parent, served);
  return bound.ok && switchedOffReason(own, bound.value, off, config, parent) !== null;
}

/** The workload Pi's `subagent` launcher routes every spawned child under. */
const SUBAGENT_WORKLOAD = "subagent";

/**
 * The workload the launcher matches rules against for a Loom Agent: its bare
 * catalog name and its profile. `cliRefusals` are why each CLI backend cannot do what it is given.
 */
export const agentRoutingWorkload = (policy: AgentPolicy, cliRefusals: RoutingWorkload["cliRefusals"]): RoutingWorkload => Object.freeze({
  workload: SUBAGENT_WORKLOAD,
  profile: policy.profile,
  agent: policy.agent,
  work: workKindOf(policy),
  cliRefusals,
});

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
  // Loom routes a launch only for work it issues.
  const { machine } = routing.backends ?? NO_BACKEND_OBSERVATION;
  const cliRefusals = byCliBackend((backend) => issuedCliObstacle(policy.value.agent, backend, machine));
  const effective = resolveEffectivePiBinding(declared, routing, agentRoutingWorkload(policy.value, cliRefusals));
  if (!effective.ok) return effective;
  return Object.freeze({ ok: true, value: Object.freeze({ declared, effective: effective.value }) });
}

/**
 * The binding `agent`'s generated Pi definition holds, which `render-pi` and
 * the generated-agent validator share: its launch binding, except where only the
 * launch can tell. A `firstAvailable` list's route changes whenever a backend goes
 * down or comes back, so a definition that held it would soon be refused as stale.
 * A CLI backend is no model of Pi's, and whether it fits depends on the task. Both
 * keep the declared binding, and the launcher passes the route itself. So does
 * the operator's choice for one session: the file is every session's.
 */
export function resolveAgentDefinitionBinding(agent: unknown, routing: PiRoutingContext): LaunchBindingResult {
  const { config } = routing;
  if (config === null) return resolveAgentLaunchBinding(agent, routing);
  const settledAtLaunch = (target: RoutingTarget): boolean => target.kind === "first-available" || isCliBackend(target.provider);
  const rules = config.rules.map((rule): RoutingRule =>
    rule.use.kind === "named" && settledAtLaunch(config.targets[rule.use.target])
      ? Object.freeze({ ...rule, use: Object.freeze({ kind: "declared" as const }) })
      : rule);
  const backends = { ...(routing.backends ?? NO_BACKEND_OBSERVATION), session: NO_SESSION_BACKENDS };
  return resolveAgentLaunchBinding(agent, { ...routing, config: { ...config, rules }, backends });
}
