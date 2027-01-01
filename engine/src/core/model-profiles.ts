/**
 * Loom-owned model policy.
 *
 * This module is a functional core: it contains only immutable policy data and
 * total functions over caller-supplied values. In particular, resolution never
 * consults the current harness model. An absent agent, profile, or binding is a
 * typed failure rather than an implicit instruction to inherit from the parent
 * session.
 *
 * The pure core owns declarations only. Effective Pi spawn bindings are
 * delegated to the machine's launcher routing policy (dotfiles
 * `pi/model-routing.json`), which may explicitly inherit a local parent's
 * model for every child. That override is a policy decision at the spawn
 * boundary — this module never infers one.
 *
 * Scope: the profile catalog, its Pi lowering table (today's, or a replayed
 * historical one — `PiCatalog`), the bindings each profile has recorded, the
 * Agent Catalog record, catalog resolution, harness lowering, and frontmatter
 * validation. Projections DERIVED from the catalog (agent
 * sets, the phase map, classification predicates, producer kinds) live in
 * `agent-catalog-projections.ts`; parsing the Pi `subagent` tool input
 * lives in `pi-spawn-input.ts`. Each changes for its own reason.
 */

import type { Phase } from "./phases";
import { mapNonEmpty } from "./orchestration-contract/identity";

export const LLM_PROFILE_IDS = [
  "implementation",
  "architecture-finalize",
  "general-review",
  "focused-review",
  "panel-design",
  "panel-judge",
  "refutation",
  "mechanical",
  "spec-check-review",
] as const;

export type LlmProfileId = (typeof LLM_PROFILE_IDS)[number];

/**
 * Profile ids the catalog no longer issues. A stored request authority is
 * history ("issued under profile X"), so the ids it may carry outlive their
 * catalog entry: `qualified-local-review` was the local reviewer election,
 * retired when every Pi profile moved to the local route (2026-10-08).
 */
export const RETIRED_LLM_PROFILE_IDS = ["qualified-local-review"] as const;
export type RetiredLlmProfileId = (typeof RETIRED_LLM_PROFILE_IDS)[number];
/** Every profile id a stored request authority may record: the catalog's, then the retired. */
export const RECORDED_LLM_PROFILE_IDS = Object.freeze([...LLM_PROFILE_IDS, ...RETIRED_LLM_PROFILE_IDS] as const);
export type RecordedLlmProfileId = (typeof RECORDED_LLM_PROFILE_IDS)[number];

export type ClaudeCodeModel = "haiku" | "sonnet" | "opus";
export type Harness = "claude-code" | "pi" | "agy";

/** The operator-facing name of each harness, used in every diagnostic that names one. */
export const HARNESS_LABEL: Readonly<Record<Harness, string>> = Object.freeze({
  "claude-code": "Claude Code",
  "pi": "Pi",
  "agy": "Antigravity CLI",
});

/**
 * Valid Antigravity CLI (`agy`) model display names accepted by
 * `invoke_subagent`'s `Model` argument, mapped to the canonical model id `agy`
 * records in `transcript_full.jsonl` (`PLANNER_RESPONSE.model`).
 */
export const AGY_MODEL_CATALOG = Object.freeze({
  "Gemini Neon (XHigh)": "gemini-4-neon-xhigh",
  "Gemini Neon (High)": "gemini-4-neon-high",
  "Gemini Neon (Medium)": "gemini-4-neon-medium",
  "Gemini Neon (Low)": "gemini-4-neon-low",
  "Gemini Carbon (High)": "gemini-4-carbon-high",
  "Gemini Carbon (Medium)": "gemini-4-carbon-medium",
  "Gemini Carbon (Low)": "gemini-4-carbon-low",
  "Gemini Helium (XHigh)": "gemini-4-helium-xhigh",
  "Gemini Helium (High)": "gemini-4-helium-high",
  "Gemini Helium (Medium)": "gemini-4-helium-medium",
  "Gemini Helium (Low)": "gemini-4-helium-low",
  "Gemini Hydrogen (XHigh)": "gemini-4-hydrogen-xhigh",
  "Gemini Hydrogen (High)": "gemini-4-hydrogen-high",
  "Gemini Hydrogen (Medium)": "gemini-4-hydrogen-medium",
  "Gemini Hydrogen (Low)": "gemini-4-hydrogen-low",
  "Orchestrator (Neon)": "orchestrator-neon",
  "Orchestrator (Carbon)": "orchestrator-carbon",
} as const);

export type AgyModelDisplayName = keyof typeof AGY_MODEL_CATALOG;
export type AgyModelId = (typeof AGY_MODEL_CATALOG)[AgyModelDisplayName];

export const isAgyModelDisplayName = (raw: unknown): raw is AgyModelDisplayName =>
  typeof raw === "string" && Object.hasOwn(AGY_MODEL_CATALOG, raw);

export type AgyTarget = Readonly<{
  model: AgyModelDisplayName;
  modelId: AgyModelId;
}>;

/**
 * The one local vLLM deployment the catalog targets: the single owner of its
 * provider/served-model literal. Emission route qualification
 * (`issued-emission-capability.ts`) is separate policy that names this route rather than
 * re-spelling it, so a catalog rename cannot desynchronize the two.
 */
export const DESKTOP_VLLM_ROUTE = Object.freeze({
  provider: "desktop-vllm",
  model: "deepseek-v4.1-flash-1214-duo-tp2",
} as const);

export type ClaudeCodeTarget = Readonly<{ model: ClaudeCodeModel }>;

/** The Pi target every catalog profile lowers to: Pi runs local models only. */
export type LocalPiTarget = Readonly<typeof DESKTOP_VLLM_ROUTE & { thinking: "high" }>;

/**
 * Targets the catalog bound once: the local model it named until 2026-12-28,
 * and the cloud models before 2026-10-08. They are never issued again; they
 * stay in the vocabulary only so a stored request authority issued under one
 * still parses as the history it is.
 */
