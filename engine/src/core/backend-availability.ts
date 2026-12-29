/**
 * Which backends a `firstAvailable` routing target may use, as the shell
 * observed them (functional core: no I/O, no clock).
 *
 * Four facts decide it beside what each served provider serves
 * (`core/served-model.ts`): whether Pi holds a saved login for a provider, the
 * outages the subagent launcher recorded for it, what the operator chose
 * for this session with `/backends` (`core/session-backends.ts`), and what the
 * machine has for a run on a CLI backend (judged in `core/cli-machine.ts`). The launcher
 * reads the same facts from the same places, so Loom and the launcher pick the
 * same backend. This module parses the launcher's outage file, which is wire data. Only the
 * launcher writes it, also for a child that Loom started itself (ADR-0211).
 */

import { modelName, type ModelRef } from "./model-reference";
import type { DomainResult } from "./orchestration-contract/identity";
import { NO_SESSION_BACKENDS, type SessionBackends } from "./session-backends";

/** Why a backend is being skipped, and the instant (epoch milliseconds) it is tried again. */
export type BackendOutage = Readonly<{ reason: string; until: number }>;

/** What the machine has for a run on a CLI backend. */
export type CliMachine = Readonly<{
  node: boolean;
  bun: boolean;
  /** The files and folders of the operator's own that `agy` would run with, or why nobody could look. */
  agyCustomizations: DomainResult<readonly string[], string>;
}>;

/** What the shell observed about backends. A provider missing from `logins` was not checked, and is not used. */
export type BackendObservation = Readonly<{
  logins: Readonly<Record<string, boolean>>;
  /** By provider, or by the model's full name for an outage of that model alone. */
  outages: Readonly<Record<string, BackendOutage>>;
  session: SessionBackends;
  machine: CliMachine;
}>;

/** What is known of a machine nobody looked at: no program was found there. */
export const NO_CLI_MACHINE: CliMachine = Object.freeze({ node: false, bun: false, agyCustomizations: Object.freeze({ ok: false, error: "nobody looked" }) });

/** Nothing observed: no login proven, no outage known, no session choice, no program found. */
export const NO_BACKEND_OBSERVATION: BackendObservation = Object.freeze({
  logins: Object.freeze({}),
  outages: Object.freeze({}),
  session: NO_SESSION_BACKENDS,
  machine: NO_CLI_MACHINE,
});

/** The outage that keeps `model` from taking work, its provider's or its own; undefined when there is none. */
export const outageOf = (outages: Readonly<Record<string, BackendOutage>>, model: ModelRef): BackendOutage | undefined =>
  [model.provider, modelName(model)].filter((key) => Object.hasOwn(outages, key)).map((key) => outages[key])[0];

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
  return Object.freeze(Object.fromEntries(Object.entries(file.outages).flatMap(([backend, value]) => {
    const outage = parseOutage(value, now);
    return backend === "" || outage === null ? [] : [[backend, outage]];
  })));
}
