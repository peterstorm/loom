/**
 * A coupled file set owes one change, not one per member (ADR-0137): an
 * unchanged member of a package manifest's coupled set (ADR-0082) satisfies
 * `declared-artifact-changed` when another member of the same set, also
 * declared by the Task, changed. The record names that member and reads back.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { coupledSetKey } from "../../src/core/coupled-file-sets";
import {
  evaluateTaskProof,
  parseProofEvidence,
  parseTaskProof,
  type FreezeHeldArtifact,
  type ObservedProofEvidence,
  type ProofObligationInput,
} from "../../src/core/proof-obligations";
import { CONFORMANCE_NOT_OWED } from "../../src/core/skeleton/conformance-verdict";
import type { ConformanceViolation, ContractConformance } from "../../src/core/skeleton/types";

const MANIFEST = "package.json";
const LOCKFILE = "bun.lock";
const SOURCE = "src/verify.ts";

const UNIMPLEMENTED: ConformanceViolation = { subject: "verify", reason: "still-unimplemented", remedy: null };

/** A `changed` Task declaring `declaredArtifacts`, owing nothing else that could fail. */
const changedTask = (declaredArtifacts: readonly string[]): ProofObligationInput => ({
  newTestsRequired: false,
  declaredArtifacts,
  declaredArtifactExpectation: "changed",
});

/** A completed attempt that changed `filesModified`, under the given contract observation halves. */
const observed = (
  filesModified: readonly string[],
  conformance: ContractConformance = CONFORMANCE_NOT_OWED,
  heldForFreeze: readonly FreezeHeldArtifact[] = [],
): ObservedProofEvidence => ({ taskCompleted: true, filesModified, contractTask: { conformance, heldForFreeze } });

/** The `declared-artifact-changed` result a Proof holds for `artifact`. */
const resultFor = (proof: ReturnType<typeof evaluateTaskProof>, artifact: string) =>
  proof.results.find(({ obligation }) => obligation.kind === "declared-artifact-changed" && obligation.artifact === artifact);

const failuresOf = (proof: ReturnType<typeof evaluateTaskProof>) => (proof.state === "failed" ? proof.failures : []);

const rescued = (artifact: string, changed: string) => ({
  state: "satisfied",
  obligation: { kind: "declared-artifact-changed", artifact },
  evidence: { kind: "declared-artifact-changed", artifact, basis: { kind: "coupled-set-changed", changed } },
});

const plainChanged = (artifact: string) => ({
  state: "satisfied",
  obligation: { kind: "declared-artifact-changed", artifact },
  evidence: { kind: "declared-artifact-changed", artifact },
});

describe("an unchanged coupled member is satisfied by its set's change (ADR-0137)", () => {
  it("satisfies an unchanged lockfile when the manifest beside it changed, naming the manifest", () => {
    // The live T3 shape: a script-only package.json edit leaves a correct bun.lock byte-identical.
    const proof = evaluateTaskProof(changedTask([MANIFEST, LOCKFILE]), observed([MANIFEST]));
    expect(proof.state).toBe("satisfied");
    expect(resultFor(proof, LOCKFILE)).toEqual(rescued(LOCKFILE, MANIFEST));
    expect(resultFor(proof, MANIFEST)).toEqual(plainChanged(MANIFEST));
  });

  it("satisfies an unchanged manifest when its lockfile changed: the rule is symmetric", () => {
    const proof = evaluateTaskProof(changedTask([MANIFEST, LOCKFILE]), observed([LOCKFILE]));
    expect(proof.state).toBe("satisfied");
    expect(resultFor(proof, MANIFEST)).toEqual(rescued(MANIFEST, LOCKFILE));
    expect(resultFor(proof, LOCKFILE)).toEqual(plainChanged(LOCKFILE));
  });

  it("records both members plainly when both changed", () => {
    const proof = evaluateTaskProof(changedTask([MANIFEST, LOCKFILE]), observed([MANIFEST, LOCKFILE]));
    expect(resultFor(proof, MANIFEST)).toEqual(plainChanged(MANIFEST));
    expect(resultFor(proof, LOCKFILE)).toEqual(plainChanged(LOCKFILE));
  });

  it("fails every member when no member of the set changed, even if the Task changed other files", () => {
    const proof = evaluateTaskProof(changedTask([MANIFEST, LOCKFILE, SOURCE]), observed([SOURCE]));
    expect(failuresOf(proof)).toEqual([
      { kind: "declared-artifact-not-changed", artifact: MANIFEST },
      { kind: "declared-artifact-not-changed", artifact: LOCKFILE },
    ]);
  });

  it("is not rescued by a member of another directory's set", () => {
    const proof = evaluateTaskProof(changedTask([LOCKFILE, "web/package.json"]), observed(["web/package.json"]));
    expect(failuresOf(proof)).toEqual([{ kind: "declared-artifact-not-changed", artifact: LOCKFILE }]);
  });

  it("is not rescued by a member of its set the Task does not declare", () => {
    const proof = evaluateTaskProof(changedTask([LOCKFILE, SOURCE]), observed([MANIFEST, SOURCE]));
    expect(failuresOf(proof)).toEqual([{ kind: "declared-artifact-not-changed", artifact: LOCKFILE }]);
  });

  it("still fails an unchanged artifact that belongs to no coupled set", () => {
    const proof = evaluateTaskProof(changedTask([MANIFEST, LOCKFILE, SOURCE]), observed([MANIFEST]));
    expect(failuresOf(proof)).toEqual([{ kind: "declared-artifact-not-changed", artifact: SOURCE }]);
    expect(resultFor(proof, LOCKFILE)).toEqual(rescued(LOCKFILE, MANIFEST));
  });

  it("still fails a contract violation on a coupled member as contract-violated, ahead of the rescue", () => {
    const conformance: ContractConformance = { kind: "judged", violations: new Map([[LOCKFILE, [UNIMPLEMENTED]]]) };
    const proof = evaluateTaskProof(changedTask([MANIFEST, LOCKFILE]), observed([MANIFEST], conformance));
    expect(failuresOf(proof)).toEqual([
      { kind: "declared-artifact-contract-violated", artifact: LOCKFILE, violations: [UNIMPLEMENTED] },
    ]);
  });

  it("names the first changed member in obligation order when several did", () => {
    const proof = evaluateTaskProof(changedTask([MANIFEST, "yarn.lock", LOCKFILE]), observed([LOCKFILE, "yarn.lock"]));
    expect(resultFor(proof, MANIFEST)).toEqual(rescued(MANIFEST, "yarn.lock"));
  });

  it("records a freeze hold ahead of a coupled rescue when both apply", () => {
    const held: FreezeHeldArtifact = { artifact: LOCKFILE, contract: "CT-1" };
    const proof = evaluateTaskProof(changedTask([MANIFEST, LOCKFILE]), observed([MANIFEST], CONFORMANCE_NOT_OWED, [held]));
    expect(resultFor(proof, LOCKFILE)).toMatchObject({ evidence: { basis: { kind: "held-for-freeze", contract: "CT-1" } } });
  });
});