export type RetiredPiTarget =
  | Readonly<{ provider: "desktop-vllm"; model: "glm-5.3-flash-spark-tp2-v14"; thinking: "high" }>
  | Readonly<{ provider: "openai-codex"; model: "gpt-5.6-sol" | "gpt-5.5"; thinking: "high" }>
  | Readonly<{ provider: "openai-codex"; model: "gpt-5.4-mini"; thinking: "medium" }>
  | Readonly<{ provider: "github-copilot"; model: "gpt-5.6-terra"; thinking: "high" }>;

/** Every Pi target a request authority may record: the catalog's, or a retired one. */
export type PiTarget = LocalPiTarget | RetiredPiTarget;
export type PiProvider = PiTarget["provider"];

export type LlmProfile = Readonly<{
  id: LlmProfileId;
  claudeCode: ClaudeCodeTarget;
  pi: LocalPiTarget;
  agy: AgyTarget;
}>;

export type ClaudeCodeBinding = Readonly<{
  harness: "claude-code";
  model: ClaudeCodeModel;
}>;

/** The Pi binding a request is issued with today: the catalog's local route. */
export type LocalPiBinding = Readonly<{ harness: "pi" } & LocalPiTarget>;

/**
 * Every Pi binding a request authority may RECORD: the local one, or a
 * retired one. Only history is this wide — issuance yields `LocalPiBinding`.
 */
export type PiBinding = Readonly<{ harness: "pi" } & PiTarget>;

/** The Antigravity CLI binding a profile lowers to. */
export type AgyBinding = Readonly<{ harness: "agy" } & AgyTarget>;

export type HarnessBinding = ClaudeCodeBinding | PiBinding | AgyBinding;

/**
 * Why a model-policy parse refused. `malformed-spawn-input` is a boundary
 * shape failure of the Pi `subagent` tool input (not an object, no single
 * unambiguous mode, an item without a non-empty agent and task), distinct
 * from `unknown-agent`, a well-formed request naming an Agent Loom has no
 * policy for — so a caller branching on `kind` can tell the two apart.
 * `unrecorded-pi-binding` refuses a replayed catalog (`piCatalogAsOf`) that
 * names a Pi binding its profile never issued.
 */
export type PolicyError = Readonly<{
  kind: "invalid-profile" | "unknown-agent" | "invalid-frontmatter" | "malformed-spawn-input" | "unrecorded-pi-binding";
  message: string;
}>;

export type PolicyResult<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; error: PolicyError }>;

export type PolicyValidation =
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; errors: readonly string[] }>;

const success = <T>(value: T): PolicyResult<T> => Object.freeze({ ok: true, value });
const failure = <T>(error: PolicyError): PolicyResult<T> =>
  Object.freeze({ ok: false, error: Object.freeze(error) });

const valid = (): PolicyValidation => Object.freeze({ ok: true });
const invalid = (errors: readonly string[]): PolicyValidation =>
  Object.freeze({ ok: false, errors: Object.freeze([...errors]) });

const claudeTarget = (model: ClaudeCodeModel): ClaudeCodeTarget => Object.freeze({ model });
const agyTarget = (model: AgyModelDisplayName): AgyTarget => Object.freeze({ model, modelId: AGY_MODEL_CATALOG[model] });
const LOCAL_PI_TARGET: LocalPiTarget = Object.freeze({ ...DESKTOP_VLLM_ROUTE, thinking: "high" });

/**
 * The catalog's Pi lowering as data: the Pi target each catalog profile
 * lowers to. Total over `LlmProfileId` by type. Every Pi binding the catalog
 * issues is read from one such table — `CURRENT_PI_CATALOG`'s in production —
 * so a lowering path cannot disagree with it.
 */
export type PiLowering<Target extends PiTarget = PiTarget> = Readonly<Record<LlmProfileId, Target>>;

declare const recordedPiLowering: unique symbol;

/**
 * A lowering every row of which is a target its profile really issued: today's
 * local one, or one of its recorded history (`RETIRED_PI_HISTORY`). Only
 * `piCatalogAsOf` builds one, so a replay can never invent a binding.
 */
export type RecordedPiLowering = PiLowering & Readonly<{ [recordedPiLowering]: true }>;

/**
 * The catalog a request is minted under — an ADT, so a caller says which:
 * - "current": today's catalog, every profile on the local route. Production
 *   mints only under it, and only it mints the `LocalPiBinding` a minted
 *   authority's type promises.
 * - "recorded-as-of": the catalog as it stood when the profiles a replay names
 *   still lowered to a binding they recorded. It reconstructs history (a run
 *   written before a retargeting); what it mints is history, never issuance.
 */
export type PiCatalog =
  | Readonly<{ kind: "current"; lowering: PiLowering<LocalPiTarget> }>
  | Readonly<{ kind: "recorded-as-of"; lowering: RecordedPiLowering }>;

/** Today's catalog: every profile lowers its Pi binding to the one local route. */
export const CURRENT_PI_CATALOG = Object.freeze({
  kind: "current",
  lowering: Object.freeze(Object.fromEntries(LLM_PROFILE_IDS.map((id) => [id, LOCAL_PI_TARGET])) as Record<LlmProfileId, LocalPiTarget>),
} as const) satisfies PiCatalog;

const profile = (id: LlmProfileId, claudeCode: ClaudeCodeModel, agy: AgyModelDisplayName): LlmProfile => Object.freeze({
  id,
  claudeCode: claudeTarget(claudeCode),
  pi: CURRENT_PI_CATALOG.lowering[id],
  agy: agyTarget(agy),
});

/** Each catalog profile's Claude Code model — total over `LlmProfileId` by construction. */
const CLAUDE_MODEL_BY_PROFILE = Object.freeze({
  "implementation": "opus",
  "architecture-finalize": "opus",
  "general-review": "sonnet",
  "focused-review": "sonnet",
  "panel-design": "opus",
  "panel-judge": "opus",
  "refutation": "opus",
  "mechanical": "haiku",
  "spec-check-review": "sonnet",
} satisfies Record<LlmProfileId, ClaudeCodeModel>);

