import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** What a stand-in for a writing CLI program does, in words that belong to neither program, and what goes wrong with it. */
export type FakeCall = (
  | Readonly<{ does: "run" | "daemon"; command: string }>
  | Readonly<{ does: "write"; path: string; content: string }>
  | Readonly<{ does: "edit"; path: string; from: string; to: string }>
  /** Only `agy`'s, through the server its plugin brings. */
  | Readonly<{ does: "search"; pattern: string }>
  /** Through the server the run brings for it. */
  | Readonly<{ does: "ask"; questions: unknown }>
  /** Only `claude`'s: says this and would end there. What follows it does only when it is held. */
  | Readonly<{ does: "end"; says: string }>
) & Readonly<{
  /** `unasked`: runs it without a hook, as when a hook cannot start. `untold`: does not say how it ended. `mistold`: the hook hears of another end. `dies`: ends itself after it. `limited`: the provider gives it no more after it. `limited unheard`: and then the process that judges it dies. */
  wrong?: "unasked" | "untold" | "mistold" | "dies" | "limited" | "limited unheard";
}>;

/** Source of `callServer`, with which both stand-ins call a tool of a server they were given. */
export const SERVER_CLIENT = `const callServer = ({ command, args }, name, given) => new Promise((resolve) => {
  const server = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
  let said = "";
  server.stdout.on("data", (chunk) => {
    said += chunk;
    const answer = said.split("\\n").slice(0, -1).map((line) => JSON.parse(line)).find(({ id }) => id === 2);
    if (answer) { server.kill(); resolve({ text: answer.result.content[0].text, isError: answer.result.isError === true }); }
  });
  for (const message of [{ id: 1, method: "initialize", params: {} }, { id: 2, method: "tools/call", params: { name, arguments: given } }]) server.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
});`;

/** Write `script` as the program `name` into `dir`, to be put on the PATH. */
export function writeFakeProgram(dir: string, name: string, script: string): void {
  const path = join(dir, name);
  writeFileSync(`${path}.mjs`, script);
  writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${path}.mjs" "$@"\n`);
  chmodSync(path, 0o755);
}
