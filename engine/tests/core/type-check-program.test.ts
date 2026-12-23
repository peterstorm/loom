/** What tsc prints about one config, read as the files it compiles and the configs it references. */

import { describe, expect, it } from "vitest";
import { typeCheckProgramOf } from "../../src/core/type-check-program";

describe("typeCheckProgramOf", () => {
  it("reads the listed files, and each reference as the config writes it", () => {
    const program = typeCheckProgramOf("/r/app/a.ts\n/r/lib/b.ts\n", { references: [{ path: "./tsconfig.node.json" }, { path: "../lib" }] });
    expect(program).toEqual({ ok: true, value: {
      files: new Set(["/r/app/a.ts", "/r/lib/b.ts"]), references: ["./tsconfig.node.json", "../lib"],
    } });
  });

  it("holds no file for an empty listing, and no reference when the config names none", () => {
    expect(typeCheckProgramOf("", {})).toEqual({ ok: true, value: { files: new Set(), references: [] } });
  });

  it.each([[null], [[]], [{ references: "lib" }], [{ references: [{}] }], [{ references: [{ path: 3 }] }]])("refuses %j", (shown) => {
    expect(typeCheckProgramOf("", shown).ok).toBe(false);
  });
});