/** Each catalog profile's default Antigravity CLI model — total over `LlmProfileId` by construction. */
const AGY_MODEL_BY_PROFILE = Object.freeze({
  "implementation": "Gemini Neon (High)",
  "architecture-finalize": "Gemini Neon (High)",
  "general-review": "Gemini Carbon (High)",
  "focused-review": "Gemini Carbon (High)",
  "panel-design": "Gemini Neon (High)",
  "panel-judge": "Gemini Neon (High)",
  "refutation": "Gemini Neon (High)",
  "mechanical": "Gemini Hydrogen (Low)",
  "spec-check-review": "Gemini Carbon (High)",
} satisfies Record<LlmProfileId, AgyModelDisplayName>);

/**
 * Exact targets per harness; none is an alias for a parent model. Claude
 * Code runs Claude models, `agy` runs explicit Gemini model + effort bindings,
 * and Pi runs the one local route. One entry per id, in `LLM_PROFILE_IDS` order.
 */
export const LLM_PROFILES: readonly LlmProfile[] = Object.freeze(
  LLM_PROFILE_IDS.map((id) => profile(id, CLAUDE_MODEL_BY_PROFILE[id], AGY_MODEL_BY_PROFILE[id])),
);

/** `LLM_PROFILES` keyed by id; total because `LLM_PROFILES` maps every `LLM_PROFILE_IDS` entry. */
const LLM_PROFILES_BY_ID: Readonly<Record<LlmProfileId, LlmProfile>> = Object.freeze(
  Object.fromEntries(LLM_PROFILES.map((entry) => [entry.id, entry])) as Record<LlmProfileId, LlmProfile>,
);

/** Each Pi target the catalog has retired, named once; the history below refers to these. */
const RETIRED_GLM_5_3_SPARK_V14: RetiredPiTarget = Object.freeze({ provider: "desktop-vllm", model: "glm-5.3-flash-spark-tp2-v14", thinking: "high" });
const RETIRED_GPT_5_6_SOL: RetiredPiTarget = Object.freeze({ provider: "openai-codex", model: "gpt-5.6-sol", thinking: "high" });
const RETIRED_GPT_5_5: RetiredPiTarget = Object.freeze({ provider: "openai-codex", model: "gpt-5.5", thinking: "high" });
const RETIRED_GPT_5_4_MINI: RetiredPiTarget = Object.freeze({ provider: "openai-codex", model: "gpt-5.4-mini", thinking: "medium" });
const RETIRED_GPT_5_6_TERRA: RetiredPiTarget = Object.freeze({ provider: "github-copilot", model: "gpt-5.6-terra", thinking: "high" });

/**
 * Why a row of recorded Pi history is not history. A row lists what a profile
 * lowered to BEFORE its current binding, so an entry equal to the current
 * binding is a second copy of the catalog, and a repeated entry is one
 * retargeting written twice.
 */
export type PiHistoryViolation = Readonly<{
  kind: "current-target-in-history" | "duplicate-history-target";
  profileId: RecordedLlmProfileId;
  target: string;
}>;

/**
 * Check one profile's recorded Pi history against its current target (`null`
 * for a retired profile, which has none): the structural invariant every row
 * of `RETIRED_PI_HISTORY` and `RETIRED_PROFILE_BINDINGS` holds. Pure and
 * total.
 *
 * The tables are constant data no caller input reaches, so the invariant is
 * pinned by a test over every recorded profile
 * (tests/core/model-profiles.test.ts) rather than checked when the module
 * loads: a malformed row fails the suite before it can ship, and loading the
 * catalog never throws.
 */
export function piHistoryViolations(
  profileId: RecordedLlmProfileId,
  current: PiTarget | null,
  history: readonly PiTarget[],
): readonly PiHistoryViolation[] {
  const currentPattern = current === null ? null : piModelPattern(current);
  const patterns = history.map(piModelPattern);
  return patterns.flatMap((target, index): PiHistoryViolation[] => [
    ...(target === currentPattern ? [Object.freeze({ kind: "current-target-in-history" as const, profileId, target })] : []),
    ...(patterns.indexOf(target) < index ? [Object.freeze({ kind: "duplicate-history-target" as const, profileId, target })] : []),
  ]);
}

/**
 * The Pi targets each catalog profile lowered to BEFORE its current one,
 * newest first. Only history is written here: a profile's current binding is
 * its catalog lowering (`currentProfileBindings`), never a second copy, so
 * retargeting a profile cannot leave issuance and the catalog disagreeing.
 * Retargeting moves the outgoing target onto the front of its row. Reconstructed
 * from the catalog's Git history; a target absent from a row was never that
 * profile's binding. No row repeats a target or holds its profile's current
 * one (`piHistoryViolations`, pinned by test).
 */
const RETIRED_PI_HISTORY: Readonly<Record<LlmProfileId, readonly RetiredPiTarget[]>> = Object.freeze({
  "implementation": Object.freeze([RETIRED_GLM_5_3_SPARK_V14, RETIRED_GPT_5_6_SOL]),
  "architecture-finalize": Object.freeze([RETIRED_GLM_5_3_SPARK_V14, RETIRED_GPT_5_6_SOL]),
  "general-review": Object.freeze([RETIRED_GLM_5_3_SPARK_V14, RETIRED_GPT_5_6_SOL]),
  "focused-review": Object.freeze([RETIRED_GLM_5_3_SPARK_V14, RETIRED_GPT_5_5]),
  "panel-design": Object.freeze([RETIRED_GLM_5_3_SPARK_V14, RETIRED_GPT_5_6_SOL]),
  "panel-judge": Object.freeze([RETIRED_GLM_5_3_SPARK_V14, RETIRED_GPT_5_6_SOL]),
  "refutation": Object.freeze([RETIRED_GLM_5_3_SPARK_V14, RETIRED_GPT_5_6_SOL]),
  "mechanical": Object.freeze([RETIRED_GLM_5_3_SPARK_V14, RETIRED_GPT_5_4_MINI]),
  "spec-check-review": Object.freeze([RETIRED_GLM_5_3_SPARK_V14, RETIRED_GPT_5_6_TERRA]),
});

