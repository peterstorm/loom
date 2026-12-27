/**
 * Differential oracle for the coverage ledger, plus the state-machine
 * properties that make "no unit silently unassigned" checkable.
 *
 * The oracle's direction is asymmetric on purpose: the TS port is stricter
 * than the vendored validator in the places `STRICTER_THAN_UPSTREAM` names, so
 * the claim proved here is
 *
 *   ours accepts ⇒ upstream accepts            (no false accept, ever)
 *   constructor-built canonical ledgers agree  (no accidental drift)
 *
 * A document we accept that upstream rejects would mean we can publish a ledger
 * Cloudflare's own tooling calls invalid. The reverse — upstream accepting
 * something we reject — is the deliberate extra check.
 */

import fc from "fast-check";
import { createRequire } from "node:module";
import { join } from "node:path";
import { match } from "ts-pattern";
import { describe, expect, it } from "vitest";
import {
  COVERAGE_STATUSES,
  HUNTER_RESULT_KIND,
  TERMINAL_DISPOSITIONS,
  admitArtifactNonce,
  assignUnits,
  coverageBlockers,
  unitsOfFingerprint,
  catalogAgentOfOwner,
  coverageComplete,
  coverageSettled,
  deferPlannedUnits,
  deferUnit,
  mergeCritic,
  parseCoverageSeeds,
  parseLedger,
  parseCriticResult,
  parseHunterResult,
  parseOwnedArtifactPath,
  parseUnitResults,
  recordUnitResult,
  reportedRunStatus,
  runStatusOf,
  seedCoverageUnit,
  sortLedger,
  summarizeCoverage,
  type Assignment,
  type CoverageCriticResult,
  type CoverageError,
  type CoverageLedger,
  type CoverageProposal,
  type CoverageSeed,
  type CoverageAttempt,
  type CoverageUnit,
  type CriticError,
  type LocalCheck,
  type TerminalDisposition,
  type UnitResult,
} from "../../src/core/security-coverage";
import { failure, success, type DomainResult } from "../../src/core/orchestration-contract/identity";
import { AGENT_POLICIES } from "../../src/core/model-profiles";
import { canonicalCoverageId, isSecurityAgentId, SECURITY_AUDIT_LIMITS, SECURITY_INCOMPLETE_REASONS, type SecurityAgentId } from "../../src/core/security-audit-contract";
import { HUNTER_AGENT as HUNTER, HUNTER_ENVELOPE, aConfirmedFinding, aCriticResult, anAgentId, aRefs, aSeed, aUnitResult, ledgerViolations, nSeeds, ok } from "./fixtures";

const require = createRequire(import.meta.url);
const FIXTURES = join(import.meta.dirname, "..", "fixtures", "security", "upstream");

type UpstreamLedgerValidator = {
  validateDocument: (ledger: unknown) => readonly string[];
};

const upstream = require(join(FIXTURES, "validate-coverage-ledger.cjs")) as UpstreamLedgerValidator;
const upstreamValid = (ledger: unknown): boolean => upstream.validateDocument(ledger).length === 0;
const oursValid = (ledger: unknown): boolean => ledgerViolations(ledger).length === 0;

/** Mutations of a valid ledger that the vendored validator ACCEPTS and this port
 *  rejects — the places this port is deliberately stricter. Enumerated by name,
 *  because the header's claim of a stricter port is otherwise only
 *  prose: an empty list would mean the oracle proves nothing but agreement, and
 *  a listed name that stops being rejected would mean the check silently
 *  stopped running. */
const STRICTER_THAN_UPSTREAM: readonly string[] = [
  // Upstream never compares the unit's semantic fields against its own
  // `canonical_refs`, so a unit whose id says one thing and whose `surface`
  // says another validates there. This port derives the id FROM the refs, so
  // the disagreement is a defect it names.
  "semantic fields disagree with refs",
];

/** The cell `seed` builds unless a test names another. */
const REPORT_CELL = {
  surface: "http:GET /reports/:id",
  boundary: "tenant isolation",
  subsystem: "reporting",
  attack_class: "http-framing-and-cache-attack-classes",
} as const;

const seed = (overrides: Partial<Parameters<typeof seedCoverageUnit>[0]> = {}) =>
  ok(seedCoverageUnit({
    refs: aRefs(REPORT_CELL),
    starting_paths: ["src/reports/controller.ts"],
    ordinary_attack_class_block: "ATTACK-CLASSES.md#access-control",
    selected_companion_blocks: ["DATA-ISOLATION-AND-LIFECYCLE.md#tenant-and-object-isolation-attack-classes"],
    excluded_blocks: [{ block: "CLIENT-SIDE.md#dom-and-object-state-attack-classes", reason: "no browser surface" }],
    prior: null,
    ...overrides,
  }));

const evidence = (agentId: SecurityAgentId, fingerprint: string): Omit<UnitResult, "coverageId" | "wave"> => ({
  agentId,
  status: "candidate" as const,
  reviewedPaths: ["src/reports/controller.ts"],
  checks: [
    {
      agent_id: agentId,
      reviewed_paths: ["src/reports/controller.ts"],
      invariant: "the cache key includes the tenant",
      method: "source" as const,
      result: "the key is derived from the path alone",
      artifact: null,
    },
  ],
  fingerprints: [fingerprint],
});

/** The owner id the ledger mints for HUNTER's second attempt at a unit. */
const HUNTER_2 = anAgentId(`${HUNTER}--2`);

/** `agentId` is the unparsed catalog agent `assignUnits` itself parses. */
const assigned = (ledger: CoverageLedger, coverageId: string, agentId: Assignment["agentId"], wave = 1): CoverageLedger =>
  ok(assignUnits(ledger, [{ coverageId, agentId, wave }])).ledger;

const settled = (ledger: CoverageLedger, coverageId: string, agentId: SecurityAgentId, fingerprint: string, wave = 1): CoverageLedger =>
  ok(recordUnitResult(ledger, { coverageId, ...evidence(agentId, fingerprint), wave }));

describe("coverage ledger: TS port vs upstream validator", () => {
  it("agrees on constructor-built canonical ledgers", () => {
    const unit = seed();
    const planned = [unit];
    expect(oursValid(planned)).toBe(true);
    expect(upstreamValid(planned)).toBe(true);

    const inFlight = assigned(planned, unit.coverage_id, HUNTER);
    expect(oursValid(inFlight)).toBe(true);
    expect(upstreamValid(inFlight)).toBe(true);

    const candidate = settled(inFlight, unit.coverage_id, HUNTER, "tenant-scope/cache-key");
    expect(oursValid(candidate)).toBe(true);
    expect(upstreamValid(candidate)).toBe(true);

    const reassigned = ok(mergeCritic(
      candidate,
      aCriticResult({ reassignIds: [unit.coverage_id] }),
      { wave: 2, reassignmentReasons: { [unit.coverage_id]: "critic: the cache path was not followed" } },
    ));
    expect(oursValid(reassigned.ledger)).toBe(true);
    expect(upstreamValid(reassigned.ledger)).toBe(true);

    const secondPass = settled(assigned(reassigned.ledger, unit.coverage_id, HUNTER, 2), unit.coverage_id, HUNTER_2, "tenant-scope/cache-key", 2);
    expect(oursValid(secondPass)).toBe(true);
    expect(upstreamValid(secondPass)).toBe(true);
  });

  it("never accepts a ledger upstream rejects", () => {
    const unit = seed();
    const candidate = settled(assigned([unit], unit.coverage_id, HUNTER), unit.coverage_id, HUNTER, "tenant-scope/cache-key");
    const base = candidate[0] as CoverageUnit;

    const mutations: readonly { name: string; document: unknown }[] = [
      { name: "not an array", document: {} },
      { name: "unsorted", document: [seed({ refs: aRefs({ surface: "z", boundary: "b", subsystem: "s", attack_class: "injection" }) }), seed()] },
      { name: "duplicate id", document: [base, base] },
      { name: "canonical id mismatch", document: [{ ...base, coverage_id: "wrong::id" }] },
      { name: "unsafe starting path", document: [{ ...base, starting_paths: ["/etc/passwd"] }] },
      { name: "empty starting paths", document: [{ ...base, starting_paths: [] }] },
      { name: "duplicate starting path", document: [{ ...base, starting_paths: [base.starting_paths[0], base.starting_paths[0]] }] },
      { name: "selected and excluded overlap", document: [{ ...base, excluded_blocks: [{ block: base.selected_companion_blocks[0], reason: "x" }] }] },
      { name: "invalid prior status", document: [{ ...base, prior_status: "prior_nope" }] },
      { name: "invalid status", document: [{ ...base, status: "done" }] },
      { name: "wave zero", document: [{ ...base, wave: 0 }] },
      { name: "planned with owner", document: [{ ...base, status: "planned" }] },
      { name: "covered without evidence", document: [{ ...base, status: "covered", reviewed_paths: [], local_checks: [] }] },
      { name: "candidate without fingerprints", document: [{ ...base, result_fingerprints: [] }] },
      { name: "covered with fingerprints", document: [{ ...base, status: "covered" }] },
      { name: "reviewed path without a check owner", document: [{ ...base, reviewed_paths: ["src/other.ts", ...base.reviewed_paths] }] },
      { name: "local check with a foreign artifact", document: [{ ...base, local_checks: [{ ...base.local_checks[0], method: "local", artifact: "agents/hunter-b/artifacts/x.json" }] }] },
      { name: "source check with an artifact", document: [{ ...base, local_checks: [{ ...base.local_checks[0], artifact: "agents/hunter-a/artifacts/x.json" }] }] },
      { name: "attempt with a stale wave", document: [{ ...base, attempts: [{ wave: 5, status: "covered", agent_id: "security-hunter-agent--9", reviewed_paths: base.reviewed_paths, local_checks: base.local_checks, result_fingerprints: [], unresolved: [], reassignment_reason: "x" }] }] },
      { name: "current owner repeated from an attempt", document: [{ ...base, attempts: [{ wave: 1, status: "covered", agent_id: HUNTER, reviewed_paths: base.reviewed_paths, local_checks: base.local_checks, result_fingerprints: [], unresolved: [], reassignment_reason: "x" }] }] },
      { name: "semantic fields disagree with refs", document: [{ ...base, surface: "something else" }] },
      { name: "lifecycle only on the unit", document: [{ ...base, lifecycle: "retention" }] },
      { name: "unexpected canonical ref", document: [{ ...base, canonical_refs: { ...base.canonical_refs, extra: "x" } }] },
    ];

    const acceptedByUs: string[] = [];
    const acceptedByUpstream: string[] = [];
    for (const mutation of mutations) {
      const ourAnswer = oursValid(mutation.document);
      const upstreamAnswer = upstreamValid(mutation.document);
      // The forward direction, per mutation: a document WE accept that upstream
      // rejects would let the run publish a ledger Cloudflare's own tooling
      // calls invalid.
      if (ourAnswer) {
        expect({ name: mutation.name, upstreamAccepted: upstreamAnswer })
          .toEqual({ name: mutation.name, upstreamAccepted: true });
        acceptedByUs.push(mutation.name);
      }
      if (upstreamAnswer) acceptedByUpstream.push(mutation.name);
    }
    // Every mutation in the table is a defect `parseLedger` must name. This
    // is the assertion the previous loop only appeared to make: its second
    // expectation compared `upstreamAnswer` against `ourAnswer || upstreamAnswer`,
    // which fails only when `ourAnswer && !upstreamAnswer` — the exact condition
    // the first expectation already testifies to, so it could never fail on its
    // own and proved nothing.
    expect(acceptedByUs).toEqual([]);
    // And the ones the vendored validator lets through: the extra checks this
    // port adds on top of upstream, pinned by NAME so a check that stops running
    // shows up as a diff rather than as a loop that quietly did less.
    expect(acceptedByUpstream).toEqual(STRICTER_THAN_UPSTREAM);
    // The comparison is only meaningful if the loop actually reached every
    // mutation: a table that shrank would otherwise still report agreement.
    expect(mutations.length).toBeGreaterThanOrEqual(20);
  });
});

