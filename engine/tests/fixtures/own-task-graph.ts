/**
 * A test file's own graph, for a gate that looks for one at the path the engine
 * reads once, at import (`TASK_GRAPH_PATH`). Call it in `vi.hoisted`, so it runs
 * before the file's own imports load the engine's configuration:
 *
 *   const graph = await vi.hoisted(async () => (await import("…/own-task-graph")).ownTaskGraph());
 *
 * At the default path, under `engine/`, every file running beside the test
 * would read the graph as its own (loom#484).
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalTempDir } from "./canonical-temp-dir";

/** Write a graph in a temporary directory, name it in `LOOM_STATE_PATH`, and return its path. A file may remove it and write it again. */
export function ownTaskGraph(): string {
  const path = join(canonicalTempDir("loom-own-graph-"), "active_task_graph.json");
  writeFileSync(path, "{}");
  process.env.LOOM_STATE_PATH = path;
  return path;
}