/**
 * Profiles the catalog no longer carries, so there is no current lowering to
 * derive from: each row is wholly history — the Claude model and every Pi
 * target the profile issued, newest first. `qualified-local-review` issued
 * only the local model of its day.
 */
const RETIRED_PROFILE_BINDINGS: Readonly<Record<RetiredLlmProfileId, Readonly<{
  claudeCode: ClaudeCodeModel;
  pi: readonly [PiTarget, ...PiTarget[]];
}>>> = Object.freeze({
  "qualified-local-review": Object.freeze({ claudeCode: "sonnet", pi: Object.freeze([RETIRED_GLM_5_3_SPARK_V14] as const) }),
});

/** The exact bindings a request minted under one catalog profile carries, its Pi binding as the catalog lowers it. */
export type ProfileBindings<Pi extends PiBinding = PiBinding> = Readonly<{
  claude: ClaudeCodeBinding;
  pi: Pi;
}>;

/** The exact bindings a request issued under one catalog profile carries today: its Pi binding is local. */
export type CurrentProfileBindings = ProfileBindings<LocalPiBinding>;

/** The exact bindings a request issued under one recorded profile may carry. */
export type RecordedProfileBindings = Readonly<{
  claude: ClaudeCodeBinding;
  pi: readonly [PiBinding, ...PiBinding[]];
}>;

const lowerPiTarget = (target: PiTarget): PiBinding => Object.freeze({ harness: "pi", ...target });

/**
 * Every Pi target catalog profile `id` has issued, current first: its catalog
 * lowering, then its recorded history. The one statement of "what this
 * profile has issued", shared by replay (`piCatalogAsOf`) and history
 * (`recordedProfileBindings`).
 */
const issuedPiTargets = (id: LlmProfileId): readonly [PiTarget, ...PiTarget[]] =>
  [CURRENT_PI_CATALOG.lowering[id], ...RETIRED_PI_HISTORY[id]];

/**
 * The bindings `profileId` is minted with under `lowering`: its catalog
 * Claude model, and the Pi target the lowering gives it. The Pi binding is
 * typed by the lowering, so only today's lowering yields a `LocalPiBinding`.
 */
export function profileBindingsUnder(lowering: PiLowering<LocalPiTarget>, profileId: LlmProfileId): CurrentProfileBindings;
export function profileBindingsUnder(lowering: PiLowering, profileId: LlmProfileId): ProfileBindings;
export function profileBindingsUnder(lowering: PiLowering, profileId: LlmProfileId): ProfileBindings {
  return Object.freeze({
    claude: lowerModelProfile(LLM_PROFILES_BY_ID[profileId], "claude-code"),
    pi: lowerPiTarget(lowering[profileId]),
  });
}

/** The bindings `profileId` issues today: exactly its catalog lowering on both harnesses. */
export function currentProfileBindings(profileId: LlmProfileId): CurrentProfileBindings {
  return profileBindingsUnder(CURRENT_PI_CATALOG.lowering, profileId);
}

/**
 * The catalog as it stood when each profile `retired` names still lowered
 * its Pi binding to the target the map gives it; every other profile keeps
 * today's lowering. A named target must be one that profile really issued —
 * its current one or one of its recorded history (`recordedProfileBindings`) —
 * so the replayed catalog is history, never an invented binding: the one
 * check every historical replay goes through.
 */
export function piCatalogAsOf(
  retired: Readonly<Partial<Record<LlmProfileId, PiTarget>>>,
): PolicyResult<Extract<PiCatalog, Readonly<{ kind: "recorded-as-of" }>>> {
  const recorded = LLM_PROFILE_IDS.flatMap((id) => {
    const named = retired[id];
    if (named === undefined) return [];
    const pattern = piModelPattern(named);
    return [{ id, pattern, target: issuedPiTargets(id).find((entry) => piModelPattern(entry) === pattern) }];
  });
  const unrecorded = recorded.filter(({ target }) => target === undefined);
  if (unrecorded.length > 0) {
    return failure({
      kind: "unrecorded-pi-binding",
      message: unrecorded.map(({ id, pattern }) => `profile '${id}' never recorded the Pi binding ${pattern}`).join("; "),
    });
  }
  const replayed = new Map(recorded.map(({ id, target }) => [id, target] as const));
  const lowering = Object.freeze(Object.fromEntries(LLM_PROFILE_IDS.map((id) =>
    [id, replayed.get(id) ?? CURRENT_PI_CATALOG.lowering[id]])) as Record<LlmProfileId, PiTarget>) as RecordedPiLowering;
  return success(Object.freeze({ kind: "recorded-as-of", lowering } as const));
}

/**
 * The Pi binding `profileId` issues today, or `null` when the catalog no
 * longer carries the profile and it issues nothing.
 */
export function currentPiBinding(profileId: RecordedLlmProfileId): LocalPiBinding | null {
  return includes(RETIRED_LLM_PROFILE_IDS, profileId) ? null : currentProfileBindings(profileId).pi;
}

/**
 * The Claude binding and every Pi binding `profileId` has issued, newest
 * first. A catalog profile's newest is its catalog lowering; a retired
 * profile's is history like the rest, so ask `currentPiBinding`, never the
 * first row, what a profile issues today.
 */
export function recordedProfileBindings(profileId: RecordedLlmProfileId): RecordedProfileBindings {
  if (includes(RETIRED_LLM_PROFILE_IDS, profileId)) {
    const row = RETIRED_PROFILE_BINDINGS[profileId];
    return Object.freeze({
      claude: Object.freeze({ harness: "claude-code", model: row.claudeCode }),
      pi: mapNonEmpty(row.pi, lowerPiTarget),
    });
  }
  const [current, ...history] = issuedPiTargets(profileId);
  return Object.freeze({
    claude: currentProfileBindings(profileId).claude,
    pi: Object.freeze([lowerPiTarget(current), ...history.map(lowerPiTarget)] as const),
  });
}

