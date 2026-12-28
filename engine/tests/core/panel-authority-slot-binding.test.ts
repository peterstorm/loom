import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  boundRefutationLens,
  deriveRefutationVerifierBinding,
  parseRefutationPanelAuthority,
  parseRestartableRefutationPanelAuthority,
  type RefutationPanelAuthority,
} from "../../src/core/panel-authority";
import {
  parseAgentRequestAuthority,
  parseAgentRosterSlot,
  parseContextDigest,
  parseOrchestrationRunId,
  parseRequestId,
  parseSlotId,
  type NonEmpty,
  type OrchestrationRunId,
  type SlotId,
} from "../../src/core/orchestration-contract";
import { parseWaveFindingId, type BriefFinding, type ReviewLens, type WaveFindingId } from "../../src/core/review-panel";
import { lowerModelProfile, resolveModelProfile } from "../../src/core/model-profiles";
import { refusal, value } from "../fixtures/parse-result";

/**
 * The slot-to-lens refusals of the refutation panel authority: a slot the
 * roster does not hold, or a slot whose ordinal lies past the paired lens list,
 * is a typed `request-binding-mismatch`, never a lens read as `undefined`.
 */

const hexDigest = (seed: string): string => createHash("sha256").update(seed).digest("hex");
/** The binding the catalog issues the refutation profile under today, so each
 *  minted attempt below passes the issue-mode check without re-spelling a target. */
const harnessBinding = () => {
  const profile = value(resolveModelProfile("refutation"));
  return { pi: lowerModelProfile(profile, "pi"), claude: lowerModelProfile(profile, "claude-code") };
};

function attemptAuthority(runId: OrchestrationRunId, slotId: SlotId, requestId: string, attempt: 1 | 2) {
  return value(parseAgentRequestAuthority({
    runId,
    requestId: value(parseRequestId(requestId)),
    slotId,
    program: "refutation-panel",
    role: "review-verifier-agent",
    attempt,
    modelProfile: "refutation",
    harnessBinding: harnessBinding(),
    requiredSkill: null,
    contextDigest: value(parseContextDigest(hexDigest(`${requestId}:context`))),
    outputSlot: `transcripts/${slotId.replace(/:/g, "-")}-attempt-${attempt}.json`,
  }));
}

const waveId = (raw: string): WaveFindingId => {
  const id = parseWaveFindingId(raw);
  if (id === null) throw new Error(`invalid wave finding id ${raw}`);
  return id;
};

/** What follows the canonical ids of the second verifier: its slot, and its two requests. */
type Suffixes = Readonly<{ slot: string; requests: readonly [string, string] }>;

function panelInput(second: Suffixes = { slot: "", requests: ["", ""] }) {
  const runId = value(parseOrchestrationRunId("run.refutation.slot-binding"));
  const findings: readonly [BriefFinding, ...BriefFinding[]] = [
    { id: waveId("T1:code-reviewer-1"), taskId: "T1", agent: "code-reviewer", severity: "critical", file: "src/a.ts", line: 10, claim: "first claim" },
  ];
  const findingIds = findings.map(({ id }) => id) as unknown as NonEmpty<WaveFindingId>;
  const lenses = ["reproduction", "intent"] as const;
  const verifierSlots = lenses.map((lens, index) => {
    const binding = value(deriveRefutationVerifierBinding(runId, lens as ReviewLens, findingIds));
    const { slot, requests } = index === 1 ? second : { slot: "", requests: ["", ""] };
    const slotId = value(parseSlotId(`${binding.slotId}${slot}`));
    return value(parseAgentRosterSlot(
      attemptAuthority(runId, slotId, `${binding.requestIds[0]}${requests[0]}`, 1),
      attemptAuthority(runId, slotId, `${binding.requestIds[1]}${requests[1]}`, 2),
    ));
  });
  return { runId, findings, lenses, verifierSlots };
}

const refutationAuthority = (): RefutationPanelAuthority => value(parseRefutationPanelAuthority(panelInput()));

const unknownSlot = value(parseSlotId("stranger:9"));

