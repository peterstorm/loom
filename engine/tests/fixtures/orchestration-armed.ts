/**
 * Arm the guards that resolve the TaskGraph path once at import
 * (`TASK_GRAPH_PATH`, e.g. `validate-agent-skill`): a per-test
 * `LOOM_STATE_PATH` cannot reach them, so the import-time path must exist
 * while they run.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { TASK_GRAPH_PATH } from "../../src/config";
import type { HookHandler } from "../../src/types";

/** `handler` run while a TaskGraph exists, so a guard armed by orchestration is armed. */
export const whileOrchestrating = (handler: HookHandler): HookHandler => async (stdin, args) => {
  const created = !existsSync(TASK_GRAPH_PATH);
  if (created) {
    mkdirSync(dirname(TASK_GRAPH_PATH), { recursive: true });
    writeFileSync(TASK_GRAPH_PATH, "{}");
  }
  try {
    return await handler(stdin, args);
  } finally {
    if (created) rmSync(TASK_GRAPH_PATH, { force: true });
  }
};