describe("coverage ledger: state machine", () => {
  it("assigns only planned units and requires the assigned owner to settle", () => {
    const unit = seed();
    const inFlight = assigned([unit], unit.coverage_id, HUNTER);
    expect(inFlight[0].status).toBe("in_progress");
    expect(inFlight[0].agent_id).toBe(HUNTER);

    const wrongOwner = recordUnitResult(inFlight, {
      coverageId: unit.coverage_id,
      agentId: HUNTER_2,
      wave: 1,
      status: "covered",
      reviewedPaths: ["src/reports/controller.ts"],
      checks: [],
    });
    expect(wrongOwner.ok).toBe(false);

    const doubleAssign = assignUnits(inFlight, [{ coverageId: unit.coverage_id, agentId: HUNTER, wave: 1 }]);
    expect(doubleAssign.ok).toBe(false);
  });

  it("refuses an agent the catalog cannot place at assignment, not at publish", () => {
    const unit = seed();
    for (const agentId of ["hunter-a", `${HUNTER}--2`, "Security-Hunter-Agent"]) {
      const refused = assignUnits([unit], [{ coverageId: unit.coverage_id, agentId }]);
      expect(refused).toEqual({ ok: false, error: { kind: "unknown-hunter", coverageId: unit.coverage_id, agentId } });
    }
  });

  it("archives the prior attempt on reassignment, and re-hunts it under a fresh owner of the same catalog agent", () => {
    const unit = seed();
    const candidate = settled(assigned([unit], unit.coverage_id, HUNTER), unit.coverage_id, HUNTER, "tenant-scope/cache-key");
    const merged = ok(mergeCritic(
      candidate,
      aCriticResult({ reassignIds: [unit.coverage_id] }),
      { wave: 2, reassignmentReasons: { [unit.coverage_id]: "critic: sibling path unread" } },
    ));
    const [next] = merged.ledger;
    expect(next.wave).toBe(2);
    expect(next.status).toBe("planned");
    expect(next.agent_id).toBeNull();
    expect(next.reviewed_paths).toEqual([]);
    expect(next.attempts).toHaveLength(1);
    expect(next.attempts[0].agent_id).toBe(HUNTER);
    expect(next.attempts[0].reassignment_reason).toBe("critic: sibling path unread");

    // The critic-driven reassignment the ledger used to make unsatisfiable: the
    // catalog name was "not fresh", and any other name was "unplaceable" at
    // publish. The ledger now mints the fresh owner from the catalog agent.
    const reassigned = ok(assignUnits(merged.ledger, [{ coverageId: unit.coverage_id, agentId: HUNTER, wave: 2 }]));
    expect(reassigned.assigned).toEqual([{ coverageId: unit.coverage_id, ownerId: HUNTER_2, wave: 2 }]);
    expect(reassigned.ledger[0].agent_id).toBe(HUNTER_2);
    expect(catalogAgentOfOwner(HUNTER_2)).toBe(HUNTER);

    // The prior owner cannot settle the new attempt; the fresh one can.
    const stale = recordUnitResult(reassigned.ledger, { coverageId: unit.coverage_id, ...evidence(HUNTER, "tenant-scope/cache-key"), wave: 2 });
    expect(stale.ok).toBe(false);
    const rehunted = settled(reassigned.ledger, unit.coverage_id, HUNTER_2, "tenant-scope/cache-key", 2);
    expect(ledgerViolations(rehunted)).toEqual([]);
    expect(upstreamValid(rehunted)).toBe(true);
  });

  it("mints the lowest owner id no archived attempt has spent", () => {
    const unit = seed();
    const archived = (wave: number, agent_id: SecurityAgentId): CoverageAttempt => ({
      wave,
      status: "covered" as const,
      agent_id,
      reviewed_paths: ["src/reports/controller.ts"],
      local_checks: evidence(agent_id, "x").checks,
      result_fingerprints: [],
      unresolved: [],
      reassignment_reason: "critic: walk it again",
    });
    // Attempts spent the bare name and `--3` (an operator-chosen gap): the next
    // fresh owner is `--4`, never a name an attempt already used.
    const third = { ...unit, wave: 3, attempts: [archived(1, HUNTER), archived(2, anAgentId(`${HUNTER}--3`))] };
    expect(ledgerViolations([third])).toEqual([]);
    const result = ok(assignUnits([third], [{ coverageId: unit.coverage_id, agentId: HUNTER }]));
    expect(result.assigned[0].ownerId).toBe(`${HUNTER}--4`);
  });

  it("mints only canonical owner ids: no catalog agent's longest attempt suffix outgrows the agent-id grammar", () => {
    // A unit holds at most `attemptsPerUnit` archived attempts, so the highest
    // suffix `assign` can mint is one past it. `assign`'s refusal of a minted
    // id that is no agent id stays unreachable while this holds.
    const longest = SECURITY_AUDIT_LIMITS.attemptsPerUnit + 1;
    const unmintable = AGENT_POLICIES.map(({ agent }) => `${agent}--${longest}`).filter((owner) => !isSecurityAgentId(owner));
    expect(unmintable).toEqual([]);
    expect(catalogAgentOfOwner(`${HUNTER}--${longest}`)).toBe(HUNTER);
  });

  it("reads an owner id back to its catalog agent, and only a well-formed attempt suffix", () => {
    expect(catalogAgentOfOwner(HUNTER)).toBe(HUNTER);
    expect(catalogAgentOfOwner(`${HUNTER}--2`)).toBe(HUNTER);
    expect(catalogAgentOfOwner(`${HUNTER}--17`)).toBe(HUNTER);
    // `--1` is never minted (the first attempt is the bare name) and `--02` is
    // not canonical, so neither is read as an attempt suffix.
    expect(catalogAgentOfOwner(`${HUNTER}--1`)).toBe(`${HUNTER}--1`);
    expect(catalogAgentOfOwner(`${HUNTER}--02`)).toBe(`${HUNTER}--02`);
  });

  it("dedupes critic proposals by semantics and reports a canonical collision", () => {
    const unit = seed();
    const same = ok(mergeCritic(
      [unit],
      aCriticResult({
        missingUnits: [
          {
            refs: aRefs(REPORT_CELL),
            startingPaths: ["src/elsewhere.ts"],
            ordinaryAttackClassBlock: null,
            selectedCompanionBlocks: [],
            excludedBlocks: [],
          },
        ],
      }),
      { wave: 1, reassignmentReasons: {} },
    ));
    expect(same.ledger).toHaveLength(1);
    expect(same.accepted).toEqual([]);
  });

  it("accepts a proposal for a new cell under its canonical id, planned at the critic's wave", () => {
    const unit = seed();
    const refs = aRefs({ surface: "http:GET /admin", boundary: "role check", subsystem: "admin", attack_class: "access-control" });
    const merged = ok(mergeCritic([unit], aCriticResult({
      missingUnits: [{ refs, startingPaths: ["src/admin.ts"], ordinaryAttackClassBlock: null, selectedCompanionBlocks: [], excludedBlocks: [] }],
    }), { wave: 3, reassignmentReasons: {} }));
    const accepted = merged.ledger.find((entry) => entry.coverage_id === merged.accepted[0]);
    expect(merged.accepted).toHaveLength(1);
    expect(accepted).toMatchObject({ status: "planned", wave: 3, agent_id: null, starting_paths: ["src/admin.ts"] });
  });

  it("defers unreachable units with a reason and only then claims completeness", () => {
    const a = seed({ refs: aRefs({ surface: "s1", boundary: "b", subsystem: "s", attack_class: "injection" }) });
    const b = seed({ refs: aRefs({ surface: "s2", boundary: "b", subsystem: "s", attack_class: "access-control" }) });
    const ledger = sortLedger([a, b]);
    expect(coverageComplete(ledger)).toBe(false);
    const deferred = ok(deferPlannedUnits(ledger, { cause: "budget_cannot_reserve_critics_and_validation", reason: "the budget ran out" }));
    expect(coverageSettled(deferred)).toBe(true);
    expect(coverageComplete(deferred)).toBe(false);
    expect(summarizeCoverage(deferred).deferred).toHaveLength(2);
    expect(ledgerViolations(deferred)).toEqual([]);
    expect(upstreamValid(deferred)).toBe(true);
  });

  it("keeps ids deterministic and sorted for any seed order", () => {
    const a = seed({ refs: aRefs({ surface: "s1", boundary: "b", subsystem: "s", attack_class: "injection" }) });
    const b = seed({ refs: aRefs({ surface: "s2", boundary: "b", subsystem: "s", attack_class: "access-control" }) });
    expect(sortLedger([b, a]).map((unit) => unit.coverage_id)).toEqual(sortLedger([a, b]).map((unit) => unit.coverage_id));
    expect(ledgerViolations(sortLedger([b, a]))).toEqual([]);
  });
});

/** The paths of a refusal, or `[]` for an acceptance — so a test can say WHICH
 *  field was named, not merely that something was. */
const refusedPaths = (result: DomainResult<unknown, CoverageError>): readonly string[] =>
  result.ok ? [] : result.error.violations.map((entry) => entry.path);

