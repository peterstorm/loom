/**
 * Rule loader — reads JSON rule files from default and project directories,
 * handles merge semantics (project overrides default), tier filtering, and
 * fail-closed safety validation.
 *
 * Zero external dependencies.
 */

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { type RegexRule, type Rule, type Tier, type RuleSource, isRegexRule } from "./types";
import { analyzeRegex } from "./safety";
import { parseExcludePatternListOrThrow, type ExcludePattern } from "./exclude-pattern";
import { createProgrammaticRules, projectLintContext, type ProjectLintContext } from "./programmatic/index";
import { EMPTY_CONFIG, parseProjectConfig, projectRootOf, type ProgrammaticConfig } from "./programmatic/config";
import { EMPTY_CORPUS, type AuthoritativeCorpus, type CloneCorpus } from "./clones/clone-detection";
import { authoritativeCorpus, cacheAssistedCorpus, defaultCacheFile, type CorpusSource } from "./clones/project-corpus";
import { isDeclarativeRuleFile } from "./rule-sources";
import { projectReferenceIndex } from "./doc-references/project-snapshot";
import { EMPTY_REFERENCE_INDEX } from "./doc-references/reference-index";

// --- Public API ---

export interface LoadOptions {
  readonly includeProgrammatic?: boolean;
}

/**
 * Loads and merges rules from default and project directories.
 *
 * - defaultDir MUST exist (throws if missing — installation error)
 * - projectDir may be null or non-existent (gracefully skipped)
 * - Project rules override defaults by name
 * - Project rules with enabled: false disable that rule entirely
 * - tier "immediate" returns regex rules plus the programmatic rules whose own
 *   tier is "immediate"
 * - tier "full" returns all Rule[]
 * - Throws on malformed JSON (fail-closed)
 * - Throws on unsafe regex patterns (fail-closed via safety.ts)
 */
export function loadRules(
  defaultDir: string,
  projectDir: string | null,
  tier: Tier,
  options?: LoadOptions
): readonly Rule[] {
  // Validate defaultDir exists (installation error if missing)
  if (!existsSync(defaultDir)) {
    throw new Error(
      `Default rules directory not found: ${defaultDir} — this is an installation error`
    );
  }

  // Load default rules
  const defaultRules = loadRulesFromDir(defaultDir, "default");

  // Project policy is optional only when genuinely absent. Access/path
  // failures must surface rather than silently disabling local rules.
  const projectRules = projectDir === null
    ? []
    : loadRulesFromDir(projectDir, "project", true);

  // Merge: project rules override defaults by name
  const merged = mergeRules(defaultRules, projectRules);

  // Filter out disabled rules
  const enabled = merged.filter((rule) => rule.enabled);

  // Programmatic rules (also subject to project overrides) run in a tier at
  // or after their own: an immediate rule runs in both tiers.
  if (options?.includeProgrammatic !== false) {
    // Load project-local config for programmatic rules, and the root of the
    // project it belongs to — the frame its paths and baseline keys are in.
    // Always create with config — createProgrammaticRules handles defaults via ??.
    // The executor, not this list's order, decides which rule runs last.
    const programmaticRules = createProgrammaticRules(
      LINT_CONTEXT_OF_TIER[tier](loadProjectConfig(projectDir), projectRootOf(projectDir)),
    );

    const programmaticEnabled = programmaticRules.filter((rule) => {
      // Check if a project rule disabled this programmatic rule by name
      const override = projectRules.find((p) => p.name === rule.name);
      if (override && !override.enabled) return false;
      return rule.enabled;
    });

    return tier === "immediate"
      ? [...enabled.filter(isRegexRule), ...programmaticEnabled.filter((rule) => rule.tier === "immediate")]
      : [...enabled, ...programmaticEnabled];
  }

  return tier === "immediate" ? enabled.filter(isRegexRule) : enabled;
}

/**
 * One project's lint context, its corpus made by `corpusOf`. Nothing is walked
 * here: the corpus and the reference index build themselves on first use. A
 * rules directory in neither layout has no known project root (null), so there
 * is no project to search: the corpus and the index are the empty ones.
 */
function lintContext<Corpus extends CloneCorpus>(
  config: ProgrammaticConfig,
  projectRoot: string | null,
  corpusOf: (source: CorpusSource) => Corpus,
): ProjectLintContext<Corpus | AuthoritativeCorpus> {
  return projectLintContext(
    config,
    projectRoot,
    (clone) => projectRoot === null ? EMPTY_CORPUS : corpusOf({ projectRoot, exclusions: config.exclude ?? [], clone }),
    projectRoot === null ? EMPTY_REFERENCE_INDEX : projectReferenceIndex(projectRoot),
  );
}

