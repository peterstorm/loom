/**
 * The settled-types notice (loom#250, ADR-0169): which types files have
 * replaced the plan's sketch of them, and where that is said. An
 * implementation brief says it under the plan context, and every packet of a
 * schema-2 Wave review carries it as a section, which a later start reads back
 * from its Review Basis. The Refutation Panel's packets are covered in
 * reviewer-protocol-wave.integration.test.ts.
 */

import { rmSync } from "node:fs";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { AcceptanceContract } from "../../src/core/acceptance-contract";
import { renderSettledTypesNotice, SETTLED_TYPES_SECTION } from "../../src/core/settled-types-notice";
import { basisPacketView } from "../../src/core/wave-review-roles";
import type { TaskGraph } from "../../src/types";
import { contract, contractRevision, frozenPaths, surface } from "../fixtures/contract-status-fixtures";
import {
  issueWaveBatchFixture,
  packetDigests,
  packetOf,
  projectWithPlanFile,
  reviewedTaskFixture,
  reviewGraphFixture,
  sectionTextOf,
} from "../fixtures/wave-review-issuance";

const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

const PRICING = surface("pricing");
const PATHS = frozenPaths(PRICING, "a");
const AWAITING: AcceptanceContract["freeze"] = { state: "awaiting-red" };
const FROZEN: AcceptanceContract["freeze"] = {
  state: "frozen", wave: 1, paths: PATHS,
  roster: [{ file: PRICING.acceptance, name: "AS-001: prices an order", anchors: ["AS-001"] }],
};
const REVISED: AcceptanceContract["freeze"] = { state: "revised", paths: PATHS };
const revision = (number: number, changed?: string) => contractRevision(PRICING, number, changed);

const pricing = (freeze: AcceptanceContract["freeze"], revisions: AcceptanceContract["revisions"] = []): AcceptanceContract =>
  contract({ id: "CT-1", title: "Order pricing", contractTask: "T1", surface: PRICING, anchors: ["AS-001"], freeze, revisions });
const withoutTypesFile = (declared: AcceptanceContract): AcceptanceContract =>
  ({ ...declared, types: { kind: "none", reason: "the slice shares no declarations" } });

describe("renderSettledTypesNotice", () => {
  it("names the frozen types file and says it wins over the plan", () => {
    expect(renderSettledTypesNotice([pricing(FROZEN)])).toBe([
      "**Settled types.** The plan was written before these types files, and nothing updates it when they change:",
      "- `src/pricing-types.ts` (CT-1: Order pricing; frozen)",
      "For every type, field, variant and signature one of these files declares, the file is right. Where the plan document, or plan text " +
        "copied from it into the Task, describes one differently, that text is outdated: read the file, and follow it. The rest of the plan " +
        "still holds. Code that follows a file instead of the outdated text does what the Task asks.",
    ].join("\n"));
  });

  it.each([
    ["revised, before a gate re-records its roster", pricing(REVISED, [revision(1)]), 1],
    ["revised twice and frozen again", pricing(FROZEN, [revision(1), revision(2)]), 2],
    ["whose later revision changed only a test", pricing(FROZEN, [revision(1), revision(2, PRICING.acceptance)]), 1],
  ] as const)("names the last Contract Revision that changed the types file of a contract %s", (_name, declared, last) => {
    expect(renderSettledTypesNotice([declared]))
      .toContain(`- \`src/pricing-types.ts\` (CT-1: Order pricing; frozen, last changed by Contract Revision ${last})`);
  });

  it("names no Contract Revision when none changed the types file", () => {
    expect(renderSettledTypesNotice([pricing(FROZEN, [revision(1, PRICING.acceptance)])])).toBe(renderSettledTypesNotice([pricing(FROZEN)]));
  });

  it.each([
    ["there is no contract", []],
    ["the contract Task's gate has not frozen it yet", [pricing(AWAITING)]],
    ["the contract shares no types file", [withoutTypesFile(pricing(FROZEN))]],
  ] as const)("is absent when %s", (_name, contracts) => {
    expect(renderSettledTypesNotice(contracts)).toBeNull();
  });

  it("property: names exactly the types files of the settled contracts that have one", () => {
    const contracts = fc.array(fc.record({ freeze: fc.constantFrom(AWAITING, FROZEN, REVISED), typed: fc.boolean() }), { maxLength: 6 });
    fc.assert(fc.property(contracts, (drawn) => {
      const declared = drawn.map(({ freeze, typed }, index) => {
        const one = contract({ id: `CT-${index + 1}`, surface: surface(`part${index + 1}`), anchors: ["AS-001"], freeze });
        return typed ? one : withoutTypesFile(one);
      });
      const text = renderSettledTypesNotice(declared) ?? "";
      drawn.forEach(({ freeze, typed }, index) => {
        expect(text.includes(`\`src/part${index + 1}-types.ts\``)).toBe(typed && freeze.state !== "awaiting-red");
      });
    }));
  });
});