describe("mergeCritic fails closed rather than dropping a lead or erasing an attempt", () => {
  const unit = seed();
  const candidate = (): CoverageLedger => settled(assigned([unit], unit.coverage_id, HUNTER), unit.coverage_id, HUNTER, "tenant-scope/cache-key");
  /** A settled unit carrying one unresolved prior lead, as a blocked hunt leaves it. */
  const blockedWithLead = (): CoverageLedger => ok(recordUnitResult(assigned([unit], unit.coverage_id, HUNTER), {
    coverageId: unit.coverage_id,
    ...evidence(HUNTER, "unused"),
    status: "blocked",
    fingerprints: [],
    unresolved: ["prior/lead-1", "the cache configuration is not in the repository"],
    wave: 1,
  }));
  const critic = aCriticResult;
  const REASON = { [unit.coverage_id]: "critic: the cache path was not followed" };

  it.each<readonly [string, () => CoverageLedger, CoverageCriticResult, Readonly<{ reassignmentReasons: Readonly<Record<string, string>>; priorLeadOwners?: Readonly<Record<string, string>> }>, Partial<CriticError> & Readonly<{ kind: CriticError["kind"] }>]>([
    ["a resolution with no owning unit recorded", blockedWithLead, critic({ resolvedPriorLeads: ["prior/lead-1"] }), { reassignmentReasons: {} },
      { kind: "unplaceable-resolution", fingerprint: "prior/lead-1", reason: "no owning unit recorded" }],
    ["a resolution naming an unknown coverage id", blockedWithLead, critic({ resolvedPriorLeads: ["prior/lead-1"] }),
      { reassignmentReasons: {}, priorLeadOwners: { "prior/lead-1": "no::such::cell::x" } },
      { kind: "unplaceable-resolution", fingerprint: "prior/lead-1", reason: "unknown coverage ID no::such::cell::x" }],
    ["a resolution on a unit that does not carry the lead", blockedWithLead, critic({ resolvedPriorLeads: ["prior/other"] }),
      { reassignmentReasons: {}, priorLeadOwners: { "prior/other": unit.coverage_id } },
      { kind: "unplaceable-resolution", fingerprint: "prior/other", reason: `${unit.coverage_id} does not carry this lead` }],
    ["reassigning a planned unit", () => [unit], critic({ reassignIds: [unit.coverage_id] }), { reassignmentReasons: REASON },
      { kind: "reassign-unit-has-no-evidence", coverageId: unit.coverage_id, status: "planned" }],
    ["reassigning an in-flight unit", () => assigned([unit], unit.coverage_id, HUNTER), critic({ reassignIds: [unit.coverage_id] }), { reassignmentReasons: REASON },
      { kind: "reassign-unit-has-no-evidence", coverageId: unit.coverage_id, status: "in_progress" }],
    ["a reassignment with no reason", candidate, critic({ reassignIds: [unit.coverage_id] }), { reassignmentReasons: {} },
      { kind: "missing-reassignment-reason", coverageId: unit.coverage_id }],
    ["a reassignment whose reason is blank", candidate, critic({ reassignIds: [unit.coverage_id] }), { reassignmentReasons: { [unit.coverage_id]: "  " } },
      { kind: "missing-reassignment-reason", coverageId: unit.coverage_id }],
  ])("refuses %s, naming it", (_case, ledger, result, maps, expected) => {
    const refused = mergeCritic(ledger(), result, { wave: 2, ...maps });
    expect(refused.ok).toBe(false);
    expect(refused.ok ? null : refused.error).toEqual(expected);
  });

  it("cannot be handed a settled unit with no owner: the type refuses to build one, and the parser to read one", () => {
    const [settledUnit] = candidate();
    // @ts-expect-error — a candidate unit's owner is a SecurityAgentId, never null.
    const ownerless: CoverageLedger = [{ ...settledUnit!, agent_id: null }];
    expect(refusedPaths(parseLedger(JSON.parse(JSON.stringify(ownerless))))).toEqual(["$[0].agent_id"]);
  });

  it("refuses a resolution that would leave a blocked unit without the fact its status requires", () => {
    const blockedOnLead = ok(recordUnitResult(assigned([unit], unit.coverage_id, HUNTER), {
      coverageId: unit.coverage_id, ...evidence(HUNTER, "unused"), status: "blocked", fingerprints: [], unresolved: ["prior/lead-1"], wave: 1,
    }));
    const refused = mergeCritic(blockedOnLead, critic({ resolvedPriorLeads: ["prior/lead-1"] }),
      { wave: 2, reassignmentReasons: {}, priorLeadOwners: { "prior/lead-1": unit.coverage_id } });
    expect(refused.ok ? null : refused.error).toEqual({
      kind: "invalid-coverage-operation",
      violations: [{ path: "$[0].unresolved", message: "status blocked requires unresolved facts" }],
    });
  });

  it("refuses a reassignment of an unknown coverage id as a named violation", () => {
    const refused = mergeCritic(candidate(), critic({ reassignIds: ["no::such::cell::x"] }), { wave: 2, reassignmentReasons: {} });
    expect(refusedPaths(refused as DomainResult<unknown, CoverageError>)).toEqual(["reassignIds"]);
    expect(refused.ok ? "" : JSON.stringify(refused.error)).toContain("unknown coverage ID no::such::cell::x");
  });

  it("never invents an owner: every archived attempt names the owner that ran it", () => {
    const merged = ok(mergeCritic(candidate(), critic({ reassignIds: [unit.coverage_id] }), { wave: 2, reassignmentReasons: REASON }));
    expect(merged.ledger[0]!.attempts.map((attempt) => attempt.agent_id)).toEqual([HUNTER]);
  });

  it("resolves a lead the named unit carries", () => {
    const merged = ok(mergeCritic(blockedWithLead(), critic({ resolvedPriorLeads: ["prior/lead-1"] }),
      { wave: 2, reassignmentReasons: {}, priorLeadOwners: { "prior/lead-1": unit.coverage_id } }));
    expect(merged.resolved).toEqual(["prior/lead-1"]);
    expect(merged.ledger[0]!.unresolved).toEqual(["the cache configuration is not in the repository"]);
  });
});

describe("parseLedger returns its own proof, never the caller's array", () => {
  it("hands back a deep frozen copy: mutating the raw document afterwards changes nothing", () => {
    const unit = seed();
    const raw: unknown = JSON.parse(JSON.stringify(settled(assigned([unit], unit.coverage_id, HUNTER), unit.coverage_id, HUNTER, "tenant-scope/cache-key")));
    const parsed = ok(parseLedger(raw));
    expect(parsed).not.toBe(raw);
    const document = raw as { status: string; reviewed_paths: string[] }[];
    document[0]!.status = "planned";
    document[0]!.reviewed_paths.push("src/forged.ts");
    expect(parsed[0]!.status).toBe("candidate");
    expect(parsed[0]!.reviewed_paths).toEqual(["src/reports/controller.ts"]);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed[0])).toBe(true);
    expect(Object.isFrozen(parsed[0]!.reviewed_paths)).toBe(true);
  });

  it("still drives every transition from the frozen ledger it returned", () => {
    const unit = seed();
    const parsed = ok(parseLedger(JSON.parse(JSON.stringify([unit]))));
    const inFlight = assigned(parsed, unit.coverage_id, HUNTER);
    expect(ledgerViolations(settled(inFlight, unit.coverage_id, HUNTER, "tenant-scope/cache-key"))).toEqual([]);
  });

  it("returns only branded owner ids: a stored owner the grammar refuses is named, at every owner site the ledger type declares", () => {
    // `parseLedger` narrows to `CoverageLedger` only when it reports no violations.
    // `OWNER_SITES` is keyed by every path whose type is a SecurityAgentId, so
    // a new owner field fails to compile here until it is proved refused.
    const unit = seed();
    const first = settled(assigned([unit], unit.coverage_id, HUNTER), unit.coverage_id, HUNTER, "tenant-scope/cache-key");
    const archived = ok(mergeCritic(first, aCriticResult({ reassignIds: [unit.coverage_id] }),
      { wave: 2, reassignmentReasons: { [unit.coverage_id]: "critic: again" } })).ledger;
    const second = settled(assigned(archived, unit.coverage_id, HUNTER, 2), unit.coverage_id, HUNTER_2, "tenant-scope/cache-key", 2);
    const stored = (): StoredUnit[] => JSON.parse(JSON.stringify(second));
    expect(parseLedger(stored()).ok).toBe(true);

    expect(LEDGER_HAS_OWNERS).toBe(true);
    for (const [path, siteOf] of Object.entries(OWNER_SITES)) {
      const document = stored();
      siteOf(document[0]!).agent_id = "x; rm -rf ~";
      expect(refusedPaths(parseLedger(document)), path).toContain(path);
    }
  });
});

/** Every path of `T` whose value the type claims is a SecurityAgentId (null
 *  allowed), spelled as `parseLedger` names it: `[0]` for an element. */
type OwnerPaths<T, At extends string> =
  [NonNullable<T>] extends [never] ? never
    : [NonNullable<T>] extends [SecurityAgentId] ? At
    : T extends readonly (infer Element)[] ? OwnerPaths<Element, `${At}[0]`>
      : T extends object ? { [Key in keyof T & string]-?: OwnerPaths<T[Key], `${At}.${Key}`> }[keyof T & string]
        : never;

type LedgerOwnerPath = OwnerPaths<CoverageLedger, "$">;

/** The ledger declares at least one owner site; were it none, `OWNER_SITES`
 *  would be `{}` and the test above would pass having proved nothing. */
const LEDGER_HAS_OWNERS: [LedgerOwnerPath] extends [never] ? false : true = true;

type StoredOwner = { agent_id: string };
type StoredUnit = StoredOwner & { attempts: (StoredOwner & { local_checks: StoredOwner[] })[]; local_checks: StoredOwner[] };

/** Where each owner site sits in a stored unit, keyed by the exact path the
 *  type derives: a missing or extra key is a compile error. */
const OWNER_SITES: Readonly<Record<LedgerOwnerPath, (unit: StoredUnit) => StoredOwner>> = {
  "$[0].agent_id": (unit) => unit,
  "$[0].attempts[0].agent_id": (unit) => unit.attempts[0]!,
  "$[0].attempts[0].local_checks[0].agent_id": (unit) => unit.attempts[0]!.local_checks[0]!,
  "$[0].local_checks[0].agent_id": (unit) => unit.local_checks[0]!,
};

describe("coverage ledger: construction enforces the ledger's own state rule", () => {
  const seedResult = (overrides: Partial<CoverageSeed>) => seedCoverageUnit({ ...aSeed(), ...overrides });

  it("refuses every start the ledger would call illegal, naming the seed field", () => {
    const cases: readonly (readonly [string, Partial<CoverageSeed>, string])[] = [
      ["deferred without a reason", { status: "deferred" }, "unresolved"],
      ["out of scope without a reason", { status: "out_of_scope", unresolved: [] }, "unresolved"],
      ["not applicable without a reason", { status: "not_applicable" }, "unresolved"],
      ["planned with something unresolved", { unresolved: ["why"] }, "unresolved"],
      ["an invisible reason", { status: "deferred", unresolved: ["​"] }, "unresolved[0]"],
      ["a duplicated reason", { status: "deferred", unresolved: ["why", "why"] }, "unresolved[1]"],
      ["wave zero", { wave: 0 }, "wave"],
      ["a fractional wave", { wave: 1.5 }, "wave"],
      ["a negative wave", { wave: -2 }, "wave"],
      ["an in-flight start", { status: "in_progress" }, "status"],
    ];
    for (const [name, overrides, path] of cases) {
      expect(refusedPaths(seedResult(overrides)), name).toContain(path);
    }
  });

  it("builds only units `parseLedger` accepts, for every start it admits", () => {
    const starts = fc.record({
      status: fc.constantFrom(...COVERAGE_STATUSES),
      unresolved: fc.array(fc.constantFrom("budget_cannot_reserve_critics_and_validation", "no browser surface", " ", "​"), { maxLength: 3 }),
      wave: fc.oneof(fc.integer({ min: -2, max: 6 }), fc.constantFrom(0.5, Number.NaN)),
    });
    fc.assert(
      fc.property(starts, ({ status, unresolved, wave }) => {
        const built = seedResult({ status, unresolved, wave });
        // Construction and validation are ONE rule: whatever the constructor
        // admits is a legal ledger, so no caller can seed a unit `start` would
        // later refuse as a ledger.
        if (built.ok) expect(ledgerViolations([built.value])).toEqual([]);
      }),
      { numRuns: 300 },
    );
  });

  it("still admits every legal seeded start", () => {
    expect(seedResult({}).ok).toBe(true);
    expect(seedResult({ wave: 3 }).ok).toBe(true);
    for (const status of ["deferred", "out_of_scope", "not_applicable"] as const) {
      expect(seedResult({ status, unresolved: ["no browser surface"] }).ok, status).toBe(true);
    }
  });
});

