/** The Branch Review ledger's one effect (loom#425): keeping a record is retry-safe, and never reorders what is there. */
import { rmSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FixRoundRecord } from "../../src/core/branch-review";
import { sha256Hex } from "../../src/core/digest";
import { parseGitSha } from "../../src/core/git-sha";
import { ledgerIn } from "../../src/orchestration/branch-review-ledger";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { value } from "../fixtures/parse-result";

const headRevision = parseGitSha("a".repeat(40));
if (headRevision === null) throw new Error("fixture commit");
const round = (run: string): FixRoundRecord =>
  ({ schemaVersion: 1, kind: "fix-round", publication: { locator: `/runs/${run}`, runId: run, dispositionDigest: sha256Hex(run) }, headRevision });

describe("ledgerIn", () => {
  it("holds each record once, in the order they were first kept, however often each is kept again", () => {
    fc.assert(fc.property(fc.array(fc.constantFrom("a", "b", "c", "d"), { minLength: 1, maxLength: 12 }), (runs) => {
      const directory = canonicalTempDir("loom-review-ledger-");
      try {
        const ledger = ledgerIn(join(directory, "reviews"));
        const pathOf = new Map<string, string>();
        for (const run of runs) {
          const path = value(ledger.keep(round(run)));
          expect(pathOf.get(run) ?? path).toBe(path);
          pathOf.set(run, path);
        }
        const kept = [...value(ledger.read())].sort((left, right) => left.sequence - right.sequence);
        expect(kept.map(({ record }) => record)).toEqual([...new Set(runs)].map(round));
        expect(new Set(kept.map(({ sequence }) => sequence)).size).toBe(kept.length);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }), { numRuns: 50 });
  });
});