/**
 * One Agent's dispatch classification — an ADT, so exactly one kind per Agent
 * is expressible. Kinds map one-to-one onto how the engine routes the Agent:
 * `phase` completion advances that phase; `arch-panel` and `review-verifier`
 * are invisible to phase advancement; `impl` executes Tasks; `reviewer`
 * transcripts route through the findings parser; `spec-check` produces the
 * Wave-level alignment verdict; `utility` is user-invoked outside orchestration.
 */
export type AgentKind =
  | Readonly<{ kind: "phase"; phase: Phase }>
  | Readonly<{ kind: "arch-panel" }>
  | Readonly<{ kind: "impl" }>
  | Readonly<{ kind: "reviewer" }>
  | Readonly<{ kind: "spec-check" }>
  | Readonly<{ kind: "review-verifier" }>
  /** An agent whose final JSON is a security-audit verdict (hunter, verifier or
   *  coverage critic) rather than review findings. Its own kind so it is
   *  invisible to the wave review rosters (a security verifier that sat in
   *  REVIEW_SUB_AGENTS would route its verdict through store-reviewer-findings
   *  and fail evidence capture), and so the audit program can recognize its own
   *  agents without matching on names. */
  | Readonly<{ kind: "security-verdict" }>
  | Readonly<{ kind: "utility" }>;

export type AgentPolicy<Agent extends string = string> = Readonly<{
  agent: Agent;
  profile: LlmProfileId;
  kind: AgentKind;
  requiredSkill: string | null;
}>;

/** The kinds of work a child is started for: the rows the operator sets backends for. */
export const WORK_KINDS = Object.freeze(["explore", "plan", "implement", "review", "verify"] as const);
export type WorkKind = (typeof WORK_KINDS)[number];

export const isWorkKind = (value: unknown): value is WorkKind => (WORK_KINDS as readonly unknown[]).includes(value);

/**
 * The kind of work an Agent is started for, which `/backends` sets backends by.
 * A kind that covers several works tells them apart by the Agent's profile.
 * A `switch`, for the audited reviewer runtime loads this module without packages.
 */
export function workKindOf({ kind, profile }: Pick<AgentPolicy, "kind" | "profile">): WorkKind {
  switch (kind.kind) {
    case "phase":
    case "arch-panel":
      return "plan";
    case "impl":
      return "implement";
    case "reviewer":
    case "spec-check":
      return "review";
    case "review-verifier":
      return "verify";
    case "security-verdict":
      return profile === "refutation" ? "verify" : "review";
    case "utility":
      return profile === "panel-design" ? "plan" : "review";
    default: {
      const unknownKind: never = kind;
      return unknownKind;
    }
  }
}

type AgentTransport = "headless" | "interactive-rpc";

type AgentTraits = Readonly<{
  profile: LlmProfileId;
  kind: AgentKind;
  requiredSkill: string | null;
  transport: AgentTransport;
}>;

const phaseKind = (p: Phase): AgentKind => Object.freeze({ kind: "phase", phase: p });
const plainKind = (k: Exclude<AgentKind["kind"], "phase">): AgentKind => Object.freeze({ kind: k });
const traits = (
  selectedProfile: LlmProfileId,
  agentKind: AgentKind,
  requiredSkill: string | null = null,
  transport: AgentTransport = "headless",
): AgentTraits => Object.freeze({ profile: selectedProfile, kind: agentKind, requiredSkill, transport });

/**
 * The Agent Catalog (see docs/contexts/harness/CONTEXT.md): the single declarative registry defining
 * every Loom-owned Agent's identity — kind, model profile, and required Skill.
 * Keyed by name, so a duplicate or double-kinded Agent is unrepresentable.
 * Every agent set, phase map, and policy table elsewhere is a DERIVED
 * projection of this record (`agent-catalog-projections.ts`), never a second
 * source. Keep it exhaustive over agents/*.md, which holds Agent definitions
 * and nothing else (the inventory is docs/agents.md);
 * validateAgentPolicyCatalog is the pure drift check a shell or test runs
 * after discovering the actual filenames.
 */