describe("coverage ledger: present-but-malformed wire fields are named, never dropped", () => {
  it("refuses a seed whose optional fields are the wrong type", () => {
    const cases: readonly (readonly [string, Record<string, unknown>, string])[] = [
      ["a numeric lifecycle", { lifecycle: 5 }, "units[0].lifecycle"],
      ["a string wave", { wave: "2" }, "units[0].wave"],
      ["a scalar unresolved", { status: "deferred", unresolved: "budget" }, "units[0].unresolved"],
      ["a non-string companion block", { selected_companion_blocks: [7] }, "units[0].selected_companion_blocks[0]"],
      ["an object for excluded blocks", { excluded_blocks: {} }, "units[0].excluded_blocks"],
      ["an exclusion with no reason", { excluded_blocks: [{ block: "CLIENT-SIDE.md#dom-and-object-state-attack-classes" }] }, "units[0].excluded_blocks[0].reason"],
      ["refs that are not a canonical tuple", { refs: { surface: "s" } }, "units[0].refs"],
      ["an unsafe starting path", { starting_paths: ["/etc/passwd"] }, "units[0].starting_paths[0]"],
    ];
    for (const [name, overrides, path] of cases) {
      expect(refusedPaths(parseCoverageSeeds([{ ...aSeed(), ...overrides }])), name).toContain(path);
    }
  });

  it("refuses a unit result whose optional lists are malformed, and keeps well-formed ones", () => {
    expect(refusedPaths(parseUnitResults([aUnitResult({ fingerprints: "api/login:sqli-email" })]))).toContain("units[0].fingerprints");
    expect(refusedPaths(parseUnitResults([aUnitResult({ fingerprints: [42] })]))).toContain("units[0].fingerprints[0]");
    expect(refusedPaths(parseUnitResults([aUnitResult({ unresolved: { why: "x" } })]))).toContain("units[0].unresolved");

    const absent = ok(parseUnitResults([aUnitResult()]))[0];
    expect(absent?.fingerprints).toBeUndefined();
    expect(absent?.unresolved).toBeUndefined();
    const present = ok(parseUnitResults([aUnitResult({ status: "candidate", fingerprints: ["api/login:sqli-email"], unresolved: [] })]))[0];
    expect(present?.fingerprints).toEqual(["api/login:sqli-email"]);
    expect(present?.unresolved).toEqual([]);
  });

  it("parses exclusions once, the same way for a seed and a critic proposal", () => {
    const malformed = [{ block: "CLIENT-SIDE.md#dom-and-object-state-attack-classes", reason: " " }];
    const fromSeed = refusedPaths(parseCoverageSeeds([{ ...aSeed(), excluded_blocks: malformed }]));
    const fromCritic = refusedPaths(parseCriticResult({
      schemaVersion: 1,
      kind: "security-coverage-critic",
      missingUnits: [{ refs: aSeed().refs, startingPaths: ["src/a.ts"], ordinaryAttackClassBlock: null, selectedCompanionBlocks: [], excludedBlocks: malformed }],
      reassignIds: [],
      confirmedExclusions: [], resolvedPriorLeads: [],
    }));
    expect(fromSeed).toEqual(["units[0].excluded_blocks[0].reason"]);
    expect(fromCritic).toEqual(["critic.missingUnits[0].excludedBlocks[0].reason"]);
  });
});

// --- Owned artifact paths and the nonce they may be bound to ---

describe("parseOwnedArtifactPath", () => {
  it("reads the owner out of agents/<owner>/artifacts/<file…>", () => {
    expect(parseOwnedArtifactPath(`agents/${HUNTER}/artifacts/repro.txt`)).toEqual({ path: `agents/${HUNTER}/artifacts/repro.txt`, owner: HUNTER });
    expect(parseOwnedArtifactPath(`agents/${HUNTER}--2/artifacts/deep/repro.txt`)?.owner).toBe(`${HUNTER}--2`);
  });

  it.each([
    ["the artifacts root itself", `agents/${HUNTER}/artifacts`],
    ["a scratch path", `agents/${HUNTER}/scratch/repro.txt`],
    ["a non-canonical owner", "agents/Hunter/artifacts/repro.txt"],
    ["a traversal", `agents/${HUNTER}/artifacts/../../x`],
    ["an absolute path", `/agents/${HUNTER}/artifacts/repro.txt`],
    ["a non-string", 7],
  ])("refuses %s", (_case, value) => {
    expect(parseOwnedArtifactPath(value)).toBeNull();
  });
});

describe("admitArtifactNonce", () => {
  const other = () => seed({ refs: aRefs({ surface: "http:GET /admin", boundary: "role check", subsystem: "admin", attack_class: "access-control" }) });
  const artifact = `agents/${HUNTER}/artifacts/repro.txt`;

  it("admits an artifact of an owner with a unit in flight, naming every unit it holds", () => {
    const [first, second] = [seed(), other()];
    const ledger = assigned(assigned(sortLedger([first, second]), first.coverage_id, HUNTER), second.coverage_id, HUNTER);
    const admitted = ok(admitArtifactNonce(ledger, artifact));
    expect(admitted.artifact).toEqual({ path: artifact, owner: HUNTER });
    expect([...admitted.coverageIds].sort()).toEqual([first.coverage_id, second.coverage_id].sort());
  });

  it("refuses a malformed artifact path", () => {
    const refused = admitArtifactNonce(assigned([seed()], seed().coverage_id, HUNTER), `agents/${HUNTER}/scratch/repro.txt`);
    expect(refused.ok ? null : refused.error.kind).toBe("malformed-artifact-path");
  });

  it("refuses an owner with no unit in flight: planned, settled, or another owner's", () => {
    const unit = seed();
    expect(admitArtifactNonce([unit], artifact).ok ? null : "refused").toBe("refused");
    const done = settled(assigned([unit], unit.coverage_id, HUNTER), unit.coverage_id, HUNTER, "tenant-scope/cache-key");
    const afterSettle = admitArtifactNonce(done, artifact);
    expect(afterSettle.ok ? null : afterSettle.error).toMatchObject({ kind: "no-in-flight-unit", owner: HUNTER });
    const someoneElse = admitArtifactNonce(assigned([unit], unit.coverage_id, HUNTER), "agents/security-critic-agent/artifacts/repro.txt");
    expect(someoneElse.ok ? null : someoneElse.error.kind).toBe("no-in-flight-unit");
  });

  it("refuses an artifact an archived attempt already cited, even for a live owner", () => {
    const [first, second] = [seed(), other()];
    const localCheck: LocalCheck = {
      agent_id: HUNTER,
      reviewed_paths: ["src/reports/controller.ts"],
      invariant: "the cache key includes the tenant",
      method: "local" as const,
      result: "the second tenant read the first tenant's report",
      artifact,
    };
    const inFlight = assigned(assigned(sortLedger([first, second]), first.coverage_id, HUNTER), second.coverage_id, HUNTER);
    const settledLocal = ok(recordUnitResult(inFlight, {
      coverageId: first.coverage_id, agentId: HUNTER, wave: 1, status: "covered", reviewedPaths: ["src/reports/controller.ts"], checks: [localCheck],
    }));
    const reassigned = ok(mergeCritic(
      settledLocal,
      aCriticResult({ reassignIds: [first.coverage_id] }),
      { wave: 2, reassignmentReasons: { [first.coverage_id]: "critic: the receipt's tenant pair was never varied" } },
    )).ledger;
    // HUNTER is still in flight on the second unit, so only the archive refuses.
    const refused = admitArtifactNonce(reassigned, artifact);
    expect(refused.ok ? null : refused.error).toMatchObject({ kind: "archived-artifact", coverageId: first.coverage_id });
    expect(ok(admitArtifactNonce(reassigned, `agents/${HUNTER}/artifacts/fresh.txt`)).coverageIds).toEqual([second.coverage_id]);
  });
});

// --- The hunter's own envelope ---

describe("parseHunterResult", () => {
  const unit = () => aUnitResult();

  it("parses the envelope, its unit results and its records (sorted before the parse)", () => {
    const parsed = ok(parseHunterResult({
      ...HUNTER_ENVELOPE,
      units: [unit()],
      findings: [aConfirmedFinding({ fingerprint: "z/late" }), aConfirmedFinding({ fingerprint: "a/early", root_cause: "Another cause." })],
    }));
    expect(parsed.units).toHaveLength(1);
    expect(parsed.findings.map((finding) => finding.fingerprint)).toEqual(["a/early", "z/late"]);
    expect(ok(parseHunterResult({ ...HUNTER_ENVELOPE, units: [unit()] })).findings).toEqual([]);
  });

  it("names its own kind", () => {
    expect(HUNTER_RESULT_KIND).toBe("security-hunter-result");
    expect(HUNTER_ENVELOPE.kind).toBe(HUNTER_RESULT_KIND);
  });

  it.each([
    ["the borrowed reviewer label", { schemaVersion: 2, kind: "standalone-review", units: [aUnitResult()] }, ["kind", "schemaVersion"]],
    ["an unknown top-level key", { ...HUNTER_ENVELOPE, units: [aUnitResult()], extra: true }, ["extra"]],
    ["a missing units list", { ...HUNTER_ENVELOPE, findings: [] }, ["units"]],
    ["units that are not a list", { ...HUNTER_ENVELOPE, units: "all" }, ["units"]],
    ["a non-object", "units", ["$"]],
    ["an empty result", { ...HUNTER_ENVELOPE, units: [], findings: [] }, ["$"]],
  ])("refuses %s, naming the path", (_case, raw, paths) => {
    const refused = parseHunterResult(raw);
    expect(refused.ok).toBe(false);
    expect(refused.ok ? [] : refused.error.violations.map((entry) => entry.path).sort()).toEqual(paths);
  });

  it("reports a malformed unit and a malformed record together, each under its own list", () => {
    const refused = parseHunterResult({ ...HUNTER_ENVELOPE, units: [aUnitResult({ status: "maybe" })], findings: [{ verdict: "maybe" }] });
    const paths = refused.ok ? [] : refused.error.violations.map((entry) => entry.path);
    expect(paths).toContain("units[0].status");
    expect(paths).toContain("findings[0].verdict");
  });
});

describe("parseCriticResult parses each proposal's refs", () => {
  it("refuses a proposal whose refs are not a canonical tuple, at the proposal's own path", () => {
    const refused = parseCriticResult({
      schemaVersion: 1,
      kind: "security-coverage-critic",
      missingUnits: [{ refs: { surface: "x" }, startingPaths: ["src/a.ts"], ordinaryAttackClassBlock: null, selectedCompanionBlocks: [], excludedBlocks: [] }],
      reassignIds: [],
      confirmedExclusions: [], resolvedPriorLeads: [],
    });
    expect(refused.ok).toBe(false);
    expect(refused.ok ? [] : refused.error.violations.map((entry) => entry.path)).toEqual(["critic.missingUnits[0].refs"]);
  });
});

