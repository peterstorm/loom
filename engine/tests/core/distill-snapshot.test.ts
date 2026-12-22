/**
 * The pure half of the Distill Snapshot (ADR-0068 §5): what a settlement
 * means for the attempt's bytes and for its snapshot.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  describeDistillSnapshotFailure,
  distillSettlementOutcome,
  distillSnapshotScope,
  settledDistillSnapshotDigests,
  type DistillSnapshotHistory,
  type DistillTrialSettlement,
} from "../../src/core/distill-snapshot";
import { DISTILL_AGENT } from "../../src/core/model-profiles";

const implemented: DistillTrialSettlement = {
  kind: "applied",
  transition: { kind: "implemented", receipt: { transition: "implemented", failureKinds: [] } },
};
const failing = (kind: "retry-required" | "escalation-required", failureKinds: readonly string[]): DistillTrialSettlement =>
  ({ kind: "applied", transition: { kind, receipt: { transition: kind, failureKinds } } });
const blocked: DistillTrialSettlement = {
  kind: "applied",
  transition: {
    kind: "infrastructure-blocked",
    receipt: {
      transition: "infrastructure-blocked",
      failureKinds: ["implementation-observation-unavailable", "environment-fault:transcript-unavailable"],
    },
  },
};
const AGENT_FAULT = "agent-fault:unsafe-write-path: files_modified[0]: ../outside.ts leaves the repository";
const ignored: DistillTrialSettlement = { kind: "ignored" };
const errored: DistillTrialSettlement = { kind: "error" };

describe("distillSettlementOutcome", () => {
  const CHANGED = ["src/a.ts"];
  const KEEP = { kind: "keep" };

  it("keeps the bytes of a settlement that settled implemented, changed or not, and lets its snapshot go", () => {
    expect(distillSettlementOutcome(CHANGED, implemented)).toEqual({ restore: KEEP, retention: "discard" });
    expect(distillSettlementOutcome([], implemented)).toEqual({ restore: KEEP, retention: "discard" });
  });

  it("restores a changed scope a semantic failure would settle, carrying every failure kind, and lets the snapshot go", () => {
    expect(distillSettlementOutcome(CHANGED, failing("retry-required", ["proof:regression-tests-failed"])))
      .toEqual({ restore: { kind: "restore", after: ["proof:regression-tests-failed"] }, retention: "discard" });
    expect(distillSettlementOutcome(CHANGED, failing("escalation-required", ["proof:test-result-missing", "task-byte-scope-violation"])))
      .toEqual({ restore: { kind: "restore", after: ["proof:test-result-missing", "task-byte-scope-violation"] }, retention: "discard" });
  });

  it("keeps an unchanged scope whatever the settlement failed for: there is nothing to write back", () => {
    expect(distillSettlementOutcome([], failing("retry-required", ["task-byte-scope-violation"])))
      .toEqual({ restore: KEEP, retention: "discard" });
  });

  it("keeps a changed scope whose semantic failure names no failure kind: a restore needs a reason", () => {
    expect(distillSettlementOutcome(CHANGED, failing("retry-required", []))).toEqual({ restore: KEEP, retention: "discard" });
  });

  it("neither restores nor lets the snapshot go for an agent fault: its attempt ended before its bytes were read (ADR-0130)", () => {
    for (const kind of ["retry-required", "escalation-required"] as const) {
      expect(distillSettlementOutcome(CHANGED, failing(kind, [AGENT_FAULT]))).toEqual({ restore: KEEP, retention: "keep" });
    }
  });

  it("neither restores nor lets the snapshot go for an infrastructure-blocked, ignored or error settlement: none judged the bytes", () => {
    for (const settlement of [blocked, ignored, errored]) {
      expect(distillSettlementOutcome(CHANGED, settlement)).toEqual({ restore: KEEP, retention: "keep" });
    }
  });

  const failureKind = fc.constantFrom(
    "proof:regression-tests-failed",
    "proof:test-result-missing",
    "proof:untrusted-regression-pass",
    "proof:task-not-completed",
    "task-byte-scope-violation",
  );
  const trialArb: fc.Arbitrary<DistillTrialSettlement> = fc.oneof(
    fc.constant(implemented),
    fc.constant(blocked),
    fc.constant(ignored),
    fc.constant(errored),
    fc.tuple(
      fc.constantFrom("retry-required" as const, "escalation-required" as const),
      fc.uniqueArray(failureKind, { minLength: 1, maxLength: 4 }),
    ).map(([kind, kinds]) => failing(kind, kinds)),
  );
  const semanticFailureKinds = (settlement: DistillTrialSettlement): readonly string[] | null =>
    settlement.kind === "applied" && (settlement.transition.kind === "retry-required" || settlement.transition.kind === "escalation-required")
      ? settlement.transition.receipt.failureKinds
      : null;

  it("property: restore iff the scope changed AND the settlement is a semantic failure; retention never reads the scope", () => {
    fc.assert(fc.property(
      fc.uniqueArray(fc.constantFrom("src/a.ts", "src/b.ts", "src/dir/c.ts"), { maxLength: 3 }),
      trialArb,
      (changed, settlement) => {
        const { restore, retention } = distillSettlementOutcome(changed, settlement);
        const failureKinds = semanticFailureKinds(settlement);
        expect(restore.kind === "restore").toBe(changed.length > 0 && failureKinds !== null);
        if (restore.kind === "restore") expect(restore.after).toEqual(failureKinds);
        expect(retention).toBe(distillSettlementOutcome([], settlement).retention);
        // A settlement that restores always lets its snapshot go once persisted.
        if (restore.kind === "restore") expect(retention).toBe("discard");
      },
    ));
  });

  it("property: registration drops exactly the attempts whose persisted settlement let the snapshot go", () => {
    const applied = fc.constantFrom(implemented, blocked, failing("retry-required", ["proof:regression-tests-failed"]), failing("escalation-required", ["task-byte-scope-violation"]));
    fc.assert(fc.property(fc.array(applied, { maxLength: 6 }), (settlements) => {
      const history = settlements.flatMap((settlement, index) =>
        settlement.kind === "applied"
          ? [{ authorityDigest: `digest-${index}`, transition: settlement.transition.kind, failureKinds: settlement.transition.receipt.failureKinds }]
          : []);
      const released = history
        .filter((_, index) => distillSettlementOutcome([], settlements[index]!).retention === "discard")
        .map(({ authorityDigest }) => authorityDigest);
      expect(settledDistillSnapshotDigests({ agent: DISTILL_AGENT, implementation_attempt_history: history })).toEqual(released);
    }));
  });
});

describe("settledDistillSnapshotDigests", () => {
  const history: DistillSnapshotHistory["implementation_attempt_history"] = [
    { authorityDigest: "a1", transition: "infrastructure-blocked", failureKinds: ["environment-fault:transcript-unavailable"] },
    { authorityDigest: "b2", transition: "retry-required", failureKinds: ["proof:regression-tests-failed"] },
    { authorityDigest: "c3", transition: "escalation-required", failureKinds: ["task-byte-scope-violation"] },
    { authorityDigest: "c3", transition: "escalation-remediated", failureKinds: ["task-byte-scope-violation"] },
    { authorityDigest: "d4", transition: "implemented", failureKinds: [] },
    { authorityDigest: "e5", transition: "retry-required", failureKinds: [AGENT_FAULT] },
  ];

  it("lists each semantically settled attempt once and never an infrastructure-blocked or agent-fault one", () => {
    expect(settledDistillSnapshotDigests({ agent: DISTILL_AGENT, implementation_attempt_history: history }))
      .toEqual(["b2", "c3", "d4"]);
  });

  it("lets go of an agent-fault escalation's snapshot once it is remediated: a remediation restates the fault but records none", () => {
    // The escalation ended on the agent's fault before its bytes were read, so
    // its snapshot is kept; the remediation that binds the same digest settles
    // the lineage, and must release it (rf-339: it once matched the restated
    // `agent-fault:` kind and kept the ref forever).
    const remediated: DistillSnapshotHistory["implementation_attempt_history"] = [
      { authorityDigest: "f6", transition: "escalation-required", failureKinds: [AGENT_FAULT] },
      { authorityDigest: "f6", transition: "escalation-remediated", failureKinds: [AGENT_FAULT] },
    ];
    expect(settledDistillSnapshotDigests({ agent: DISTILL_AGENT, implementation_attempt_history: remediated.slice(0, 1) }))
      .toEqual([]);
    expect(settledDistillSnapshotDigests({ agent: DISTILL_AGENT, implementation_attempt_history: remediated }))
      .toEqual(["f6"]);
  });

  it("is empty for a Distill Task with no history and for any other Task", () => {
    expect(settledDistillSnapshotDigests({ agent: DISTILL_AGENT })).toEqual([]);
    expect(settledDistillSnapshotDigests({ agent: "code-implementer-agent", implementation_attempt_history: history })).toEqual([]);
  });
});

describe("the snapshot scope", () => {
  it("is the attempt baseline's own artifacts, in order, and empty with no baseline", () => {
    expect(distillSnapshotScope([{ artifact: "src/b.ts" }, { artifact: "src/a.ts" }])).toEqual(["src/b.ts", "src/a.ts"]);
    expect(distillSnapshotScope(undefined)).toEqual([]);
  });
});

describe("describeDistillSnapshotFailure", () => {
  it("names each failure's own cause", () => {
    expect(describeDistillSnapshotFailure({ kind: "no-snapshot", ref: "refs/loom/distill/ab" }))
      .toBe("no distill snapshot is stored under refs/loom/distill/ab");
    expect(describeDistillSnapshotFailure({ kind: "git-failed", command: "write-tree", detail: "exited 128: fatal" }))
      .toBe("git write-tree exited 128: fatal");
    expect(describeDistillSnapshotFailure({ kind: "scope-path-failed", path: "src/a.ts", detail: "EACCES" }))
      .toBe("src/a.ts: EACCES");
  });
});
