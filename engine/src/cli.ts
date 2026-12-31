#!/usr/bin/env bun
/**
 * Single CLI entry point for all loom hooks and helpers, and the engine
 * launcher (ADR-0115). All bash shims call:
 * `bun --cwd=/ cli.ts <hook-type> <handler-name> [extra-args...]`, and name the
 * session's directory, which is entered first (`session-directory.ts`, ADR-0229).
 *
 * Before any other engine module loads, the launcher picks the engine this
 * invocation runs: a TaskGraph pinned to revision R runs the copy of the
 * Loom package the engine store holds for R, so a pull in the plugin
 * checkout reaches only new orchestrations and those that adopt. Then it
 * loads that engine's routed CLI (`cli-main.ts`), in this process, so stdin,
 * argv and the exit code are that engine's.
 *
 * Never a third engine: Pi, a store unnamed or switched off, an adoption, no
 * graph and no pin run this package's own `cli-main.ts`; a pinned graph with
 * no copy runs it too, and says so; so does a fault while choosing, named on
 * stderr; a copy that cannot be loaded is named on stderr and this package's
 * engine runs. In every case the State File's write boundary still refuses a
 * graph pinned to another revision.
 */

import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ENGINE_LAUNCHER_ROOT_VARIABLE, cliMainModule, launchNotice, resolveEngineLaunch } from "./engine-launch";
import { enterSessionDirectory } from "./session-directory";

const session = enterSessionDirectory(process.env, (directory) => process.chdir(directory));
if (session.kind === "refused") {
  // Never on from `/`: the engine would judge by another directory's TaskGraph.
  process.stderr.write(`[loom] the session's directory ${JSON.stringify(session.directory)} cannot be entered: ${session.cause}\n`);
  process.exit(1);
}

const OWN_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const launch = resolveEngineLaunch({ env: process.env, cwd: () => process.cwd(), ownRoot: OWN_ROOT, args: process.argv.slice(2) });
// The engine that runs prints its adoption command against the package this invocation entered.
process.env[ENGINE_LAUNCHER_ROOT_VARIABLE] = OWN_ROOT;

const notice = launchNotice(launch);
if (notice !== null) process.stderr.write(`${notice}\n`);

if (launch.kind === "materialized") {
  try {
    await import(cliMainModule(launch.root));
  } catch (error) {
    process.stderr.write(
      `[loom] the materialized engine ${launch.revision} at ${launch.root} could not be loaded ` +
      `(${error instanceof Error ? error.message : String(error)}); running the plugin checkout instead.\n`,
    );
    await import("./cli-main");
  }
} else {
  await import("./cli-main");
}