export const AGENT_CATALOG = Object.freeze({
  "adr-writer-agent": traits("implementation", plainKind("impl")),
  "arch-designer-agent": traits("panel-design", plainKind("arch-panel"), "architecture-tech-lead"),
  "arch-interviewer-agent": traits("panel-design", plainKind("arch-panel"), null, "interactive-rpc"),
  "architecture-agent": traits("architecture-finalize", phaseKind("architecture"), "architecture-tech-lead", "interactive-rpc"),
  "architecture-tech-lead": traits("focused-review", plainKind("reviewer"), "deepen"),
  "arch-judge-agent": traits("panel-judge", plainKind("arch-panel")),
  "brainstorm-agent": traits("panel-design", phaseKind("brainstorm"), "brainstorming"),
  "clarify-agent": traits("panel-design", phaseKind("clarify"), "clarify", "interactive-rpc"),
  "code-implementer-agent": traits("implementation", plainKind("impl"), "code-implementer"),
  "code-reviewer": traits("general-review", plainKind("reviewer")),
  "code-simplifier": traits("focused-review", plainKind("reviewer"), "distill"),
  "comment-analyzer": traits("focused-review", plainKind("reviewer")),
  "decompose-agent": traits("focused-review", phaseKind("decompose")),
  "deepen-agent": traits("panel-design", plainKind("utility"), "deepen"),
  // The Wave's engine-added distill pass (ADR-0068). An impl agent, so it
  // holds attempt authority and write admission like any Task's agent; no
  // authored Task may name it.
  "distill-agent": traits("implementation", plainKind("impl"), "distill"),
  "frontend-agent": traits("implementation", plainKind("impl"), "nextjs-frontend-design"),
  "grill-agent": traits("panel-design", plainKind("utility"), "grill"),
  "java-test-agent": traits("implementation", plainKind("impl"), "java-test-engineer"),
  "plan-alignment-agent": traits("focused-review", phaseKind("plan-alignment")),
  "pr-test-analyzer": traits("focused-review", plainKind("reviewer")),
  "review-verifier-agent": traits("refutation", plainKind("review-verifier")),
  // Security audit (ADR-0066): all three answer with a security verdict, not
  // review findings (D2 keeps the reviewer payload v2 WIRE for hunters, but
  // their transcript is parsed by the audit program, not store-reviewer-
  // findings). The verifier and critic sit on the refutation profile, so no
  // verification vote ever comes from a hunter instance. None preloads the
  // `security-audit` skill: it is the parent session's runbook, and each agent
  // file carries what that agent acts on.
  "security-hunter-agent": traits("focused-review", plainKind("security-verdict")),
  "security-verifier-agent": traits("refutation", plainKind("security-verdict")),
  "security-critic-agent": traits("refutation", plainKind("security-verdict")),
  "security-agent": traits("focused-review", plainKind("impl"), "security-expert"),
  "silent-failure-hunter": traits("focused-review", plainKind("reviewer")),
  "skill-content-reviewer": traits("focused-review", plainKind("utility")),
  "spec-check-invoker": traits("spec-check-review", plainKind("spec-check"), "spec-check"),
  "specify-agent": traits("panel-design", phaseKind("specify"), "specify", "interactive-rpc"),
  "ts-test-agent": traits("implementation", plainKind("impl"), "ts-test-engineer"),
  "type-design-analyzer": traits("focused-review", plainKind("reviewer")),
} satisfies Record<string, AgentTraits>);

export type LoomAgentName = keyof typeof AGENT_CATALOG;

/** The Agent that writes Architecture Decision Records for work that already
 *  shipped. Its Tasks trace to the plan's decisions rather than to a
 *  Requirement, and they form the plan's final Wave. */
export const DECISION_RECORD_AGENT = "adr-writer-agent" satisfies LoomAgentName;

/** The Agent of a Distill Task (ADR-0068). A Task is a Distill Task exactly
 *  when this is its agent; `core/distill-task.ts` owns every rule that follows. */
export const DISTILL_AGENT = "distill-agent" satisfies LoomAgentName;

/** Row view of the catalog, in catalog order. */
const CATALOG_ENTRIES = Object.entries(AGENT_CATALOG) as readonly [LoomAgentName, AgentTraits][];

export const AGENT_POLICIES: readonly AgentPolicy<LoomAgentName>[] = Object.freeze(
  CATALOG_ENTRIES.map(([agent, { profile, kind, requiredSkill }]) =>
    Object.freeze({ agent, profile, kind, requiredSkill }),
  ),
);

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const includes = <T extends string>(values: readonly T[], value: string): value is T =>
  (values as readonly string[]).includes(value);

/** Parse an untrusted semantic profile id without normalization or aliases. */
export function parseLlmProfileId(raw: unknown): PolicyResult<LlmProfileId> {
  return typeof raw === "string" && includes(LLM_PROFILE_IDS, raw)
    ? success(raw)
    : failure({
        kind: "invalid-profile",
        message: `model profile must be one of: ${LLM_PROFILE_IDS.join(", ")}; received ${JSON.stringify(raw)}`,
      });
}

/** Parse the profile id a stored request authority recorded: current or retired. */
export function parseRecordedLlmProfileId(raw: unknown): PolicyResult<RecordedLlmProfileId> {
  return typeof raw === "string" && includes(RECORDED_LLM_PROFILE_IDS, raw)
    ? success(raw)
    : failure({
        kind: "invalid-profile",
        message: `recorded model profile must be one of: ${RECORDED_LLM_PROFILE_IDS.join(", ")}; received ${JSON.stringify(raw)}`,
      });
}

/** Resolve an untrusted id against the catalog; there is deliberately no fallback parameter. */
export function resolveModelProfile(raw: unknown): PolicyResult<LlmProfile> {
  const parsed = parseLlmProfileId(raw);
  if (!parsed.ok) return parsed;
  const resolved = LLM_PROFILES.find(({ id }) => id === parsed.value);
  return resolved === undefined
    ? failure({ kind: "invalid-profile", message: `model profile '${parsed.value}' has no catalog entry` })
    : success(resolved);
}

/** The plugin namespace Claude Code registers Loom's Agents under (`.claude-plugin/plugin.json` `name`). */
export const LOOM_AGENT_NAMESPACE = "loom";
const LOOM_AGENT_PREFIX = `${LOOM_AGENT_NAMESPACE}:`;

/** Reserved harness namespace ownership is independent of catalog membership. */
export function isLoomNamespacedAgent(raw: unknown): raw is string {
  return typeof raw === "string" && raw.startsWith(LOOM_AGENT_PREFIX);
}

/**
 * The `subagent_type` Claude Code resolves a Loom Agent by. A plugin's agents
 * are registered only under the plugin's namespace, so the bare catalog name
 * (`code-implementer-agent`) names no agent there; Pi registers the bare name.
 */
export const claudeAgentType = (agent: string): string => `${LOOM_AGENT_PREFIX}${agent}`;

/** The Loom Agent `raw` names under any namespace or none; null when it names none. */
function agentUnderAnyNamespace(raw: unknown): LoomAgentName | null {
  if (typeof raw !== "string") return null;
  const agent = parseAgentName(raw.slice(raw.indexOf(":") + 1));
  return agent.ok ? agent.value : null;
}

/**
 * Why a Claude Code spawn naming a Loom Agent would be rejected by the harness
 * after the spawn gates admitted it, or null when it would not (#117): the
 * name must be exactly `loom:<agent>`. A bare catalog name, or one under a
 * foreign namespace, resolves to nothing in Claude Code's registry, and a gate
 * that reserved Task authority for it strands the Task as executing with no
 * agent. A name that is no Loom Agent under any namespace is not this rule's.
 */