describe("the coupled-set-changed record reads back (ADR-0137)", () => {
  const evidence = { kind: "declared-artifact-changed", artifact: LOCKFILE, basis: { kind: "coupled-set-changed", changed: MANIFEST } };

  it("round-trips a satisfied and a failed Proof carrying a rescue through the Proof parser", () => {
    const satisfied = evaluateTaskProof(changedTask([MANIFEST, LOCKFILE]), observed([MANIFEST]));
    expect(parseTaskProof(JSON.parse(JSON.stringify(satisfied)))).toEqual({ ok: true, value: satisfied });
    const failed = evaluateTaskProof(changedTask([MANIFEST, LOCKFILE, SOURCE]), observed([MANIFEST]));
    expect(failed.state).toBe("failed");
    expect(parseTaskProof(JSON.parse(JSON.stringify(failed)))).toEqual({ ok: true, value: failed });
  });

  it("round-trips a rescue whose named member failed its contract", () => {
    const conformance: ContractConformance = { kind: "judged", violations: new Map([[MANIFEST, [UNIMPLEMENTED]]]) };
    const proof = evaluateTaskProof(changedTask([MANIFEST, LOCKFILE]), observed([MANIFEST], conformance));
    expect(resultFor(proof, LOCKFILE)).toEqual(rescued(LOCKFILE, MANIFEST));
    expect(parseTaskProof(JSON.parse(JSON.stringify(proof)))).toEqual({ ok: true, value: proof });
  });

  it("parses the evidence exactly, and the bases written before it unchanged", () => {
    expect(parseProofEvidence(evidence)).toEqual({ ok: true, value: evidence });
    const legacy = { kind: "declared-artifact-changed", artifact: LOCKFILE };
    expect(parseProofEvidence(legacy)).toEqual({ ok: true, value: legacy });
    const held = { kind: "declared-artifact-changed", artifact: LOCKFILE, basis: { kind: "held-for-freeze", contract: "CT-1" } };
    expect(parseProofEvidence(held)).toEqual({ ok: true, value: held });
  });

  it("refuses a malformed coupled basis, or one that names no other member of the artifact's set", () => {
    for (const basis of [
      { kind: "coupled-set-changed" },
      { kind: "coupled-set-changed", changed: " " },
      { kind: "coupled-set-changed", changed: 1 },
      { kind: "coupled-set-changed", changed: MANIFEST, extra: true },
      { kind: "coupled-set-changed", changed: MANIFEST, contract: "CT-1" },
      { kind: "coupled-set-changed", changed: LOCKFILE },
      { kind: "coupled-set-changed", changed: "web/package.json" },
      { kind: "coupled-set-changed", changed: SOURCE },
      { kind: "coupled", changed: MANIFEST },
    ]) {
      expect(parseProofEvidence({ ...evidence, basis }).ok, JSON.stringify(basis)).toBe(false);
    }
    expect(parseProofEvidence({ kind: "declared-artifact-changed", artifact: SOURCE, basis: { kind: "coupled-set-changed", changed: MANIFEST } }))
      .toEqual({ ok: false, errors: ["evidence.basis.changed must be another member of the coupled file set of src/verify.ts"] });
    expect(parseProofEvidence({ kind: "declared-artifact-attested", artifact: LOCKFILE, basis: evidence.basis }).ok).toBe(false);
  });

  it("refuses a stored Proof whose rescue names a member it does not declare, or one that did not change", () => {
    type Raw = { results: { obligation: { artifact?: string }; state: string; evidence?: unknown; failure?: unknown }[]; evidence?: unknown[]; failures?: unknown[] };
    const raw = (proof: ReturnType<typeof evaluateTaskProof>): Raw => JSON.parse(JSON.stringify(proof)) as Raw;
    const BASIS_ERROR = "basis.changed must name a declared artifact of the proof that changed";

    // Each member rescued by the other: neither changed.
    const mutual = raw(evaluateTaskProof(changedTask([MANIFEST, LOCKFILE]), observed([MANIFEST])));
    const manifestIndex = mutual.results.findIndex(({ obligation }) => obligation.artifact === MANIFEST);
    const manifestRescue = rescued(MANIFEST, LOCKFILE);
    mutual.results[manifestIndex] = manifestRescue;
    mutual.evidence = mutual.results.map((result) => result.evidence);
    const mutualParsed = parseTaskProof(mutual);
    expect(mutualParsed.ok).toBe(false);
    expect(mutualParsed.ok ? [] : mutualParsed.errors.filter((error) => error.endsWith(BASIS_ERROR))).toHaveLength(2);

    // A rescue by a member the Proof does not declare.
    const undeclared = raw(evaluateTaskProof(changedTask([LOCKFILE, SOURCE]), observed([LOCKFILE, SOURCE])));
    const lockIndex = undeclared.results.findIndex(({ obligation }) => obligation.artifact === LOCKFILE);
    undeclared.results[lockIndex] = rescued(LOCKFILE, MANIFEST);
    undeclared.evidence = undeclared.results.map((result) => result.evidence);
    expect(parseTaskProof(undeclared)).toEqual({ ok: false, errors: [`proof.results[${lockIndex}].evidence.${BASIS_ERROR}`] });

    // A rescue by a member whose own result failed as not changed.
    const unchanged = raw(evaluateTaskProof(changedTask([MANIFEST, LOCKFILE, SOURCE]), observed([SOURCE])));
    const unchangedLock = unchanged.results.findIndex(({ obligation }) => obligation.artifact === LOCKFILE);
    unchanged.results[unchangedLock] = rescued(LOCKFILE, MANIFEST);
    unchanged.failures = unchanged.results.flatMap((result) => (result.state === "failed" ? [result.failure] : []));
    expect(parseTaskProof(unchanged)).toEqual({ ok: false, errors: [`proof.results[${unchangedLock}].evidence.${BASIS_ERROR}`] });
  });
});

