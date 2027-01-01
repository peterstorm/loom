#!/usr/bin/env bun
/**
 * Antigravity CLI (`agy`) hook CLI entrypoint (ADR-0233).
 *
 * Invoked by `hooks/scripts/agy-hook.sh`:
 *   bun --cwd=/ <LOOM_ROOT>/engine/src/agy-hook.ts <event>
 *
 * Reads stdin and enters the payload's workspace/worktree `cwd` BEFORE
 * dynamically importing `./agy/dispatch` so `config.ts`'s import-time
 * `TASK_GRAPH_PATH` resolves in the session workspace rather than `/` or the
 * plugin directory. Always writes one strict camelCase JSON object on stdout
 * and exits 0; fails closed on `pre-tool-use` and `pre-invocation` faults.
 */

import { isAbsolute } from "node:path";
import { CALL_END } from "./orchestration/call-end";
import { workInSessionDirectory } from "./session-directory";
import { exitAfterFlush } from "./utils/exit-after-flush";
import { assertAnchoredFilesystemPlatformSupported } from "./utils/no-follow-fs";

const MAX_STDIN_BYTES = 4_194_304;
const eventArg = process.argv[2];

function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    process.stdin.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_STDIN_BYTES) {
        chunks.length = 0;
        process.stdin.destroy();
        reject(new Error(`agy hook stdin exceeds ${MAX_STDIN_BYTES} byte limit`));
      } else {
        chunks.push(chunk);
      }
    });
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

/** Extract `cwd` or `workspacePaths[0]` from raw stdin before importing `config.ts`. */
function extractPayloadCwd(stdin: string): string | null {
  try {
    const parsed: unknown = JSON.parse(stdin);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.cwd === "string" && record.cwd !== "") return record.cwd;
    if (Array.isArray(record.workspacePaths) && typeof record.workspacePaths[0] === "string" && record.workspacePaths[0] !== "") {
      return record.workspacePaths[0];
    }
    return null;
  } catch {
    // unread-failure: full payload parser below reports malformed JSON fail-closed
    return null;
  }
}

function failClosedFallback(event: string | undefined, message: string): Readonly<Record<string, unknown>> {
  if (event === "pre-tool-use") {
    return { decision: "deny", reason: `BLOCKED: Loom agy PreToolUse hook failed closed: ${message}` };
  }
  if (event === "pre-invocation") {
    return {
      injectSteps: [{ errorMessage: { userMessage: `BLOCKED: Loom agy PreInvocation hook failed closed: ${message}` } }],
      terminationBehavior: "terminate",
    };
  }
  return {};
}

async function main(): Promise<void> {
  assertAnchoredFilesystemPlatformSupported();
  const stdin = await readStdin();
  const payloadCwd = extractPayloadCwd(stdin);
  if (payloadCwd !== null && isAbsolute(payloadCwd)) {
    try {
      process.chdir(payloadCwd);
    } catch (error) {
      const msg = `Loom agy hook cannot enter workspace ${payloadCwd}: ${error instanceof Error ? error.message : String(error)}`;
      process.stderr.write(`loom agy-hook: ${msg}\n`);
      process.stdout.write(`${JSON.stringify(failClosedFallback(eventArg, msg))}\n`);
      exitAfterFlush(0);
      return;
    }
  } else {
    workInSessionDirectory(1);
    if (payloadCwd !== null) {
      try {
        process.chdir(payloadCwd);
      } catch (error) {
        const msg = `Loom agy hook cannot enter relative workspace ${payloadCwd}: ${error instanceof Error ? error.message : String(error)}`;
        process.stderr.write(`loom agy-hook: ${msg}\n`);
        process.stdout.write(`${JSON.stringify(failClosedFallback(eventArg, msg))}\n`);
        exitAfterFlush(0);
        return;
      }
    }
  }
  delete process.env.LOOM_SESSION_DIRECTORY;

  const { dispatchAgyHook, parseAgyHookEvent } = await import("./agy/dispatch");
  const event = parseAgyHookEvent(eventArg);
  if (event === null) {
    process.stderr.write(`loom agy-hook: unknown event ${JSON.stringify(eventArg)}\n`);
    process.stdout.write("{}\n");
    exitAfterFlush(0);
    return;
  }
  const response = await dispatchAgyHook(event, stdin);
  process.stdout.write(`${JSON.stringify(response)}\n`);
  exitAfterFlush(0);
}

CALL_END.obeySignals();
main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`loom agy-hook error (${eventArg ?? "unknown"}): ${message}\n`);
  process.stdout.write(`${JSON.stringify(failClosedFallback(eventArg, message))}\n`);
  exitAfterFlush(0);
});