export function claudeAgentTypeRefusal(raw: unknown): string | null {
  const agent = agentUnderAnyNamespace(raw);
  if (agent === null) return null;
  const expected = claudeAgentType(agent);
  return raw === expected
    ? null
    : `Claude Code registers Loom's agents under the plugin namespace: spawn subagent_type ${JSON.stringify(expected)}, not ${JSON.stringify(raw)}`;
}

/**
 * Why Pi's launcher would know no Agent by this name, or null when it is not
 * this rule's: the mirror of `claudeAgentTypeRefusal`. Pi registers the bare
 * catalog name only, so a Loom Agent under any namespace names nothing there,
 * and a guard that admitted `loom:<agent>` spent the request's attempt on no
 * child.
 */
export function piAgentNameRefusal(raw: unknown): string | null {
  const agent = agentUnderAnyNamespace(raw);
  if (agent === null || raw === agent) return null;
  return `Pi registers Loom's agents by their bare names: spawn agent ${JSON.stringify(agent)}, not ${JSON.stringify(raw)}`;
}

/**
 * Why `agy`'s plugin registry would know no Agent by this name, or null when it
 * is not this rule's: `agy` registers plugin subagents by bare catalog name,
 * never `loom:<agent>`.
 */
export function agyAgentNameRefusal(raw: unknown): string | null {
  const agent = agentUnderAnyNamespace(raw);
  if (agent === null || raw === agent) return null;
  return `Antigravity CLI registers Loom's agents by their bare names: spawn TypeName ${JSON.stringify(agent)}, not ${JSON.stringify(raw)}`;
}

/** The name `harness` launches a Loom Agent by. */
export const spawnableAgentName = (agent: string, harness: Harness): string => {
  switch (harness) {
    case "pi":
    case "agy":
      return agent;
    case "claude-code":
      return claudeAgentType(agent);
    default: {
      const unknownHarness: never = harness;
      return unknownHarness;
    }
  }
};

/** Parse a Loom agent name. The harness namespace is accepted, arbitrary namespaces are not. */
export function parseAgentName(raw: unknown): PolicyResult<LoomAgentName> {
  if (typeof raw !== "string") {
    return failure({ kind: "unknown-agent", message: `agent name must be a string; received ${JSON.stringify(raw)}` });
  }
  const bare = raw.startsWith(LOOM_AGENT_PREFIX) ? raw.slice(LOOM_AGENT_PREFIX.length) : raw;
  const policy = AGENT_POLICIES.find(({ agent }) => agent === bare);
  return policy === undefined
    ? failure({ kind: "unknown-agent", message: `no Loom model policy for agent '${raw}'` })
    : success(policy.agent);
}

/** Resolve an untrusted agent name to its explicit policy. */
export function resolveAgentPolicy(raw: unknown): PolicyResult<AgentPolicy<LoomAgentName>> {
  const parsed = parseAgentName(raw);
  if (!parsed.ok) return parsed;
  const resolved = AGENT_POLICIES.find(({ agent }) => agent === parsed.value);
  return resolved === undefined
    ? failure({ kind: "unknown-agent", message: `no Loom model policy for agent '${parsed.value}'` })
    : success(resolved);
}

/** Resolve both catalog links. A missing link fails; the caller's model is never consulted. */
export function resolveAgentProfile(raw: unknown): PolicyResult<LlmProfile> {
  const policy = resolveAgentPolicy(raw);
  return policy.ok ? resolveModelProfile(policy.value.profile) : policy;
}

/** The catalog profile an agent id names, or `null` for an id the catalog does
 *  not hold. Pure and total: a caller holding an untrusted id (a ballot, a
 *  verdict, a ledger's `agent_id`) needs the profile itself, not an Either —
 *  and `null` is what makes "this ballot was cast on the profile that filed
 *  the claim" a comparison rather than a guess. A projection of
 *  `resolveAgentPolicy`, so the id-to-policy lookup (namespace handling
 *  included) has one implementation. */
export function catalogProfileOfAgent(raw: unknown): LlmProfileId | null {
  const policy = resolveAgentPolicy(raw);
  return policy.ok ? policy.value.profile : null;
}

/** Lower a validated profile to a harness-specific binding with no inherited fields. */
export function lowerModelProfile(profileValue: LlmProfile, harness: "claude-code"): ClaudeCodeBinding;
export function lowerModelProfile(profileValue: LlmProfile, harness: "pi"): LocalPiBinding;
export function lowerModelProfile(profileValue: LlmProfile, harness: "agy"): AgyBinding;
export function lowerModelProfile(profileValue: LlmProfile, harness: Harness): HarnessBinding;
export function lowerModelProfile(profileValue: LlmProfile, harness: Harness): HarnessBinding {
  switch (harness) {
    case "claude-code":
      return Object.freeze({ harness, model: profileValue.claudeCode.model });
    case "pi":
      return Object.freeze({ harness, ...profileValue.pi });
    case "agy":
      return Object.freeze({ harness, ...profileValue.agy });
    default: {
      const unknownHarness: never = harness;
      return unknownHarness;
    }
  }
}

export function piModelPattern(target: PiTarget | PiBinding): string {
  return `${target.provider}/${target.model}:${target.thinking}`;
}

export function expectedSpawnModel(agent: unknown, harness: Harness): PolicyResult<string> {
  const profile = resolveAgentProfile(agent);
  if (!profile.ok) return profile;
  const binding = lowerModelProfile(profile.value, harness);
  switch (binding.harness) {
    case "claude-code":
    case "agy":
      return success(binding.model);
    case "pi":
      return success(piModelPattern(binding));
    default: {
      const unknownBinding: never = binding;
      return unknownBinding;
    }
  }
}