describe("coupled-set properties (ADR-0137)", () => {
  const UNIVERSE = ["package.json", "bun.lock", "yarn.lock", "web/package.json", "web/bun.lock", "src/a.ts", "src/b.ts"] as const;

  it("PROPERTY: a declared coupled set passes as a whole iff some declared member changed; an uncoupled artifact iff it changed", () => {
    fc.assert(fc.property(fc.subarray([...UNIVERSE], { minLength: 1 }), fc.subarray([...UNIVERSE]), (declared, changed) => {
      const proof = evaluateTaskProof(changedTask(declared), observed(changed));
      for (const artifact of declared) {
        const key = coupledSetKey(artifact);
        const owed = key === null
          ? changed.includes(artifact)
          : declared.some((member) => coupledSetKey(member) === key && changed.includes(member));
        expect(resultFor(proof, artifact)?.state, `${artifact} of ${JSON.stringify({ declared, changed })}`)
          .toBe(owed ? "satisfied" : "failed");
      }
    }));
  });

  it("PROPERTY: every rescue names a declared member of the artifact's own set that changed, and the Proof reads back", () => {
    fc.assert(fc.property(fc.subarray([...UNIVERSE], { minLength: 1 }), fc.subarray([...UNIVERSE]), (declared, changed) => {
      const proof = evaluateTaskProof(changedTask(declared), observed(changed));
      for (const result of proof.results) {
        if (result.state !== "satisfied" || result.evidence.kind !== "declared-artifact-changed") continue;
        const { artifact, basis } = result.evidence;
        if (basis?.kind !== "coupled-set-changed") continue;
        expect(changed).not.toContain(artifact);
        expect(declared).toContain(basis.changed);
        expect(changed).toContain(basis.changed);
        expect(basis.changed).not.toBe(artifact);
        expect(coupledSetKey(basis.changed)).toBe(coupledSetKey(artifact));
      }
      expect(parseTaskProof(JSON.parse(JSON.stringify(proof)))).toEqual({ ok: true, value: proof });
    }));
  });
});