/**
 * The lint context whose clone corpus fingerprints every file from its bytes:
 * what the full tier, the baseline drift report and `--write-baseline` decide
 * from.
 */
export const authoritativeLintContext = (
  config: ProgrammaticConfig,
  projectRoot: string | null,
): ProjectLintContext<AuthoritativeCorpus> => lintContext(config, projectRoot, authoritativeCorpus);

/**
 * The edit hook's lint context: its corpus keeps a fingerprint cache, so an
 * edit costs one walk. The cache can hide a copy, so nothing that decides is
 * built from this one.
 */
const editLintContext = (config: ProgrammaticConfig, projectRoot: string | null): ProjectLintContext =>
  lintContext(config, projectRoot, (source) => cacheAssistedCorpus(source, defaultCacheFile(source.projectRoot)));

/** The corpus each tier's rules may read: the full tier decides, so only an authoritative one. */
type TierCorpus = Readonly<{ immediate: CloneCorpus; full: AuthoritativeCorpus }>;

const LINT_CONTEXT_OF_TIER: {
  readonly [T in Tier]: (config: ProgrammaticConfig, projectRoot: string | null) => ProjectLintContext<TierCorpus[T]>;
} = { immediate: editLintContext, full: authoritativeLintContext };

/**
 * Reads the project-local linter config from a project rules directory: the
 * shell half of `parseProjectConfig`. Returns EMPTY_CONFIG when the directory
 * is null or holds no `config.json`; throws on an unreadable file, malformed
 * JSON or a config the strict parse refuses (fail-closed — a broken config
 * must never silently become "no config").
 */
