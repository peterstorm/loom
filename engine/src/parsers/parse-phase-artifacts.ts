/**
 * The files a Claude phase agent wrote, from its transcript's Write calls.
 * Which of them is a phase artifact is `core/phase-artifact-paths`' decision,
 * for both harnesses.
 */

import { parseJsonl, getContentBlocks } from "./types";

/** Every Write call's target, in transcript order. */
export function parseWrittenPaths(content: string): readonly string[] {
  return [...parseJsonl(content)]
    .flatMap((line) => getContentBlocks(line))
    .flatMap((block) => {
      if (block.type !== "tool_use" || block.name !== "Write") return [];
      const path = block.input?.file_path ?? block.input?.filePath;
      return typeof path === "string" ? [path] : [];
    });
}
