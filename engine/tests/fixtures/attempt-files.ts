import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** What one implementation attempt leaves on disk by its stop: the files it wrote, and its agent's transcript. */
export function leaveAttemptFiles({ root, session, taskId, files, transcript }: Readonly<{
  root: string;
  session: string;
  taskId: string;
  /** Repository-relative files that exist at stop time. */
  files: readonly string[];
  /** Where the harness keeps this agent's transcript. */
  transcript: string;
}>): void {
  for (const path of files) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), `// ${path}\n`);
  }
  writeFileSync(transcript, [
    { type: "system", subtype: "init", cwd: root, session_id: session, tools: ["Bash"] },
    { type: "user", uuid: "user-1", message: { role: "user", content: `Task ID: ${taskId}` }, parent_tool_use_id: null },
    { type: "assistant", uuid: "assistant-1", message: { role: "assistant", content: [{ type: "text", text: "Implementation complete." }], model: "claude-fixture" }, requestId: "request-1" },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n");
}

/** The repository-relative files among `writes` that exist at stop time. */
export const filesOnDisk = (writes: readonly Readonly<{ path: string; onDisk: boolean }>[]): readonly string[] =>
  writes.flatMap(({ path, onDisk }) => onDisk && !path.startsWith("/") ? [path] : []);