// --- Each defect is reported once ---

describe("a defect is reported once, wherever it sits", () => {
  const UNSAFE = "../etc/passwd";
  const unsafeEvidence = (agent_id: SecurityAgentId) => ({
    reviewed_paths: [UNSAFE],
    local_checks: [{ ...evidence(agent_id, "x").checks[0], reviewed_paths: [UNSAFE] }],
  });
  const violationsAt = (violations: readonly { path: string; message: string }[], path: string) =>
    violations.filter((entry) => entry.path === path);

  it("names an archived attempt's unsafe reviewed path once, exactly as a live unit's", () => {
    const unit = seed();
    const live = { ...unit, status: "covered" as const, agent_id: HUNTER, ...unsafeEvidence(HUNTER) };
    const archived = {
      ...unit,
      wave: 2,
      attempts: [{
        wave: 1,
        status: "covered" as const,
        agent_id: HUNTER,
        ...unsafeEvidence(HUNTER),
        result_fingerprints: [],
        unresolved: [],
        reassignment_reason: "critic: walk it again",
      }],
    };
    const unsafe = "expected a repository-relative source path";
    const liveViolations = violationsAt(ledgerViolations([live]), "$[0].reviewed_paths[0]");
    const archivedViolations = violationsAt(ledgerViolations([archived]), "$[0].attempts[0].reviewed_paths[0]");
    expect(liveViolations).toEqual([{ path: "$[0].reviewed_paths[0]", message: unsafe }]);
    expect(archivedViolations).toEqual([{ path: "$[0].attempts[0].reviewed_paths[0]", message: unsafe }]);
  });

  const CRITIC: Readonly<Record<string, unknown>> = { schemaVersion: 1, kind: "security-coverage-critic", missingUnits: [], reassignIds: [], confirmedExclusions: [], resolvedPriorLeads: [] };

  it.each([
    ["missingUnits", "expected an array of proposals"],
    ["reassignIds", "expected an array of strings"],
    ["confirmedExclusions", "expected an array of strings"],
    ["resolvedPriorLeads", "expected an array of strings"],
  ])("names a present but non-array critic %s once", (key, message) => {
    const refused = parseCriticResult({ ...CRITIC, [key]: "not-a-list" });
    expect(refused.ok ? [] : refused.error.violations).toEqual([{ path: `critic.${key}`, message }]);
  });

  it.each(["missingUnits", "reassignIds", "confirmedExclusions", "resolvedPriorLeads"])("names a missing critic %s once, as required", (key) => {
    const { [key]: _omitted, ...rest } = CRITIC;
    const refused = parseCriticResult(rest);
    expect(refused.ok ? [] : refused.error.violations).toEqual([{ path: `critic.${key}`, message: "required" }]);
  });
});

// --- One local-check contract, wherever a check arrives ---

describe("a local check is parsed by one contract, on the hunter wire and in a stored ledger", () => {
  const check = (overrides: Record<string, unknown> = {}) => ({ ...evidence(HUNTER, "x").checks[0], ...overrides });
  /** A settled ledger whose one check is `localCheck`, as stored wire data. */
  const settledWith = (localCheck: Record<string, unknown>): unknown => {
    const unit = seed();
    const [settledUnit] = settled(assigned([unit], unit.coverage_id, HUNTER), unit.coverage_id, HUNTER, "tenant-scope/cache-key");
    return [{ ...settledUnit!, local_checks: [localCheck] }];
  };
  const ledgerMessages = (localCheck: Record<string, unknown>) =>
    ledgerViolations(settledWith(localCheck)).filter((entry) => entry.path.startsWith("$[0].local_checks[0]"));
  const wireMessages = (localCheck: Record<string, unknown>) => {
    const parsed = parseUnitResults([aUnitResult({ checks: [localCheck] })]);
    return parsed.ok ? [] : parsed.error.violations.filter((entry) => entry.path.startsWith("units[0].checks[0]"));
  };

  it.each([
    ["a method that is neither source nor local", { method: "manual" }, ".method", "expected source or local"],
    ["a missing method", { method: undefined }, ".method", "expected source or local"],
    ["a key the check shape does not name", { severity: "high" }, ".severity", "unknown field"],
    ["a local check with no receipt", { method: "local", artifact: null }, ".artifact", "a local check must name its receipt"],
    ["a local check citing another owner's artifact", { method: "local", artifact: "agents/security-critic-agent/artifacts/x.txt" }, ".artifact",
      "a local check cites an artifact under its own agent's artifacts root"],
    ["a source check citing an artifact", { artifact: `agents/${HUNTER}/artifacts/x.txt` }, ".artifact", "a source check must use null"],
  ])("refuses %s with the same violation on both paths", (_case, overrides, field, message) => {
    const localCheck = check(overrides);
    expect(ledgerMessages(localCheck)).toContainEqual({ path: `$[0].local_checks[0]${field}`, message });
    expect(wireMessages(localCheck)).toContainEqual({ path: `units[0].checks[0]${field}`, message });
  });

  it("admits a well-formed check on both paths", () => {
    expect(ledgerMessages(check())).toEqual([]);
    expect(wireMessages(check())).toEqual([]);
  });
});

describe("seeds and critic proposals: a malformed optional field is named, never dropped", () => {
  it("refuses a seed key the seed shape does not name, so a misspelling cannot seed another cell", () => {
    const misspelled = parseCoverageSeeds([{ ...aSeed(), lifeCycle: "retention" }]);
    expect(misspelled.ok ? [] : misspelled.error.violations).toContainEqual({ path: "units[0].lifeCycle", message: "unknown field" });
    const camel = parseCoverageSeeds([{ ...aSeed(), selectedCompanionBlocks: ["X.md#y"] }]);
    expect(camel.ok ? [] : camel.error.violations).toContainEqual({ path: "units[0].selectedCompanionBlocks", message: "unknown field" });
  });

  it("refuses a seed lifecycle its canonical refs do not carry", () => {
    // The refs name no lifecycle: honouring the seed's would seed a different
    // cell than its refs identify, and dropping it would seed one it never named.
    expect(refusedPaths(parseCoverageSeeds([{ ...aSeed(), lifecycle: "retention" }]))).toContain("units[0].lifecycle");
    expect(refusedPaths(parseCoverageSeeds([{ ...aSeed({ refs: aRefs({ lifecycle: "retention" }) }), lifecycle: "deletion" }]))).toContain("units[0].lifecycle");
    expect(refusedPaths(parseCoverageSeeds([{ ...aSeed({ refs: aRefs({ lifecycle: "retention" }) }), lifecycle: "retention" }]))).toEqual([]);
  });

  it("refuses a proposal whose ordinary block is not prose, instead of reading it as none", () => {
    const proposal = (ordinaryAttackClassBlock: unknown) => parseCriticResult({
      schemaVersion: 1, kind: "security-coverage-critic", reassignIds: [], confirmedExclusions: [], resolvedPriorLeads: [],
      missingUnits: [{ refs: aSeed().refs, startingPaths: ["src/a.ts"], ordinaryAttackClassBlock, selectedCompanionBlocks: [], excludedBlocks: [] }],
    });
    expect(refusedPaths(proposal(42))).toEqual(["critic.missingUnits[0].ordinaryAttackClassBlock"]);
    expect(refusedPaths(proposal(" "))).toEqual(["critic.missingUnits[0].ordinaryAttackClassBlock"]);
    expect(ok(proposal(null)).missingUnits[0]?.ordinaryAttackClassBlock).toBeNull();
    expect(ok(proposal("ATTACK-CLASSES.md#injection")).missingUnits[0]?.ordinaryAttackClassBlock).toBe("ATTACK-CLASSES.md#injection");
  });
});

describe("the coverage lifecycle has one definition", () => {
  const blockedLedger = (): CoverageLedger => {
    const unit = seed();
    return ok(recordUnitResult(assigned([unit], unit.coverage_id, HUNTER), {
      coverageId: unit.coverage_id, ...evidence(HUNTER, "x"), status: "blocked", fingerprints: [], unresolved: ["the fixture service would not start"], wave: 1,
    }));
  };

  it("keeps a run in progress while a blocked unit awaits a critic's decision", () => {
    const blocked = blockedLedger();
    expect(coverageSettled(blocked)).toBe(false);
    expect(coverageComplete(blocked)).toBe(false);
    expect(runStatusOf(blocked)).toEqual(success({ runStatus: "in_progress", incompleteReason: null }));
  });

  it("takes an incomplete run's reason from the cause its first deferred unit recorded, never inferring one (ADR-0131)", () => {
    const unit = seed();
    const recorded = ok(deferPlannedUnits([unit], { cause: "critic_budget_exhausted", reason: "the admin surface was unreachable" }));
    expect(recorded[0]).toMatchObject({ status: "deferred", deferral_cause: "critic_budget_exhausted", unresolved: ["the admin surface was unreachable"] });
    expect(runStatusOf(recorded)).toEqual(success({ runStatus: "incomplete", incompleteReason: "critic_budget_exhausted" }));
    // A ledger written before causes were typed: a token among the reasons
    // still names the cause; prose alone names none, and nothing is inferred.
    const { deferral_cause: _cause, ...uncaused } = recorded[0] as Extract<CoverageUnit, { status: "deferred" }>;
    const stored = (units: readonly unknown[]): CoverageLedger => ok(parseLedger(JSON.parse(JSON.stringify(units))));
    const legacyToken = stored([{ ...uncaused, unresolved: ["validation_budget_exhausted"] }]);
    expect(runStatusOf(legacyToken)).toEqual(success({ runStatus: "incomplete", incompleteReason: "validation_budget_exhausted" }));
    const legacyProse = stored([uncaused]);
    expect(runStatusOf(legacyProse)).toEqual(failure({ kind: "unattributed-deferrals", coverageIds: [unit.coverage_id] }));
    // Deferring that unit again records its cause; a caused deferral stays settled.
    const recaused = ok(deferUnit(legacyProse, unit.coverage_id, { cause: "validation_budget_exhausted", reason: "out of validation budget" }));
    expect(runStatusOf(recaused)).toEqual(success({ runStatus: "incomplete", incompleteReason: "validation_budget_exhausted" }));
    expect(deferUnit(recaused, unit.coverage_id, { cause: "critic_budget_exhausted", reason: "again" }))
      .toMatchObject({ ok: false, error: { kind: "unit-not-planned" } });
  });

  it("takes the reason from the first deferred unit in ledger order, and names exactly the uncaused units in ledger order (ADR-0131)", () => {
    const ledger = ok(parseCoverageSeeds(nSeeds(4)));
    const ids = ledger.map((unit) => unit.coverage_id);
    // The first cause is neither the last nor the most frequent one.
    const causes = ["validation_budget_exhausted", "critic_budget_exhausted", "critic_budget_exhausted", "critic_budget_exhausted"] as const;
    const caused = ids.reduce((current, id, index) => ok(deferUnit(current, id, { cause: causes[index]!, reason: `gap ${index}` })), ledger);
    expect(runStatusOf(caused)).toEqual(success({ runStatus: "incomplete", incompleteReason: "validation_budget_exhausted" }));
    // Units 1 and 3 lose their cause, as a ledger written before causes were typed.
    const uncaused = ok(parseLedger(JSON.parse(JSON.stringify(caused.map((unit, index) => {
      if (index % 2 === 0) return unit;
      const { deferral_cause: _cause, ...rest } = unit as Extract<CoverageUnit, { status: "deferred" }>;
      return rest;
    })))));
    expect(runStatusOf(uncaused)).toEqual(failure({ kind: "unattributed-deferrals", coverageIds: [ids[1], ids[3]] }));
    // `status` still reports such a run: incomplete, with no reason yet.
    expect(reportedRunStatus(uncaused)).toEqual({ runStatus: "incomplete", incompleteReason: null });
    expect(reportedRunStatus(caused)).toEqual(ok(runStatusOf(caused)));
  });

  it("refuses a deferral cause outside the closed tokens on a stored ledger", () => {
    const deferred = ok(deferPlannedUnits([seed()], { cause: "critic_budget_exhausted", reason: "r" }));
    expect(ledgerViolations(JSON.parse(JSON.stringify([{ ...deferred[0], deferral_cause: "ran_out_of_time" }]))))
      .toEqual([{ path: "$[0].deferral_cause", message: `expected one of ${SECURITY_INCOMPLETE_REASONS.join(", ")}` }]);
  });
});