describe("Wave review packets", () => {
  const PLAN_FILE = ".claude/plans/2026-12-24-settled-types.md";
  const graphWith = (contracts: readonly AcceptanceContract[]): TaskGraph => reviewGraphFixture(
    PLAN_FILE,
    [reviewedTaskFixture("T1", [PRICING.types, PRICING.acceptance]), reviewedTaskFixture("T2", ["src/ledger.ts"])],
    contracts.length === 0 ? {} : { acceptance_contracts: contracts },
  );
  const issue = (contracts: readonly AcceptanceContract[], schemaVersion: 1 | 2 = 2) =>
    issueWaveBatchFixture(projectWithPlanFile("loom-settled-types-", PLAN_FILE, cleanup), graphWith(contracts), schemaVersion);

  it("carry the notice for every reviewer and the spec check, since each of them reads the plan", () => {
    const { packets } = issue([pricing(FROZEN)]);
    expect(packets.length).toBeGreaterThan(1);
    for (const packet of packets) expect(sectionTextOf(packet, SETTLED_TYPES_SECTION)).toBe(renderSettledTypesNotice([pricing(FROZEN)]));
  });

  it("carry no such section while the contract is still being written", () => {
    const { packets } = issue([pricing(AWAITING)]);
    expect(packets.length).toBeGreaterThan(1);
    for (const packet of packets) expect(sectionTextOf(packet, SETTLED_TYPES_SECTION)).toBeNull();
  });

  it.each([["settled", FROZEN], ["still being written", AWAITING]] as const)(
    "show a later start the notice they carried while the types were %s",
    (_name, freeze) => {
      const batch = issue([pricing(freeze)]);
      const packetId = batch.taskRuns.find(({ taskId }) => taskId === "T2")!.packetId;
      const packets = batch.packets.map((packet) => ({ role: packet.role, packet }));
      expect(basisPacketView("run.previous", packetId, "T2", packets))
        .toMatchObject({ ok: true, value: { settledTypes: renderSettledTypesNotice([pricing(freeze)]) } });
    },
  );

  it("of one basis that carry different notices are refused as that basis", () => {
    const [settled, unsettled] = [issue([pricing(FROZEN)]), issue([pricing(AWAITING)])];
    const packetId = settled.taskRuns.find(({ taskId }) => taskId === "T2")!.packetId;
    const mixed = [packetOf(settled, "code-reviewer", "T2"), packetOf(unsettled, "comment-analyzer", "T2")];
    expect(basisPacketView("run.previous", packetId, "T2", mixed.map((packet) => ({ role: packet.role, packet }))))
      .toEqual({ ok: false, error: "basis run run.previous: its Review Packets of Task T2 disagree" });
  });

  it("of a schema-1 registration keep the bytes they had before the notice existed", () => {
    expect(packetDigests(issue([pricing(FROZEN)], 1))).toEqual(packetDigests(issue([], 1)));
  });
});
