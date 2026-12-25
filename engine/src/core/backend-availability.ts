/**
 * Which backends a `firstAvailable` routing target may use, as the shell
 * observed them (functional core: no I/O, no clock).
 *
 * Three facts decide it beside what each served provider serves
 * (`core/served-model.ts`): whether Pi holds a saved login for a provider, the
 * outages the subagent launcher recorded for it, and what the operator chose
 * for this session with `/backends`. The launcher reads the same facts from the
 * same places, so Loom and the launcher pick the same backend. This module
 * parses the two that are wire data: the launcher's outage file and its
 * session variable.
 */

/** Why a provider is being skipped, and the instant (epoch milliseconds) it is tried again. */
export type BackendOutage = Readonly<{ reason: string; until: number }>;

/**
 * The operator's choice for this session, by the names a `firstAvailable` list
 * uses: the entry to try first, and the entries not to try at all.
 */
export type SessionBackends = Readonly<{ first: string | null; off: readonly string[] }>;

/** What the shell observed about backends. A provider missing from `logins` was not checked, and is not used. */
export type BackendObservation = Readonly<{
  logins: Readonly<Record<string, boolean>>;
  outages: Readonly<Record<string, BackendOutage>>;
  session: SessionBackends;
}>;

/** No choice made this session: every list is tried in its written order. */
export const NO_SESSION_BACKENDS: SessionBackends = Object.freeze({ first: null, off: Object.freeze([]) });

/** Nothing observed: no login proven, no outage known, no session choice. */
export const NO_BACKEND_OBSERVATION: BackendObservation = Object.freeze({
  logins: Object.freeze({}),
  outages: Object.freeze({}),
  session: NO_SESSION_BACKENDS,
});

/** The environment variable the launcher's `/backends` command keeps the session's choice in. */
export const SESSION_BACKENDS_VARIABLE = "PI_BACKENDS_SESSION";

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isName = (value: unknown): value is string => typeof value === "string" && value !== "";

/** `raw` as a JSON object with exactly `keys`, or null. */
const exactRecord = (raw: unknown, keys: readonly string[]): Readonly<Record<string, unknown>> | null =>
  isRecord(raw) && Object.keys(raw).length === keys.length && keys.every((key) => Object.hasOwn(raw, key)) ? raw : null;

const parsedJson = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

/** The session's choice from {@link SESSION_BACKENDS_VARIABLE}. Unset, or not what the launcher writes, is no choice. */
export function parseSessionBackends(raw: string | undefined): SessionBackends {
  const choice = raw === undefined ? null : exactRecord(parsedJson(raw), ["first", "off"]);
  if (choice === null || !(choice.first === null || isName(choice.first)) || !Array.isArray(choice.off)) return NO_SESSION_BACKENDS;
  const off: readonly unknown[] = choice.off;
  return off.every(isName) ? Object.freeze({ first: choice.first, off: Object.freeze([...off]) }) : NO_SESSION_BACKENDS;
}

/** The furthest end of an outage that is believed. The longest known quota window is a week; a later end is a wrong clock or unit. */
export const MAX_OUTAGE_MS = 8 * 24 * 60 * 60_000;

/** One recorded outage that is in force at `now`; null for one that has ended, and for anything else. */
function parseOutage(raw: unknown, now: number): BackendOutage | null {
  const outage = exactRecord(raw, ["reason", "until"]);
  if (outage === null || !isName(outage.reason) || typeof outage.until !== "number") return null;
  return outage.until > now && outage.until <= now + MAX_OUTAGE_MS ? Object.freeze({ reason: outage.reason, until: outage.until }) : null;
}

/**
 * The outages still in force at `now` from the launcher's outage file. The
 * file only saves a launch that would fail, so what does not parse is no
 * outage: the worst case is trying a backend that is still down. Each entry
 * counts by itself, so a bad one never hides the outage of another backend.
 */
export function parseBackendOutages(raw: string | null, now: number): Readonly<Record<string, BackendOutage>> {
  const file = raw === null ? null : exactRecord(parsedJson(raw), ["schemaVersion", "outages"]);
  if (file === null || file.schemaVersion !== 1 || !isRecord(file.outages)) return Object.freeze({});
  return Object.freeze(Object.fromEntries(Object.entries(file.outages).flatMap(([provider, value]) => {
    const outage = parseOutage(value, now);
    return provider === "" || outage === null ? [] : [[provider, outage]];
  })));
}
