/** Looks at what this machine has for a run on a CLI backend (imperative shell for `core/cli-machine.ts`). */

import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { CliMachine } from "../core/backend-availability";
import { failure, success } from "../core/orchestration-contract/identity";
import { programPath } from "./cli-login";
import { describeCause } from "./describe-cause";
import { lstatOrNull } from "./path-presence";

/**
 * Where `agy` looks for customizations of the operator's own: an empty folder or file is none.
 * `~/.gemini/GEMINI.md` is left out: an agent with `inheritCustomizations: false`, as all of Loom's
 * are, was measured not to be given it (ADR-0183). None of the others was measured.
 */
const GLOBAL_AGY_ENTRIES = Object.freeze([
  { path: ".gemini/config/hooks.json", kind: "file" },
  { path: ".gemini/config/plugins", kind: "folder" },
  { path: ".gemini/config/mcp_config.json", kind: "file" },
  { path: ".gemini/config/plugins.json", kind: "file" },
  { path: ".gemini/config/rules", kind: "folder" },
  { path: ".gemini/config/rules.json", kind: "file" },
  { path: ".gemini/config/skills", kind: "folder" },
  { path: ".gemini/config/skills.json", kind: "file" },
  { path: ".gemini/config/agents", kind: "folder" },
  { path: ".gemini/config/agents.json", kind: "file" },
  { path: ".gemini/config/workflows", kind: "folder" },
  { path: ".gemini/config/workflows.json", kind: "file" },
  { path: ".gemini/AGENTS.md", kind: "file" },
  { path: ".agents/skills", kind: "folder" },
  { path: ".gemini/skills", kind: "folder" },
  { path: ".gemini/antigravity-cli/skills", kind: "folder" },
] as const);

/** Whether an entry holds anything. One that is not what it should be, such as a link, counts as holding something. */
function holdsAnything(path: string, kind: "file" | "folder"): boolean {
  const stat = lstatOrNull(path);
  return stat !== null && (kind === "folder" ? !stat.isDirectory() || readdirSync(path).length > 0 : !stat.isFile() || stat.size > 0);
}

/** Which global customizations of the operator's own `agy` would run or read. */
export function observeAgyCustomizations(env: NodeJS.ProcessEnv): CliMachine["agyCustomizations"] {
  const root = resolve(env.HOME === undefined || env.HOME === "" ? homedir() : env.HOME);
  try {
    return success(Object.freeze(GLOBAL_AGY_ENTRIES.filter(({ path, kind }) => holdsAnything(resolve(root, path), kind)).map(({ path }) => path)));
  } catch (cause) {
    return failure(describeCause(cause));
  }
}

export const observeCliMachine = (env: NodeJS.ProcessEnv): CliMachine => Object.freeze({
  node: programPath("node", env) !== null,
  bun: programPath("bun", env) !== null,
  agyCustomizations: observeAgyCustomizations(env),
});
