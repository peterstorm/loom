/** `goesOn`, asked directly: is the value written there handed on, or only asked about? */
import { describe, expect, it } from "vitest";
import { goesOn } from "../../../src/linter/programmatic/value-use";
import { scriptText } from "../../../src/linter/script-text";

const isHandedOn = (source: string): boolean => {
  const start = source.indexOf("found");
  return goesOn(scriptText(source), { start, end: start + "found".length });
};

describe("a value written in an expression", () => {
  it.each([["return found;"], ["return (found ?? NONE);"], ["report(id, found);"], ["seen[value] = found;"], ["found[0];"]])("goes on: %s", (source) => {
    expect(isHandedOn(source)).toBe(true);
  });

  it.each([["found;"], ["{ clean(); found; }"], ["note(!found);"], ["note(found === cached);"], ["if (found) clean();"], ["Boolean(found);"]])(
    "goes nowhere: %s",
    (source) => {
      expect(isHandedOn(source)).toBe(false);
    },
  );
});