export function loadProjectConfig(configDir: string | null): ProgrammaticConfig {
  if (!configDir) return EMPTY_CONFIG;

  const configPath = join(configDir, "config.json");
  let content: string;
  try {
    content = readFileSync(configPath, "utf-8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return EMPTY_CONFIG;
    throw new Error(
      `Cannot read linter config at ${configPath}: ${e instanceof Error ? e.message : String(e)}. Check file permissions.`
    );
  }

  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch (e) {
    throw new Error(
      `Malformed linter config at ${configPath}: ${e instanceof Error ? e.message : String(e)}`
    );
  }

  const parsed = parseProjectConfig(json, configPath);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

// --- Internal Functions ---

/**
 * Reads all *.json files from a directory and parses them into Rule objects.
 * Skips `config.json` which is reserved for programmatic rule configuration.
 * Throws on malformed JSON or invalid rule structure (fail-closed).
 */
function loadRulesFromDir(dir: string, source: RuleSource, absentIsEmpty = false): Rule[] {
  let entries: readonly string[];
  try {
    entries = readdirSync(dir);
  } catch (error) {
    if (absentIsEmpty && (error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const files = entries.filter(isDeclarativeRuleFile);
  const rules: Rule[] = [];

  for (const file of files) {
    const filePath = join(dir, file);
    rules.push(parseRuleFile(readFileSync(filePath, "utf-8"), filePath, source));
  }

  return rules;
}

/**
 * One rule file's text as the Rule it declares: the fail-closed parse every
 * lint run applies, and the one an executable-model plan's rule files are held to.
 * Throws, naming `filePath`, on malformed JSON, invalid structure or an unsafe pattern.
 */
export function parseRuleFile(content: string, filePath: string, source: RuleSource): Rule {
  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch (e) {
    throw new Error(
      `Malformed JSON in rule file ${filePath}: ${e instanceof Error ? e.message : String(e)}`
    );
  }
  return parseRuleJson(json, filePath, source);
}

/**
 * Parses and validates a JSON object into a Rule.
 * Applies regex safety analysis for regex rules.
 * Throws on invalid structure or unsafe patterns (fail-closed).
 */
function parseRuleJson(json: unknown, filePath: string, source: RuleSource): Rule {
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    throw new Error(`Rule file ${filePath}: expected a JSON object`);
  }

  const obj = json as Record<string, unknown>;

  // Validate required fields
  validateRequiredString(obj, "kind", filePath);
  validateRequiredString(obj, "name", filePath);
  validateRequiredString(obj, "description", filePath);
  validateRequiredString(obj, "fixHint", filePath);
  validateRequiredArray(obj, "extensions", filePath);

  if (typeof obj.enabled !== "boolean") {
    throw new Error(`Rule file ${filePath}: 'enabled' must be a boolean`);
  }

  const kind = obj.kind as string;
  const name = obj.name as string;
  const description = obj.description as string;
  const extensions = obj.extensions as string[];
  const fixHint = obj.fixHint as string;
  const enabled = obj.enabled as boolean;

  // Validate extensions are all strings
  for (const ext of extensions) {
    if (typeof ext !== "string") {
      throw new Error(`Rule file ${filePath}: all extensions must be strings`);
    }
  }

  if (kind === "regex") {
    return parseRegexRule(obj, filePath, source, {
      name,
      description,
      extensions,
      fixHint,
      enabled,
    });
  }

  if (kind === "programmatic") {
    // Programmatic rules loaded from JSON won't have handlers —
    // they need to be loaded differently. For now, throw as unsupported from JSON.
    throw new Error(
      `Rule file ${filePath}: programmatic rules cannot be defined in JSON`
    );
  }

  throw new Error(`Rule file ${filePath}: unknown rule kind '${kind}'`);
}

/**
 * Parses and validates a regex rule, including ReDoS safety analysis.
 */
function parseRegexRule(
  obj: Record<string, unknown>,
  filePath: string,
  source: RuleSource,
  base: {
    name: string;
    description: string;
    extensions: readonly string[];
    fixHint: string;
    enabled: boolean;
  }
): RegexRule {
  if (typeof obj.pattern !== "string") {
    throw new Error(`Rule file ${filePath}: regex rule must have a 'pattern' string`);
  }

  const pattern = obj.pattern as string;

  // Fail-closed: flags must be a string when present
  if (obj.flags !== undefined && typeof obj.flags !== "string") {
    throw new Error(
      `Rule '${base.name}' in ${filePath}: 'flags' must be a string (e.g. "gi") when provided`
    );
  }
  const flags = typeof obj.flags === "string" ? obj.flags : "";

  const excludePatterns = parseExcludePatterns(obj.excludePatterns, `Rule '${base.name}' in ${filePath}`);

  // Safety check — fail-closed on unsafe patterns
  const safety = analyzeRegex(pattern, flags);
  if (!safety.safe) {
    throw new Error(
      `Rule file ${filePath}: unsafe regex pattern for rule '${base.name}': ${safety.reason}`
    );
  }

  return {
    kind: "regex",
    name: base.name,
    description: base.description,
    extensions: base.extensions,
    pattern,
    flags,
    fixHint: base.fixHint,
    enabled: base.enabled,
    source,
    ...(excludePatterns ? { excludePatterns } : {}),
  };
}

/**
 * A regex rule's optional `excludePatterns`, each entry parsed into the form
 * the matcher reads. Throws, naming the rule and the entry, on anything that is
 * not a list of patterns (fail-closed): an entry that would not mean what its
 * author wrote must not load as an exclusion the author believes in.
 */
function parseExcludePatterns(raw: unknown, where: string): readonly ExcludePattern[] | undefined {
  if (raw === undefined) return undefined;
  if (!isStringList(raw)) throw new Error(`${where}: 'excludePatterns' must be an array of strings`);
  return parseExcludePatternListOrThrow(raw, "excludePatterns", where);
}

const isStringList = (raw: unknown): raw is readonly string[] =>
  Array.isArray(raw) && raw.every((entry: unknown) => typeof entry === "string");

/**
 * Merges default and project rules. Project rules with the same name
 * as a default rule replace the default entirely.
 */
function mergeRules(defaults: Rule[], projectRules: Rule[]): Rule[] {
  // Build a map of project rules by name for O(1) lookup
  const projectByName = new Map<string, Rule>();
  for (const rule of projectRules) {
    projectByName.set(rule.name, rule);
  }

  // Replace defaults that have project overrides
  const merged: Rule[] = defaults.map((defaultRule) => {
    const override = projectByName.get(defaultRule.name);
    return override ?? defaultRule;
  });

  // Add project rules that are NEW (not overriding a default)
  for (const rule of projectRules) {
    const isOverride = defaults.some((d) => d.name === rule.name);
    if (!isOverride) {
      merged.push(rule);
    }
  }

  return merged;
}

// --- Validation Helpers ---

function validateRequiredString(
  obj: Record<string, unknown>,
  field: string,
  filePath: string
): void {
  if (typeof obj[field] !== "string" || (obj[field] as string).trim().length === 0) {
    throw new Error(`Rule file ${filePath}: '${field}' must be a non-empty string`);
  }
}

function validateRequiredArray(
  obj: Record<string, unknown>,
  field: string,
  filePath: string
): void {
  if (!Array.isArray(obj[field])) {
    throw new Error(`Rule file ${filePath}: '${field}' must be an array`);
  }
}