/** A spawn is explicit only when its requested model exactly matches policy. */
export function validateExplicitSpawnModel(
  agent: unknown,
  harness: Harness,
  requestedModel: unknown,
): PolicyValidation {
  const expected = expectedSpawnModel(agent, harness);
  if (!expected.ok) return invalid([expected.error.message]);
  if (typeof requestedModel !== "string" || requestedModel.trim() === "") {
    return invalid([
      `agent '${String(agent)}' is missing an explicit ${harness} model; expected '${expected.value}' (parent-model inheritance is forbidden)`,
    ]);
  }
  return requestedModel === expected.value
    ? valid()
    : invalid([
        `agent '${String(agent)}' model mismatch: requested=${requestedModel}, expected=${expected.value}`,
      ]);
}

/**
 * Validate discovered policy data against required agents and profile ids.
 * The shell owns discovery; this function only compares immutable values.
 */
export function validateAgentPolicyCatalog(
  expectedAgents: readonly string[],
  policies: readonly AgentPolicy[] = AGENT_POLICIES,
  profiles: readonly LlmProfile[] = LLM_PROFILES,
): PolicyValidation {
  const profileIds = profiles.map(({ id }) => id);
  const policyAgents = policies.map(({ agent }) => agent);

  // One multiset reconciliation for both columns; only the message vocabulary
  // differs ("unknown" model profile vs "unexpected" agent policy).
  const reconcile = (
    expected: readonly string[],
    actual: readonly string[],
    label: string,
    extraWord: string,
  ): string[] => [
    ...expected.flatMap((id) => {
      const count = actual.filter((candidate) => candidate === id).length;
      return [
        ...(count === 0 ? [`missing ${label}: ${id}`] : []),
        ...(count > 1 ? [`duplicate ${label}: ${id}`] : []),
      ];
    }),
    ...actual.filter((id) => !expected.includes(id)).map((id) => `${extraWord} ${label}: ${id}`),
  ];

  const errors: string[] = [
    ...reconcile(LLM_PROFILE_IDS, profileIds, "model profile", "unknown"),
    ...reconcile(expectedAgents, policyAgents, "agent policy", "unexpected"),
  ];
  for (const policy of policies) {
    if (!profileIds.includes(policy.profile)) {
      errors.push(`agent policy '${policy.agent}' references missing model profile: ${policy.profile}`);
    }
  }

  return errors.length === 0 ? valid() : invalid(errors);
}

/**
 * The model-bearing frontmatter of one Agent, parsed into a SELF-CONSISTENT
 * value: `model` is always the Claude Code model of `modelProfile`. The two
 * fields name the same catalog entry from two directions, so a value where
 * they disagree describes no real Agent — `parseAgentFrontmatter` refuses it
 * rather than returning it for a later caller to notice.
 */
export type AgentFrontmatter = Readonly<{
  name: string;
  modelProfile: LlmProfileId;
  model: ClaudeCodeModel;
}>;

/**
 * Parse the model-bearing subset of YAML frontmatter after a shell decodes it.
 *
 * The internal `modelProfile` ⇄ `model` agreement is enforced HERE, not by the
 * caller: this is the only producer of `AgentFrontmatter`, so folding the
 * check in is what makes the type's invariant true by construction. It answers
 * a different question from `validateAgentPolicyFrontmatter`, which compares
 * the frontmatter against the policy assigned to that agent NAME — a document
 * can be internally coherent and still name the wrong profile for its agent.
 */
export function parseAgentFrontmatter(raw: unknown): PolicyResult<AgentFrontmatter> {
  if (!isRecord(raw)) {
    return failure({ kind: "invalid-frontmatter", message: "agent frontmatter must be an object" });
  }
  if (typeof raw.name !== "string") {
    return failure({ kind: "invalid-frontmatter", message: "agent frontmatter.name must be a string" });
  }
  const selectedProfile = parseLlmProfileId(raw["model-profile"]);
  if (!selectedProfile.ok) {
    return failure({
      kind: "invalid-frontmatter",
      message: `agent '${raw.name}' has invalid model-profile: ${selectedProfile.error.message}`,
    });
  }
  if (raw.model !== "haiku" && raw.model !== "sonnet" && raw.model !== "opus") {
    return failure({
      kind: "invalid-frontmatter",
      message: `agent '${raw.name}' model must be haiku, sonnet, or opus`,
    });
  }
  const profile = resolveModelProfile(selectedProfile.value);
  if (!profile.ok) return profile;
  if (raw.model !== profile.value.claudeCode.model) {
    return failure({
      kind: "invalid-frontmatter",
      message:
        `agent '${raw.name}' frontmatter is self-contradictory: model-profile ` +
        `'${selectedProfile.value}' binds Claude model '${profile.value.claudeCode.model}', not '${raw.model}'`,
    });
  }
  return success(Object.freeze({
    name: raw.name,
    modelProfile: selectedProfile.value,
    model: raw.model,
  }));
}

/** Fail closed when frontmatter disagrees with either link in the policy catalog. */
export function validateAgentPolicyFrontmatter(raw: unknown): PolicyValidation {
  const parsed = parseAgentFrontmatter(raw);
  if (!parsed.ok) return invalid([parsed.error.message]);

  const policy = resolveAgentPolicy(parsed.value.name);
  if (!policy.ok) return invalid([policy.error.message]);
  const selectedProfile = resolveModelProfile(policy.value.profile);
  if (!selectedProfile.ok) return invalid([selectedProfile.error.message]);

  const errors: string[] = [];
  if (parsed.value.modelProfile !== policy.value.profile) {
    errors.push(
      `agent '${parsed.value.name}' model-profile mismatch: frontmatter=${parsed.value.modelProfile}, policy=${policy.value.profile}`,
    );
  }
  if (parsed.value.model !== selectedProfile.value.claudeCode.model) {
    errors.push(
      `agent '${parsed.value.name}' Claude model mismatch: frontmatter=${parsed.value.model}, policy=${selectedProfile.value.claudeCode.model}`,
    );
  }
  return errors.length === 0 ? valid() : invalid(errors);
}