/** ADR-0203: "never hunted" is settled by someone other than its seeder. */
describe("a not_applicable unit is a gap until a critic confirms it", () => {
  const WHY = "no browser surface";
  /** One excluded unit, and one planned beside it. */
  const excluded = seed({ status: "not_applicable", unresolved: [WHY] });
  const other = seed({ refs: aRefs({ surface: "http:POST /login" }) });
  const id = excluded.coverage_id;
  const merge = (ledger: CoverageLedger, overrides: Partial<CoverageCriticResult>, wave = 2) =>
    mergeCritic(ledger, aCriticResult(overrides), { wave, reassignmentReasons: {} });
  const confirm = (ledger: CoverageLedger, wave = 2) => ok(merge(ledger, { confirmedExclusions: [id] }, wave));
  const OPEN = "coverage ledger still has planned, in-progress or blocked units";
  const UNCONFIRMED = `coverage ledger still has not_applicable units no critic confirmed: ${id} — merge a critic result that lists ` +
    "each in confirmedExclusions (agreed) or reassignIds (hunt it), or record it as a gap with `defer --unit`";

  it("keeps the run open while unconfirmed, and settles it with the critic's wave on record", () => {
    expect(runStatusOf([excluded])).toEqual(success({ runStatus: "in_progress", incompleteReason: null }));
    const merged = confirm([excluded]);
    expect(merged.confirmed).toEqual([id]);
    expect(merged.ledger).toEqual([{ ...excluded, exclusion_confirmed_wave: 2 }]);
    expect(coverageComplete(merged.ledger)).toBe(true);
    expect(ledgerViolations(JSON.parse(JSON.stringify(merged.ledger)))).toEqual([]);
    expect(upstreamValid(merged.ledger)).toBe(true);
  });

  it("names each blocker of its own: open work, unconfirmed exclusions, both, or neither", () => {
    expect(coverageBlockers([excluded])).toEqual([UNCONFIRMED]);
    expect(coverageBlockers([other])).toEqual([OPEN]);
    expect(coverageBlockers(sortLedger([excluded, other]))).toEqual([OPEN, UNCONFIRMED]);
    expect(coverageBlockers(confirm([excluded]).ledger)).toEqual([]);
    expect(coverageBlockers([])).toEqual([OPEN]);
  });

  /** A second excluded unit. */
  const sibling = seed({ refs: aRefs({ surface: "http:POST /login" }), status: "not_applicable", unresolved: [WHY] });

  it("keeps the first confirmation's wave, and reports only what a merge newly confirmed", () => {
    const again = confirm(confirm([excluded], 2).ledger, 5);
    expect(again.ledger[0]).toMatchObject({ exclusion_confirmed_wave: 2 });
    expect(again.confirmed).toEqual([]);
    const both = sortLedger([excluded, sibling]);
    expect(ok(merge(confirm(both).ledger, { confirmedExclusions: [id, sibling.coverage_id] })).confirmed).toEqual([sibling.coverage_id]);
  });

  it("confirms only the exclusions the critic lists", () => {
    expect(coverageBlockers(confirm(sortLedger([excluded, sibling])).ledger)).toEqual([UNCONFIRMED.replace(id, sibling.coverage_id)]);
  });

  it("refuses every id that names no exclusion, at once, and confirms none", () => {
    const refused = merge(sortLedger([excluded, other]), { confirmedExclusions: [other.coverage_id, id, "no::such::cell::x"] });
    expect(refused.ok ? null : refused.error).toEqual({
      kind: "invalid-coverage-operation",
      violations: [
        { path: "confirmedExclusions[0]", message: `${other.coverage_id} is planned; only a not_applicable unit has an exclusion to confirm — leave it out` },
        { path: "confirmedExclusions[2]", message: "unknown coverage ID no::such::cell::x" },
      ],
    });
  });

  it("is planned at the critic's wave when the critic disagrees, with nothing archived and both sides' reasons kept", () => {
    const reassign = (ledger: CoverageLedger, reassignmentReasons: Readonly<Record<string, string>>) =>
      mergeCritic(ledger, aCriticResult({ reassignIds: [id] }), { wave: 3, reassignmentReasons });
    const silent = ok(reassign([excluded], {}));
    expect(silent.reassigned).toEqual([id]);
    expect(silent.ledger).toEqual([{ ...seed(), wave: 3, former_exclusion: { seeder_reasons: [WHY] } }]);
    const OBJECTION = "the admin page renders the title";
    const objected = ok(reassign(confirm([excluded]).ledger, { [id]: OBJECTION })).ledger;
    const kept = { seeder_reasons: [WHY], confirmed_wave: 2, critic_reason: OBJECTION };
    expect(objected).toEqual([{ ...seed(), wave: 3, former_exclusion: kept }]);
    expect(ledgerViolations(JSON.parse(JSON.stringify(objected)))).toEqual([]);
    expect(upstreamValid(objected)).toBe(true);
    // One critic cannot say both of one unit.
    expect(merge([excluded], { reassignIds: [id], confirmedExclusions: [id] }).ok).toBe(false);

    // The record outlives the hunt, the archive of the hunt, and a deferral.
    const hunted = settled(assigned(objected, id, HUNTER, 3), id, HUNTER, "tenant-scope/cache-key", 3);
    expect(hunted[0]).toMatchObject({ status: "candidate", former_exclusion: kept });
    const [again] = ok(mergeCritic(hunted, aCriticResult({ reassignIds: [id] }), { wave: 3, reassignmentReasons: { [id]: "the sink is unread" } })).ledger;
    expect(again).toMatchObject({ status: "planned", wave: 4, former_exclusion: kept, attempts: [{ reassignment_reason: "the sink is unread" }] });
    expect(ok(deferUnit([again!], id, GAP))[0]).toMatchObject({ status: "deferred", former_exclusion: kept });
  });

  it("refuses a reason it cannot record: a blank one, or one for a unit the critic does not reassign", () => {
    const refusal = (reassignIds: readonly string[], reassignmentReasons: Readonly<Record<string, string>>) => {
      const refused = mergeCritic(sortLedger([excluded, other]), aCriticResult({ reassignIds }), { wave: 2, reassignmentReasons });
      return refused.ok ? null : refused.error;
    };
    expect(refusal([id], { [id]: "  " })).toEqual({
      kind: "invalid-coverage-operation",
      violations: [{ path: `reassignmentReasons.${id}`, message: "expected visible prose; leave the entry out when there is no reason to record" }],
    });
    expect(refusal([id], { [id]: "it applies", "x::1": "why", [other.coverage_id]: "why" })).toEqual({
      kind: "invalid-coverage-operation",
      violations: ["x::1", other.coverage_id].map((stray) =>
        ({ path: `reassignmentReasons.${stray}`, message: "the critic does not list this unit in reassignIds; list it there, or leave the reason out" })),
    });
  });

  const GAP = { cause: "critic_budget_exhausted", reason: "no budget for the critic" } as const;

  it("may be recorded as a gap instead, its seeder's reason kept, but not once a critic confirmed it", () => {
    const deferred = ok(deferUnit([excluded], id, GAP));
    expect(deferred).toEqual([{ ...excluded, status: "deferred", unresolved: [GAP.reason], deferral_cause: GAP.cause, former_exclusion: { seeder_reasons: [WHY] } }]);
    expect(runStatusOf(deferred)).toEqual(success({ runStatus: "incomplete", incompleteReason: GAP.cause }));
    expect(ledgerViolations(JSON.parse(JSON.stringify(deferred)))).toEqual([]);
    expect(deferUnit(confirm([excluded]).ledger, id, GAP)).toEqual(failure({ kind: "unit-not-planned", coverageId: id, status: "not_applicable" }));
  });

  it("is left alone when every planned unit is deferred: only a named deferral decides an exclusion", () => {
    const deferred = ok(deferPlannedUnits(sortLedger([excluded, other]), GAP));
    expect(deferred.find((unit) => unit.coverage_id === id)).toEqual(excluded);
    expect(deferred.find((unit) => unit.coverage_id === other.coverage_id)?.status).toBe("deferred");
    expect(coverageBlockers(deferred)).toEqual([UNCONFIRMED]);
  });

  it("holds a former exclusion only on a unit that is no longer excluded, and only with its seeder's reasons", () => {
    const former = { seeder_reasons: [WHY] };
    const paths = (unit: unknown) => ledgerViolations([unit]).map((entry) => entry.path);
    for (const status of ["not_applicable", "out_of_scope"] as const) {
      expect(paths({ ...seed({ status, unresolved: [WHY] }), former_exclusion: former }), status).toEqual(["$[0].former_exclusion"]);
    }
    expect(paths({ ...seed(), former_exclusion: former })).toEqual([]);
    expect(paths({ ...seed(), former_exclusion: { seeder_reasons: [] } })).toEqual(["$[0].former_exclusion.seeder_reasons"]);
    expect(paths({ ...seed(), former_exclusion: { ...former, confirmed_wave: 0 } })).toEqual(["$[0].former_exclusion.confirmed_wave"]);
    expect(paths({ ...seed(), former_exclusion: { ...former, critic_reason: " " } })).toEqual(["$[0].former_exclusion.critic_reason"]);
    expect(paths({ ...seed(), former_exclusion: { ...former, by: "x" } })).toEqual(["$[0].former_exclusion.by"]);
  });

  it("refuses a confirmation on any other status, and a wave that is none", () => {
    expect(ledgerViolations([{ ...other, exclusion_confirmed_wave: 1 }])).toEqual([{ path: "$[0].exclusion_confirmed_wave", message: "unknown field" }]);
    expect(ledgerViolations([{ ...excluded, exclusion_confirmed_wave: 0 }]).map((entry) => entry.path)).toEqual(["$[0].exclusion_confirmed_wave"]);
  });
});

/** ADR-0203: what a seed must spell as the lens index does, an older ledger may
 *  hold in its own words. */
