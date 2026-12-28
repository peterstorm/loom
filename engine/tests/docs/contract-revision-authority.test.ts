/**
 * What `docs/verification.md` says about who may record a Contract Revision,
 * against what the guards answer: the decision is the operator's, and a
 * subagent is refused, but the helper is open to the parent session, so for
 * that session the page must call it an instruction.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { guardDecision } from "../fixtures/guard-decision";
import { parseContractPatch } from "../../src/core/contract-patch";

const PAGE = readFileSync(join(import.meta.dirname, "../../../docs/verification.md"), "utf8");
const SECTION = PAGE.split("### A frozen acceptance test or contract types file is wrong")[1]?.split("\n### ")[0] ?? "";

describe("who may record a Contract Revision", () => {
  it("is documented as an instruction for as long as the guard lets the parent session run the helper", () => {
    expect(guardDecision('bun "$LOOM_DIR/engine/src/cli.ts" helper revise-contract --contract CT-1 --reason "wrong variant" --apply /tmp/fix/ct-1.patch')).toBe("allow");
    expect(SECTION).toContain("The decision is the operator's");
    expect(SECTION).toContain("For the parent session it is an instruction, not a guard");
  });

  it("claims no refusal of the orchestrator's helper call", () => {
    expect(SECTION).not.toMatch(/no agent has a route|refuses the orchestrator/iu);
  });

  it("shows how to make a patch with the headers the helper reads", () => {
    const labels = [...SECTION.matchAll(/--label (\S+)/g)].map(([, label]) => label);
    expect(labels).toEqual(["a/tests/ledger.test.ts", "b/tests/ledger.test.ts"]);
    const patch = `--- ${labels[0]}\n+++ ${labels[1]}\n@@ -1 +1 @@\n-a\n+b\n`;
    expect(parseContractPatch(patch, ["tests/ledger.test.ts"])).toMatchObject({ ok: true });
  });
});
