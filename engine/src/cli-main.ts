/**
 * The routed CLI for all loom hooks and helpers. Every invocation enters
 * through `cli.ts`, the engine launcher (ADR-0115), which loads this module
 * from the pinned graph's materialized engine when one exists, and from the
 * entered package otherwise:
 * `bun --cwd=/ <path>/cli.ts <hook-type> <handler-name> [extra-args...]`.
 *
 * Reads stdin (JSON from Claude Code), dynamic-imports handler, maps HookResult to exit code.
 * The handler runs inside an engine-revision refusal scope; on a harness hook
 * route every refusal it raised, whether it returned or threw, also becomes a
 * note for the orchestrating model (loom#245).
 */

import { BUN_IN_ROOT } from "./core/bun-root-start";
import { exitAfterFlush } from "./utils/exit-after-flush";
import { match } from "ts-pattern";
import { writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { HookResult, HookHandler } from "./types";
import { hookSuccessStdout, nonEmptyMessage } from "./types";
import { resolveInitialState } from "./phase-init";
import { KNOWN_HANDLERS, failureExitCode, piRuntimeHandshakeRequired, routeConsumesStdin } from "./handler-routes";
import { captureLoomRuntimeIdentity, piCliMutationCompatibility } from "./runtime-compatibility";
import { CALL_END } from "./orchestration/call-end";
import { assertAnchoredFilesystemPlatformSupported } from "./utils/no-follow-fs";
import { collectEngineRevisionRefusals, type EngineRevisionRefusal } from "./engine-revision-refusal";
import { noteEngineRevisionRefusals } from "./engine-revision-refusal-notes";

/**
 * Failure polarity for the top-level catch, derived from argv BEFORE
 * anything can throw. The fail-closed routes (any crash must exit 2,
 * blocking) are route metadata in handler-routes.ts — see
 * FAIL_CLOSED_ROUTES. Every other route keeps exit 1.
 */
const FAILURE_EXIT_CODE = failureExitCode(process.argv[2], process.argv[3]);
const PACKAGE_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

// Bound retained inputs before chunk retention/concatenation. Orchestration submit is
// shared by every reviewer protocol, so its raw-capture ceiling is intentionally broader
// than the separate 1 MiB semantic-admission limit applied after durable capture.
// Every hook route keeps a finite 4 MiB ceiling so an oversized or hostile stdin fails
// fast with a clear message instead of accumulating chunks until OOM.
const ORCHESTRATION_STDIN_BYTES = 16_777_216;
const HOOK_STDIN_BYTES = 4_194_304;
const dispositionStart = process.argv.slice(2, 6).join("/") === "helper/orchestration/start/standalone-disposition";
const standaloneStart = process.argv.slice(2, 6).join("/") === "helper/orchestration/start/standalone-review";
const orchestrationSubmit = process.argv.slice(2, 5).join("/") === "helper/orchestration/submit";
const orchestrationInput = dispositionStart || standaloneStart || orchestrationSubmit;
const maximumStdinBytes = orchestrationInput ? ORCHESTRATION_STDIN_BYTES : HOOK_STDIN_BYTES;
// Eagerly buffer stdin before any async work (bun drains piped data during dynamic imports).
// A flags-only route never reads stdin, so it never waits on an inherited open stream.
const stdinPromise: Promise<string> = process.stdin.isTTY ||
    !routeConsumesStdin(process.argv[2], process.argv[3], process.argv.slice(4))
  ? Promise.resolve("")
  : new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      process.stdin.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > maximumStdinBytes) {
          chunks.length = 0;
          // Orchestration routes keep their established message verbatim; hook routes
          // name the finite bound that now replaces unbounded retention.
          reject(new Error(orchestrationInput
            ? "orchestration input exceeds 16777216 byte limit"
            : `stdin exceeds ${HOOK_STDIN_BYTES} byte limit`));
        } else chunks.push(chunk);
      });
      process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
      process.stdin.on("error", reject);
    });
// A stdin error may fire before main() awaits the promise (e.g. during the
// dynamic import) — mark it handled so the crash routes through main's
// await → the top-level catch, not an unhandled-rejection abort.
stdinPromise.catch(() => {});

/** Report a handler's result, then exit with its code once the output has drained (`exitAfterFlush`). */
function resultToExit(result: HookResult): void {
  const code = match(result)
    .with({ kind: "allow" }, { kind: "passthrough" }, { kind: "post-tool-use-context" }, { kind: "pre-tool-use-rewrite" }, (success) => {
      const stdout = hookSuccessStdout(success);
      if (stdout !== null) process.stdout.write(stdout + "\n");
      return 0;
    })
    .with({ kind: "block" }, ({ message }) => {
      process.stderr.write(nonEmptyMessage(message) + "\n");
      return 2;
    })
    .with({ kind: "error" }, ({ message }) => {
      process.stderr.write(nonEmptyMessage(message) + "\n");
      return 1;
    })
    .exhaustive();
  exitAfterFlush(code);
}