describe("a ledger written before the lens index still reads and still moves", () => {
  const legacy = (): CoverageLedger => {
    const refs = aRefs({ attack_class: "sqli" });
    return ok(parseLedger(JSON.parse(JSON.stringify([{
      ...seed(),
      coverage_id: canonicalCoverageId(refs),
      canonical_refs: refs,
      ...refs,
      ordinary_attack_class_block: "Injection: untrusted input reaching an interpreter.",
      selected_companion_blocks: ["CLIENT-SIDE.md#dom"],
      excluded_blocks: [{ block: "the memory lens", reason: "no native code" }],
    }]))));
  };

  it("hunts, settles and re-plans a unit under a class and blocks no lens defines", () => {
    const [unit] = legacy();
    const id = unit!.coverage_id;
    const done = settled(assigned(legacy(), id, HUNTER), id, HUNTER, "api/x:1");
    const again = ok(mergeCritic(done, aCriticResult({ reassignIds: [id] }), { wave: 2, reassignmentReasons: { [id]: "again" } })).ledger;
    expect(again[0]).toMatchObject({ status: "planned", attack_class: "sqli", ordinary_attack_class_block: "Injection: untrusted input reaching an interpreter." });
    expect(unitsOfFingerprint(again, "api/x:1").map((entry) => entry.coverage_id)).toEqual([id]);
    expect(unitsOfFingerprint(again, "api/x:2")).toEqual([]);
  });

  it("reads, hunts and re-plans a unit that excludes its own ordinary block, and keeps the entry", () => {
    const excluded_blocks = [{ block: "ATTACK-CLASSES.md#injection", reason: "no interpreter" }];
    const stored = ok(parseLedger([{ ...seed(), ordinary_attack_class_block: "ATTACK-CLASSES.md#injection", excluded_blocks }]));
    const id = stored[0]!.coverage_id;
    const done = settled(assigned(stored, id, HUNTER), id, HUNTER, "api/x:1");
    const again = ok(mergeCritic(done, aCriticResult({ reassignIds: [id] }), { wave: 2, reassignmentReasons: { [id]: "again" } })).ledger;
    expect(again[0]).toMatchObject({ status: "planned", excluded_blocks });
    expect(ledgerViolations(JSON.parse(JSON.stringify(again)))).toEqual([]);
    expect(upstreamValid(again)).toBe(true);
  });
});

/** ADR-0203: the refusals themselves are security-lens-index.test.ts's. */
describe("a new unit names its class and blocks as the lens index spells them", () => {
  const BLOCKS = [
    ["ordinary_attack_class_block", "ordinaryAttackClassBlock", "CLIENT-SIDE.md#dom-and-object-state-attack-classes", ""],
    ["selected_companion_blocks", "selectedCompanionBlocks", ["ATTACK-CLASSES.md#injection"], "[0]"],
    ["excluded_blocks", "excludedBlocks", [{ block: "CLIENT-SIDE.md#dom", reason: "none" }], "[0].block"],
  ] as const;

  it.each(BLOCKS)("refuses a %s that names no such block, in a seed and in a proposal (%s)", (seedKey, proposalKey, value, at) => {
    expect(refusedPaths(parseCoverageSeeds([{ ...aSeed(), [seedKey]: value }]))).toEqual([`units[0].${seedKey}${at}`]);
    const proposal = { refs: aRefs(), startingPaths: ["src/a.ts"], ordinaryAttackClassBlock: null, selectedCompanionBlocks: [], excludedBlocks: [], [proposalKey]: value };
    expect(refusedPaths(parseCriticResult({ schemaVersion: 1, kind: "security-coverage-critic", ...aCriticResult(), missingUnits: [proposal] })))
      .toEqual([`critic.missingUnits[0].${proposalKey}${at}`]);
  });

  const critic = (missingUnits: readonly unknown[]) =>
    parseCriticResult({ schemaVersion: 1, kind: "security-coverage-critic", ...aCriticResult(), missingUnits });

  it("refuses a unit that excludes the ordinary block it is hunted under, and only that one", () => {
    const [ordinary, other] = ["ATTACK-CLASSES.md#injection", "ATTACK-CLASSES.md#access-control"].map((block) => ({ block, reason: "none" }));
    const message = "block is also the unit's ordinary attack-class block";
    const seeds = parseCoverageSeeds([aSeed(), { ...aSeed(), ordinary_attack_class_block: ordinary!.block, excluded_blocks: [other, ordinary] }]);
    expect(seeds.ok ? [] : seeds.error.violations).toEqual([{ path: "units[1].excluded_blocks[1].block", message }]);
    const proposed = critic([{ refs: aRefs(), startingPaths: ["src/a.ts"], ordinaryAttackClassBlock: ordinary!.block, excludedBlocks: [other, ordinary] }]);
    expect(proposed.ok ? [] : proposed.error.violations).toEqual([{ path: "critic.missingUnits[0].excludedBlocks[1].block", message }]);
  });

  it("refuses a proposal whose attack class no lens defines", () => {
    expect(refusedPaths(critic([{ refs: aRefs({ attack_class: "sqli" }), startingPaths: ["src/a.ts"] }]))).toEqual(["critic.missingUnits[0].refs.attack_class"]);
  });

  it("reads absent blocks as none, in a seed and in a proposal", () => {
    expect(ok(parseCoverageSeeds([{ refs: aRefs(), starting_paths: ["src/a.ts"] }]))[0])
      .toMatchObject({ ordinary_attack_class_block: null, selected_companion_blocks: [], excluded_blocks: [] });
    expect(ok(critic([{ refs: aRefs(), startingPaths: ["src/a.ts"] }])).missingUnits)
      .toEqual([{ refs: aRefs(), startingPaths: ["src/a.ts"], ordinaryAttackClassBlock: null, selectedCompanionBlocks: [], excludedBlocks: [] }]);
  });

  it("refuses more seeds than a ledger holds, whatever they are", () => {
    const refused = parseCoverageSeeds(Array.from({ length: SECURITY_AUDIT_LIMITS.units + 1 }, () => null));
    expect(refused.ok ? [] : refused.error.violations).toEqual([{ path: "units", message: `exceeds ${SECURITY_AUDIT_LIMITS.units} coverage units` }]);
  });

  it("lists every defect of every seed at once, whichever rule found it", () => {
    const refused = refusedPaths(parseCoverageSeeds([
      { ...aSeed(), refs: aRefs({ attack_class: "sqli" }), selected_companion_blocks: ["X.md#y"] },
      { ...aSeed(), status: "deferred" },
      { ...aSeed(), wave: 0 },
    ]));
    expect(refused).toEqual(["units[0].refs.attack_class", "units[0].selected_companion_blocks[0]", "units[1].unresolved", "units[2].wave"]);
    expect(refusedPaths(parseCoverageSeeds([aSeed(), aSeed(), { ...aSeed(), wave: 0 }]))).toEqual(["units[2].wave", "units"]);
  });
});

describe("an archived attempt's local artifacts are spent as they are read", () => {
  it("names a second check of one archived attempt that cites the artifact its first check spent", () => {
    const unit = seed();
    const artifact = `agents/${HUNTER}/artifacts/repro.txt`;
    const local = { ...evidence(HUNTER, "x").checks[0], method: "local" as const, artifact };
    const attempt = {
      wave: 1, status: "covered" as const, agent_id: HUNTER, reviewed_paths: ["src/reports/controller.ts"],
      local_checks: [local, local], result_fingerprints: [], unresolved: [], reassignment_reason: "critic: again",
    };
    const violations = ledgerViolations([{ ...unit, wave: 2, attempts: [attempt] }]);
    expect(violations).toContainEqual({ path: "$[0].attempts[0].local_checks[1].artifact", message: "an archived artifact cannot be reused" });
  });
});

/**
 * Every transition parses the unit it rebuilds and the ledger it grows, so a
 * transition can never hand back a ledger the next `parseLedger` refuses.
 */