const expectBindingRefusal = (
  result: { readonly ok: true } | { readonly ok: false; readonly error: Readonly<{ kind: string; message: string }> },
  message: string,
) => {
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error.kind).toBe("request-binding-mismatch");
  expect(result.error.message).toContain(message);
};

describe("a restarted verifier (ADR-0204)", () => {
  const TWICE: Suffixes = { slot: ":restart-2", requests: [":restart-2", ":restart-2"] };
  const refused = { ok: false, error: {
    kind: "invalid-authority", message: 'verifier slot 2 for "intent" has non-canonical slot/request identity',
  } };

  it("answers for the lens of the slot it replaced", () => {
    const panel = value(parseRestartableRefutationPanelAuthority(panelInput(TWICE)));
    expect(panel.verifierRoster.orderedSlots.map(({ slotId }) => slotId.endsWith(":restart-2"))).toEqual([false, true]);
    expect(boundRefutationLens(panel, panel.verifierRoster.orderedSlots[1]!.slotId)).toEqual({ ok: true, value: "intent" });
  });

  it("is refused in a panel whose verifiers cannot be restarted, as a Wave Gate's cannot", () => {
    expect(parseRefutationPanelAuthority(panelInput(TWICE))).toEqual(refused);
  });

  it.each<[string, Suffixes]>([
    ["a slot restarted without its requests", { slot: ":restart-1", requests: ["", ""] }],
    ["one request of another restart", { slot: ":restart-2", requests: [":restart-2", ":restart-1"] }],
    ["requests restarted without their slot", { slot: "", requests: [":restart-1", ":restart-1"] }],
    ["another suffix", { slot: ":again", requests: [":again", ":again"] }],
    ["another suffix on a request", { slot: "", requests: [":again", ""] }],
  ])("is refused as %s", (_case, suffixes) => {
    expect(parseRestartableRefutationPanelAuthority(panelInput(suffixes))).toEqual(refused);
  });
});

describe("a verifier of a lens the engine no longer has", () => {
  const RETIRED = "retired-lens";
  const UNKNOWN_LENS = "refutation lenses contain an unknown review lens";
  /** The panel with its second lens retired, that lens's slot and requests under `slot` and `requests`. */
  function refusalOf(slot: string, requests: string): string {
    const { verifierSlots: [first], ...panel } = panelInput();
    const slotId = value(parseSlotId(slot));
    const second = value(parseAgentRosterSlot(attemptAuthority(panel.runId, slotId, `${requests}:1`, 1), attemptAuthority(panel.runId, slotId, `${requests}:2`, 2)));
    return refusal(parseRefutationPanelAuthority({ ...panel, lenses: ["reproduction", RETIRED], verifierSlots: [first, second] })).message;
  }

  it("is refused for its lens alone under the ordinal identity it was issued with", () => {
    expect(refusalOf("verifier:2", "run.refutation.slot-binding:verifier:2")).toBe(UNKNOWN_LENS);
  });

  it("is refused for its identity as well under any other", () => {
    expect(refusalOf("verifier:3", "run.refutation.slot-binding:verifier:3"))
      .toBe(`${UNKNOWN_LENS}; verifier slot 2 for "${RETIRED}" has non-canonical slot/request identity`);
  });
});

describe("refutation panel authority slot binding refuses an unbound slot", () => {
  // Made in each test: a panel that cannot be made then fails that test, not the loading of the file.
  const bound = () => {
    const refutation = refutationAuthority();
    return { refutation, lastVerifier: refutation.verifierRoster.orderedSlots[1]!.slotId };
  };

  it("binds every rostered slot to its positional lens", () => {
    const { refutation, lastVerifier } = bound();
    expect(boundRefutationLens(refutation, lastVerifier)).toEqual({ ok: true, value: refutation.lenses[1] });
  });

  it("refuses a slot the roster does not hold", () => {
    expectBindingRefusal(boundRefutationLens(bound().refutation, unknownSlot), "is bound to no refutation lens");
  });

  it("refuses a rostered slot whose ordinal lies past the paired lenses", () => {
    const { refutation, lastVerifier } = bound();
    expectBindingRefusal(boundRefutationLens({ ...refutation, lenses: [refutation.lenses[0]] }, lastVerifier), "is bound to no refutation lens");
  });
});
