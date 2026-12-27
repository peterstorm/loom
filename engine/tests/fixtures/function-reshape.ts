/** A Function Reshape made the only way there is: through the parser, which alone mints its name. */
import type { ReferenceWaiver } from "../../src/core/removals";
import { parseReshapes, type Reshape } from "../../src/core/type-reshapes";

/** The entry `{function: name, path, waivers}` of a Task that lists `path`; throws when the parser refuses it. */
export function functionReshape(name: string, path: string, waivers: readonly ReferenceWaiver[] = []): Reshape {
  const parsed = parseReshapes([{ function: name, path, waivers }], "fixture", [path]);
  const [entry] = parsed.ok ? parsed.value : [];
  if (entry === undefined) throw new Error(`no Function Reshape: ${JSON.stringify(parsed)}`);
  return entry;
}
