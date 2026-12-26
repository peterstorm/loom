import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** What a stand-in for a writing CLI program does, in words that belong to neither program, and what goes wrong with it. */
export type FakeCall = (
  | Readonly<{ does: "run" | "daemon"; command: string }>
  | Readonly<{ does: "write"; path: string; content: string }>
  | Readonly<{ does: "edit"; path: string; from: string; to: string }>
  /** Only `agy`'s, through the server its plugin brings. */
  | Readonly<{ does: "search"; pattern: string }>
) & Readonly<{
  /** `unasked`: runs it without a hook, as when a hook cannot start. `untold`: does not say how it ended. `mistold`: the hook hears of another end. `dies`: ends itself after it. `limited`: the provider gives it no more after it. `limited unheard`: and then the process that judges it dies. */
  wrong?: "unasked" | "untold" | "mistold" | "dies" | "limited" | "limited unheard";
}>;

/** Write `script` as the program `name` into `dir`, to be put on the PATH. */
export function writeFakeProgram(dir: string, name: string, script: string): void {
  const path = join(dir, name);
  writeFileSync(`${path}.mjs`, script);
  writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${path}.mjs" "$@"\n`);
  chmodSync(path, 0o755);
}
