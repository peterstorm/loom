/**
 * Imperative shell for `core/backend-availability.ts`: reads whether Pi holds a
 * saved login for each provider a `firstAvailable` list may use, the outages
 * the subagent launcher recorded, and the session's `/backends` choice.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  parseBackendOutages,
  parseSessionBackends,
  SESSION_BACKENDS_VARIABLE,
  type BackendObservation,
} from "../core/backend-availability";
import { readSavedLogin } from "./route-endpoint";

/** The launcher's outage file, under the Pi agent directory. */
export const backendOutagePath = (agentDir: string): string => join(agentDir, "cache", "backend-outages.json");

/** Whether `provider` has a saved login. A file that cannot be read or parsed proves none. */
export function hasSavedLogin(agentDir: string, provider: string, env: Readonly<Record<string, string | undefined>>): boolean {
  const login = readSavedLogin(agentDir, provider, env);
  return login.ok && login.saved;
}

/** The outage file's text, or null when it is absent or cannot be read. */
function readOutageFile(agentDir: string): string | null {
  try {
    return readFileSync(backendOutagePath(agentDir), "utf-8");
  } catch {
    // Unreadable is the same answer as unparsable: no outage is known.
    return null;
  }
}

/** Observe the backends of `providers` at `now`. */
export function observeBackends(
  providers: readonly string[],
  agentDir: string,
  env: Readonly<Record<string, string | undefined>>,
  now: number = Date.now(),
): BackendObservation {
  return Object.freeze({
    logins: Object.freeze(Object.fromEntries(providers.map((provider) => [provider, hasSavedLogin(agentDir, provider, env)]))),
    outages: parseBackendOutages(readOutageFile(agentDir), now),
    session: parseSessionBackends(env[SESSION_BACKENDS_VARIABLE]),
  });
}