function parseInitStateArgs(args: string[]): { skipBrainstorm: boolean; skipClarify: boolean; skipSpecify: boolean; skipPlanAlignment: boolean; skipPlanDesignReview: boolean; specDir: string; output: string } {
  let skipBrainstorm = false, skipClarify = false, skipSpecify = false, skipPlanAlignment = false, skipPlanDesignReview = false;
  let specDir = "", output = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--skip-brainstorm") skipBrainstorm = true;
    else if (args[i] === "--skip-clarify") skipClarify = true;
    else if (args[i] === "--skip-specify") skipSpecify = true;
    else if (args[i] === "--skip-plan-alignment") skipPlanAlignment = true;
    else if (args[i] === "--skip-plan-design-review") skipPlanDesignReview = true;
    else if (args[i] === "--spec-dir" && args[i + 1]) specDir = args[++i];
    else if (args[i] === "--output" && args[i + 1]) output = args[++i];
  }
  if (!specDir || !output) {
    process.stderr.write(`Usage: ${BUN_IN_ROOT} <path>/cli.ts init-state [--skip-brainstorm] [--skip-clarify] [--skip-specify] [--skip-plan-alignment] [--skip-plan-design-review] --spec-dir <dir> --output <path>\n`);
    process.exit(1);
  }
  return { skipBrainstorm, skipClarify, skipSpecify, skipPlanAlignment, skipPlanDesignReview, specDir, output };
}

function enforcePiRuntimeHandshake(
  hookType: string | undefined,
  handlerName: string | undefined,
  extraArgs: readonly string[],
): void {
  // Run before dynamic imports and before every state/run-directory side
  // effect. An old in-memory Pi extension therefore cannot launch a fresh CLI
  // writer whose schema or policy it may be unable to parse.
  if (!piRuntimeHandshakeRequired(hookType, handlerName, extraArgs)) return;
  const compatibility = piCliMutationCompatibility(
    process.env,
    captureLoomRuntimeIdentity(PACKAGE_ROOT),
  );
  if (compatibility.ok) return;
  process.stderr.write(`${compatibility.message}\n`);
  process.exit(FAILURE_EXIT_CODE);
}

function initializeState(args: string[]): never {
  const opts = parseInitStateArgs(args);
  const state = resolveInitialState(
    { skipBrainstorm: opts.skipBrainstorm, skipClarify: opts.skipClarify, skipSpecify: opts.skipSpecify, skipPlanAlignment: opts.skipPlanAlignment, skipPlanDesignReview: opts.skipPlanDesignReview },
    opts.specDir,
  );
  mkdirSync(dirname(opts.output), { recursive: true });
  writeFileSync(opts.output, JSON.stringify(state, null, 2));
  chmodSync(opts.output, 0o444);
  process.exit(0);
}

async function main() {
  assertAnchoredFilesystemPlatformSupported();
  const [hookType, handlerName, ...extraArgs] = process.argv.slice(2);
  enforcePiRuntimeHandshake(hookType, handlerName, extraArgs);

  if (!hookType || !handlerName) {
    if (hookType === "init-state") initializeState(process.argv.slice(3));
    process.stderr.write(`Usage: ${BUN_IN_ROOT} <path>/cli.ts <hook-type> <handler-name> [extra-args...]\n`);
    process.exit(1);
  }

  // Handle init-state even when parsed as hookType
  if (hookType === "init-state") initializeState([handlerName, ...extraArgs]);

  const typeSet = KNOWN_HANDLERS[hookType];
  if (!typeSet) {
    process.stderr.write(`Unknown hook type: ${hookType}\n`);
    process.exit(1);
  }

  if (!typeSet.has(handlerName)) {
    process.stderr.write(`Unknown handler: ${hookType}/${handlerName}\n`);
    process.exit(1);
  }

  // Dynamic import — path constructed from validated hookType/handlerName
  // "helper" CLI arg maps to "helpers" directory
  const dirName = hookType === "helper" ? "helpers" : hookType;
  const modulePath = `./handlers/${dirName}/${handlerName}.ts`;
  const module = await import(modulePath) as { default: HookHandler };

  const stdin = await stdinPromise;
  const { settled, refusals } = await collectEngineRevisionRefusals(() => module.default(stdin, extraArgs));
  if (hookType !== "helper") tellOrchestrator(`${hookType}/${handlerName}`, stdin, refusals);
  if (!settled.ok) throw settled.error;
  resultToExit(settled.value);
}

/**
 * A harness hook the State File refused for its engine revision tells the
 * orchestrator (loom#245), before the hook's own result or crash is reported;
 * a helper's caller already reads the refusal on its stderr. Never throws: a
 * note that could not be kept is named on stderr.
 */
function tellOrchestrator(hook: string, stdin: string, refusals: readonly EngineRevisionRefusal[]): void {
  for (const fault of noteEngineRevisionRefusals(hook, stdin, refusals)) process.stderr.write(`${fault}\n`);
}

// This process is the call's own, so a signal may end it and what it runs (loom#544).
CALL_END.obeySignals();
// The failure exit is the last word: nothing here can throw before it.
main().catch((err) => {
  process.stderr.write(`Hook error: ${err?.message ?? err}\n`);
  exitAfterFlush(FAILURE_EXIT_CODE);
});
