/**
 * Imperative shell for `core/backend-availability.ts`: reads whether Pi holds a
 * saved login for each provider a `firstAvailable` list may use, the outages
 * the subagent launcher recorded, and the session's `/backends` choice.
 *
 * A login is proven by a credential `auth.json` stores or a key `models.json`
 * declares. Neither is resolved or sent. A key read from the environment is
 * not a saved login, here or in the launcher.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  parseBackendOutages,
  parseSessionBackends,
  SESSION_BACKENDS_VARIABLE,
  type BackendObservation,
} from "../core/backend-availability";
import { parseConfigValueReference, templateVariables } from "../core/pi-config-value";
import { readStoredCredential } from "./pi-auth-store";
import { readModelsProvider } from "./route-endpoint";

/** The launcher's outage file, under the Pi agent directory. */
export const backendOutagePath = (agentDir: string): string => join(agentDir, "cache", "backend-outages.json");

/** Whether a `models.json` key is saved with it: literal, or the output of its command, but not an environment variable's value. */
function isSavedKey(apiKey: string): boolean {
  const reference = parseConfigValueReference(apiKey);
  return reference.kind === "command" || templateVariables(reference.parts).length === 0;
}

/** Whether Pi holds a saved login for `provider`. A file that cannot be read or parsed proves none. */
export function hasSavedLogin(agentDir: string, provider: string): boolean {
  const stored = readStoredCredential(agentDir, provider);
  if (!stored.ok) return false;
  if (stored.credential !== null) return true;
  const declared = readModelsProvider(agentDir, provider);
  return declared.ok && declared.provider !== null && declared.provider.apiKey !== null && isSavedKey(declared.provider.apiKey);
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
    logins: Object.freeze(Object.fromEntries(providers.map((provider) => [provider, hasSavedLogin(agentDir, provider)]))),
    outages: parseBackendOutages(readOutageFile(agentDir), now),
    session: parseSessionBackends(env[SESSION_BACKENDS_VARIABLE]),
  });
}
