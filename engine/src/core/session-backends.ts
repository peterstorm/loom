/**
 * What the operator chose for this session with the launcher's `/backends`
 * command: which backends its subagents try, by kind of work and by Agent
 * (functional core: no I/O).
 *
 * The launcher writes the choice to a session variable, and both programs that
 * decide a child's route read it from there, so they choose from one list
 * (ADR-0190). A choice layers on the list the routing config gives a child: the
 * one for its Agent on the one for its kind of work, on the one for everything.
 */

import { isWorkKind, type WorkKind } from "./model-profiles";
import { isRoutedPiThinkingLevel, type ModelRef, type RoutedPiThinkingLevel } from "./model-reference";

/** One backend the operator chose: an entry by the name the routing config gives it, or an exact model. */
export type ChosenBackend =
  | Readonly<{ kind: "named"; name: string }>
  | Readonly<{ kind: "model"; ref: ModelRef; thinking: RoutedPiThinkingLevel }>;

/** The backends chosen for one row, in the order tried: before the ones below them, or instead of them. */
export type BackendPick = Readonly<{ only: boolean; backends: readonly [ChosenBackend, ...ChosenBackend[]] }>;

export type SessionBackends = Readonly<{
  /** Entries no child may use, by name. */
  off: readonly string[];
  everything: BackendPick | null;
  work: Readonly<Partial<Record<WorkKind, BackendPick>>>;
  agents: Readonly<Record<string, BackendPick>>;
}>;

/** No choice made this session: every child follows the routing config. */
export const NO_SESSION_BACKENDS: SessionBackends = Object.freeze({
  off: Object.freeze([]),
  everything: null,
  work: Object.freeze({}),
  agents: Object.freeze({}),
});

/** The environment variable the launcher's `/backends` command keeps the session's choice in. */
export const SESSION_BACKENDS_VARIABLE = "PI_BACKENDS_SESSION";

/** The name an entry is listed, switched off and reported by. */
export const chosenName = (backend: ChosenBackend): string =>
  backend.kind === "named" ? backend.name : `${backend.ref.provider}/${backend.ref.model}`;

/** Whose list is asked for: an Agent by its bare name, and the work it does when it has a kind. */
export type ChoosingChild = Readonly<{ agent: string; work: WorkKind | null }>;

/** The picks that apply to a child, the most specific first. */
export function picksFor({ everything, work, agents }: SessionBackends, child: ChoosingChild): readonly BackendPick[] {
  const byAgent = Object.hasOwn(agents, child.agent) ? agents[child.agent] : undefined;
  const byWork = child.work === null ? undefined : work[child.work];
  return [byAgent, byWork, everything ?? undefined].filter((pick) => pick !== undefined);
}

/** Every backend any row of the session names. */
export const chosenBackends = ({ everything, work, agents }: SessionBackends): readonly ChosenBackend[] =>
  [everything, ...Object.values(work), ...Object.values(agents)].flatMap((pick) => pick?.backends ?? []);

/**
 * The entries `picks` leave of `listed`, in the order tried. Each pick puts its
 * own backends before the entries below it, or in their place when it is an
 * `only`; an entry is tried once, where it comes first.
 */
export function layeredEntries<Entry extends Readonly<{ name: string }>>(
  picks: readonly BackendPick[],
  listed: readonly Entry[],
  entryOf: (backend: ChosenBackend) => Entry,
): readonly Entry[] {
  return picks.reduceRight<readonly Entry[]>((below, { only, backends }) => {
    const chosen = backends.map(entryOf);
    return only ? chosen : [...chosen, ...below.filter(({ name }) => chosen.every((entry) => entry.name !== name))];
  }, listed);
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isName = (value: unknown): value is string => typeof value === "string" && value !== "";

const hasExactly = (record: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean =>
  Object.keys(record).length === keys.length && keys.every((key) => Object.hasOwn(record, key));

const MODEL_REF = /^([^/\s*]+)\/([^/\s*]+)$/;

function parseChosenBackend(raw: unknown): ChosenBackend | null {
  if (isName(raw)) return Object.freeze({ kind: "named", name: raw });
  if (!isRecord(raw) || !hasExactly(raw, ["model", "thinkingLevel"]) || typeof raw.model !== "string") return null;
  const ref = MODEL_REF.exec(raw.model);
  if (ref === null || !isRoutedPiThinkingLevel(raw.thinkingLevel)) return null;
  return Object.freeze({ kind: "model", ref: Object.freeze({ provider: ref[1], model: ref[2] }), thinking: raw.thinkingLevel });
}

/** One row: at least one backend, none twice. */
function parsePick(raw: unknown): BackendPick | null {
  if (!isRecord(raw) || !hasExactly(raw, ["only", "backends"]) || typeof raw.only !== "boolean" || !Array.isArray(raw.backends)) return null;
  const wire: readonly unknown[] = raw.backends;
  const backends = wire.map(parseChosenBackend).filter((backend) => backend !== null);
  const [head, ...rest] = backends;
  if (head === undefined || backends.length !== wire.length || new Set(backends.map(chosenName)).size !== wire.length) return null;
  return Object.freeze({ only: raw.only, backends: Object.freeze([head, ...rest] as const) });
}

/** The rows of one map, or null when a key or a row is not one. */
function parsePicks(raw: unknown, isRow: (key: string) => boolean): Readonly<Record<string, BackendPick>> | null {
  if (!isRecord(raw)) return null;
  const rows = Object.entries(raw).flatMap(([key, value]) => {
    const pick = isRow(key) ? parsePick(value) : null;
    return pick === null ? [] : [[key, pick] as const];
  });
  return rows.length === Object.keys(raw).length ? Object.freeze(Object.fromEntries(rows)) : null;
}

const parsedJson = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

/** The session's choice from {@link SESSION_BACKENDS_VARIABLE}. Unset, or not what the launcher writes, is no choice. */
export function parseSessionBackends(raw: string | undefined): SessionBackends {
  const choice = raw === undefined ? null : parsedJson(raw);
  if (!isRecord(choice) || !hasExactly(choice, ["off", "everything", "work", "agents"]) || !Array.isArray(choice.off)) return NO_SESSION_BACKENDS;
  const off: readonly unknown[] = choice.off;
  const everything = choice.everything === null ? null : parsePick(choice.everything);
  const work = parsePicks(choice.work, isWorkKind);
  const agents = parsePicks(choice.agents, isName);
  const isWhole = off.every(isName) && (everything !== null || choice.everything === null);
  return isWhole && work !== null && agents !== null
    ? Object.freeze({ off: Object.freeze([...off]), everything, work, agents })
    : NO_SESSION_BACKENDS;
}
