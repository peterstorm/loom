/**
 * What `docs/verification.md` says about who may record a Contract Revision,
 * against what the engine enforces: the decision is the operator's, but no
 * guard checks who runs the helper, and the page must not claim one does.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { guardDecision } from "../fixtures/guard-decision";

const PAGE = readFileSync(join(import.meta.dirname, "../../../docs/verification.md"), "utf8");
const SECTION = PAGE.split("### A frozen acceptance test or contract types file is wrong")[1]?.split("\n### ")[0] ?? "";

describe("who may record a Contract Revision", () => {
  it("is documented as unenforced for as long as the guard lets the parent session run the helper", () => {
    expect(guardDecision('bun "$LOOM_DIR/engine/src/cli.ts" helper revise-contract --contract CT-1 --reason "wrong variant"')).toBe("allow");
    expect(SECTION).toContain("The decision is the operator's");
    expect(SECTION).toContain("it does not check who runs the helper");
    expect(SECTION).not.toMatch(/no agent has a route/iu);
  });
});