describe("transitions refuse what the next read would refuse", () => {
  /** An archived covered attempt at `wave`, run by `agent`. */
  const attemptAt = (wave: number, agent: SecurityAgentId): CoverageAttempt => ({
    wave,
    status: "covered" as const,
    agent_id: agent,
    reviewed_paths: ["src/reports/controller.ts"],
    local_checks: evidence(agent, "x").checks,
    result_fingerprints: [],
    unresolved: [],
    reassignment_reason: "critic: walk it again",
  });
  /** The owner of a unit's `n`th attempt, as `assignUnits` mints it. */
  const ownerOf = (n: number): SecurityAgentId => (n === 1 ? HUNTER : anAgentId(`${HUNTER}--${n}`));
  const reassign = (ledger: CoverageLedger, coverageId: string) =>
    mergeCritic(ledger, aCriticResult({ reassignIds: [coverageId] }),
      { wave: 2, reassignmentReasons: { [coverageId]: "critic: again" } });

  it("assign refuses a wave that does not follow the unit's archived attempts", () => {
    const unit = seed();
    const reworked: CoverageLedger = [{ ...unit, wave: 3, attempts: [attemptAt(2, HUNTER)] }];
    expect(ledgerViolations(reworked)).toEqual([]);
    for (const wave of [1, 2]) {
      const refused = assignUnits(reworked, [{ coverageId: unit.coverage_id, agentId: HUNTER, wave }]);
      expect(refused.ok ? null : refused.error, `wave ${wave}`).toEqual({
        kind: "invalid-coverage-operation",
        violations: [{ path: "$[0].attempts[0].wave", message: `archived wave must precede current wave ${wave}` }],
      });
    }
    // The wave the unit already holds is the one that follows its history.
    expect(ok(assignUnits(reworked, [{ coverageId: unit.coverage_id, agentId: HUNTER }])).assigned[0]?.wave).toBe(3);
  });

  it("assign refuses the whole batch when one assignment's wave is refused, leaving the ledger as it was", () => {
    const a = seed({ refs: aRefs({ surface: "s1", boundary: "b", subsystem: "s", attack_class: "injection" }) });
    const b = { ...seed({ refs: aRefs({ surface: "s2", boundary: "b", subsystem: "s", attack_class: "access-control" }) }), wave: 3, attempts: [attemptAt(2, HUNTER)] };
    const ledger = sortLedger([a, b]);
    const before = JSON.stringify(ledger);
    const refused = assignUnits(ledger, [
      { coverageId: a.coverage_id, agentId: HUNTER, wave: 1 },
      { coverageId: b.coverage_id, agentId: HUNTER, wave: 2 },
    ]);
    expect(refused.ok).toBe(false);
    expect(refusedPaths(refused as DomainResult<unknown, CoverageError>)).toEqual([`$[${ledger.indexOf(b)}].attempts[0].wave`]);
    expect(JSON.stringify(ledger)).toBe(before);
  });

  it("merge refuses a proposal past the unit ceiling, and accepts the one that reaches it", () => {
    const full = ok(parseCoverageSeeds(nSeeds(SECURITY_AUDIT_LIMITS.units - 1)));
    const proposal = (subsystem: string): CoverageProposal => ({
      refs: aRefs({ subsystem }), startingPaths: ["src/extra.ts"], ordinaryAttackClassBlock: null,
      selectedCompanionBlocks: ["WEB-PROTOCOL-AND-AUTH.md#browser-session-attack-classes"], excludedBlocks: [],
    });
    const critic = (subsystems: readonly string[]): CoverageCriticResult =>
      aCriticResult({ missingUnits: subsystems.map(proposal) });

    const reached = ok(mergeCritic(full, critic(["extra-1"]), { wave: 1, reassignmentReasons: {} }));
    expect(reached.ledger).toHaveLength(SECURITY_AUDIT_LIMITS.units);
    expect(parseLedger(JSON.parse(JSON.stringify(reached.ledger))).ok).toBe(true);

    const refused = mergeCritic(full, critic(["extra-1", "extra-2"]), { wave: 1, reassignmentReasons: {} });
    expect(refused.ok ? null : refused.error).toEqual({
      kind: "invalid-coverage-operation",
      violations: [{ path: "missingUnits", message: `exceeds ${SECURITY_AUDIT_LIMITS.units} coverage units` }],
    });
  });

  it("merge refuses a reassignment that would archive past the attempts ceiling", () => {
    const unit = seed();
    const limit = SECURITY_AUDIT_LIMITS.attemptsPerUnit;
    const history = Array.from({ length: limit }, (_unused, k) => attemptAt(k + 1, ownerOf(k + 1)));
    const atCeiling: CoverageLedger = [{ ...unit, wave: limit + 1, attempts: history }];
    expect(ledgerViolations(atCeiling)).toEqual([]);
    const hunted = settled(assigned(atCeiling, unit.coverage_id, HUNTER, limit + 1), unit.coverage_id, ownerOf(limit + 1), "tenant-scope/cache-key", limit + 1);

    const refused = reassign(hunted, unit.coverage_id);
    expect(refused.ok ? null : refused.error).toEqual({
      kind: "invalid-coverage-operation",
      violations: [{ path: "$[0].attempts", message: "too many archived attempts" }],
    });
  });

  it("merge refuses to archive a hand-built unit its schema refuses, rather than carry it forward", () => {
    const unit = seed();
    const [hunted] = settled(assigned([unit], unit.coverage_id, HUNTER), unit.coverage_id, HUNTER, "tenant-scope/cache-key");
    const drifted: CoverageLedger = [{ ...hunted!, surface: "something else" }];
    // The semantic fields disagree with the refs the id is derived from: the unit is named.
    expect(refusedPaths(reassign(drifted, unit.coverage_id) as DomainResult<unknown, CoverageError>)).toEqual(["$[0]"]);
  });

  it("deferral refuses a hand-built planned unit its schema refuses, rather than carry it forward", () => {
    const unit = seed();
    const drifted: CoverageLedger = [{ ...unit, surface: "something else" }];
    expect(refusedPaths(deferPlannedUnits(drifted, { cause: "critic_budget_exhausted", reason: "r" }))).toEqual(["$[0]"]);
    expect(refusedPaths(deferUnit(drifted, unit.coverage_id, { cause: "critic_budget_exhausted", reason: "r" }) as DomainResult<unknown, CoverageError>))
      .toEqual(["$[0]"]);
    // The unit as seeded defers, through the same parse.
    expect(ledgerViolations(ok(deferUnit([unit], unit.coverage_id, { cause: "critic_budget_exhausted", reason: "r" })))).toEqual([]);
  });

  /**
   * The ledger-wide invariants (sorted, each cell and id once, the unit
   * ceiling) have no single enforcement point: each transition upholds them for
   * what it changes. This is their guard: any run of transitions hands back only
   * ledgers `parseLedger` accepts, whichever of them a step refuses.
   */
  describe("every ledger a run of transitions produces is one parseLedger accepts", () => {
    type InFlightUnit = Extract<CoverageUnit, Readonly<{ status: "in_progress" }>>;
    /** One step of a run. Its choices are indices, read modulo what the ledger
     *  holds when the step runs, so every step names something it can act on. */
    type Step =
      | Readonly<{ kind: "assign"; pick: number }>
      | Readonly<{ kind: "settle"; pick: number; status: TerminalDisposition; tag: number }>
      | Readonly<{ kind: "merge"; wave: number; cells: readonly number[]; reassign: readonly number[]; resolve: readonly number[]; confirm: readonly number[] }>
      | Readonly<{ kind: "defer" }>
      | Readonly<{ kind: "defer-one"; pick: number }>;

    const step: fc.Arbitrary<Step> = fc.oneof(
      fc.record({ kind: fc.constant("assign" as const), pick: fc.nat() }),
      fc.record({ kind: fc.constant("settle" as const), pick: fc.nat(), status: fc.constantFrom(...TERMINAL_DISPOSITIONS), tag: fc.nat({ max: 3 }) }),
      fc.record({
        kind: fc.constant("merge" as const),
        wave: fc.integer({ min: 1, max: 4 }),
        // `nSeeds` fills subsystem-0..k-1: a low index proposes a cell the
        // ledger already holds (deduped), a high one a new cell.
        cells: fc.array(fc.nat({ max: 7 }), { maxLength: 3 }),
        reassign: fc.array(fc.nat(), { maxLength: 2 }),
        resolve: fc.array(fc.nat(), { maxLength: 2 }),
        confirm: fc.array(fc.nat(), { maxLength: 2 }),
      }),
      fc.constant({ kind: "defer" as const }),
      fc.record({ kind: fc.constant("defer-one" as const), pick: fc.nat() }),
    );

    /** A run of 1 to 4 units, any of them seeded as not applicable. */
    const seeded: fc.Arbitrary<CoverageLedger> = fc.array(fc.boolean(), { minLength: 1, maxLength: 4 }).map((excluded) =>
      ok(parseCoverageSeeds(nSeeds(excluded.length).map((plain, index) =>
        (excluded[index] ? { ...plain, status: "not_applicable", unresolved: ["no browser surface"] } : plain)))));

    const pickOf = <T,>(items: readonly T[], pick: number): T | undefined => items[pick % Math.max(items.length, 1)];
    const isInFlight = (unit: CoverageUnit): unit is InFlightUnit => unit.status === "in_progress";
    const isSettled = (unit: CoverageUnit): boolean => TERMINAL_DISPOSITIONS.some((status) => status === unit.status);
    const accepted = (result: DomainResult<CoverageLedger, unknown>): CoverageLedger | null => (result.ok ? result.value : null);

    /** The ledger a step hands back, or null when it refused or had nothing to act on. */
    const applied = (ledger: CoverageLedger, next: Step): CoverageLedger | null =>
      match(next)
        .with({ kind: "assign" }, ({ pick }) => {
          const unit = pickOf(ledger.filter((candidate) => candidate.status === "planned"), pick);
          if (unit === undefined) return null;
          const result = assignUnits(ledger, [{ coverageId: unit.coverage_id, agentId: HUNTER }]);
          return result.ok ? result.value.ledger : null;
        })
        .with({ kind: "settle" }, ({ pick, status, tag }) => {
          const unit = pickOf(ledger.filter(isInFlight), pick);
          if (unit === undefined) return null;
          const fingerprint = `cell-${tag}/finding`;
          return accepted(recordUnitResult(ledger, {
            coverageId: unit.coverage_id,
            wave: unit.wave,
            ...evidence(unit.agent_id, fingerprint),
            status,
            fingerprints: status === "candidate" ? [fingerprint] : [],
            // An even tag leaves a second fact behind, so resolving the lead can
            // succeed; an odd one makes the lead the blocked unit's last fact.
            unresolved: status === "blocked"
              ? [`prior/lead-${tag}`, ...(tag % 2 === 0 ? ["the cache configuration is not in the repository"] : [])]
              : [],
          }));
        })
        .with({ kind: "merge" }, ({ wave, cells, reassign, resolve, confirm }) => {
          const excludedIds = ledger.filter((unit) => unit.status === "not_applicable").map((unit) => unit.coverage_id);
          const settledIds = [...ledger.filter(isSettled).map((unit) => unit.coverage_id), ...excludedIds];
          const reassignIds = reassign.flatMap((pick) => pickOf(settledIds, pick) ?? []);
          const leads = ledger.flatMap((unit) =>
            unit.unresolved.filter((fact) => fact.startsWith("prior/")).map((fact) => ({ fact, owner: unit.coverage_id })));
          const resolved = resolve.flatMap((pick) => pickOf(leads, pick) ?? []);
          const result = mergeCritic(ledger, {
            missingUnits: cells.map((cell) => ({
              refs: aRefs({ subsystem: `subsystem-${cell}` }),
              startingPaths: [`src/subsystem-${cell}/entry.ts`],
              ordinaryAttackClassBlock: null,
              selectedCompanionBlocks: ["WEB-PROTOCOL-AND-AUTH.md#browser-session-attack-classes"],
              excludedBlocks: [],
            })),
            reassignIds,
            confirmedExclusions: confirm.flatMap((pick) => pickOf(excludedIds, pick) ?? []),
            resolvedPriorLeads: resolved.map(({ fact }) => fact),
            stop: false,
          }, {
            wave,
            reassignmentReasons: Object.fromEntries(reassignIds.map((id) => [id, "critic: walk it again"])),
            priorLeadOwners: Object.fromEntries(resolved.map(({ fact, owner }) => [fact, owner])),
          });
          return result.ok ? result.value.ledger : null;
        })
        .with({ kind: "defer" }, () => accepted(deferPlannedUnits(ledger, { cause: "critic_budget_exhausted", reason: "r" })))
        .with({ kind: "defer-one" }, ({ pick }) => {
          const unit = pickOf(ledger, pick);
          return unit === undefined ? null : accepted(deferUnit(ledger, unit.coverage_id, { cause: "critic_budget_exhausted", reason: "r" }));
        })
        .exhaustive();

    it("holds for any run of assign, settle, critic merge and deferral steps", () => {
      const landed = new Set<Step["kind"]>();
      fc.assert(
        fc.property(seeded, fc.array(step, { maxLength: 12 }), (start, steps) => {
          let ledger = start;
          for (const next of steps) {
            const result = applied(ledger, next);
            if (result === null) continue;
            expect(ledgerViolations(JSON.parse(JSON.stringify(result))), next.kind).toEqual([]);
            landed.add(next.kind);
            ledger = result;
          }
        }),
        { numRuns: 300 },
      );
      // Not vacuous: every kind of transition landed at least once.
      expect([...landed].sort()).toEqual(["assign", "defer", "defer-one", "merge", "settle"]);
    });

    it("derives the run status the lifecycle states, for any run: in progress until settled, complete exactly when no gap remains (ADR-0131)", () => {
      fc.assert(
        fc.property(seeded, fc.array(step, { maxLength: 12 }), (start, steps) => {
          const ledger = steps.reduce((current, next) => applied(current, next) ?? current, start);
          const status = ok(runStatusOf(ledger));
          expect(status.runStatus === "in_progress").toBe(!coverageSettled(ledger));
          // Open work, or an exclusion only its seeder vouches for (ADR-0203), keeps the run unsettled; nothing else does.
          expect(coverageSettled(ledger)).toBe(!ledger.some((unit) =>
            ["planned", "in_progress", "blocked"].includes(unit.status)
              || (unit.status === "not_applicable" && unit.exclusion_confirmed_wave === undefined)));
          expect(status.runStatus === "complete").toBe(coverageComplete(ledger));
          // Every deferral these steps make names its cause, so an incomplete run has it.
          if (status.runStatus === "incomplete") expect(status.incompleteReason).toBe("critic_budget_exhausted");
        }),
        { numRuns: 200 },
      );
    });
  });
});
