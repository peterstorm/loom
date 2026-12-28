import { createHash } from "node:crypto";
import { EXTRACTION_SOURCE } from "../../src/core/accepted-source";
import { legacyStandaloneContext, legacyFixtureReviewerProtocols, standaloneFixtureRegistration } from "../fixtures/standalone-reviewer-protocol";
import { parsedAuthority } from "../../src/handlers/helpers/programs/registration";
import type { IssuedStandaloneReviewerProtocol, ReviewerProtocolAuthorityResolver } from "../../src/core/review-output";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { buildStandaloneFindingBrief, type ReviewLens, type WaveFindingId } from "../../src/core/review-panel";
import {
  acceptedAgentResult,
  createAtomicInitialPublicationClaimPort,
  createInitialBatchPublicationReconciler,
  createInitialPublicationEffectPort,
  createPublicationAuthorityResolver,
  parseArtifactDigest,
  parseArtifactRef,
  parseCompleteRoster,
  parseEffectId,
  parseExactRoster,
  prepareInitialBatchPublicationIntent,
  spawnBatchAction,
  mintAgentRosterSlot,
  restartedIdentity,
  slotRestarts,
  type AcceptedAgentResult,
  type AgentRequestAuthority,
  type AgentRosterSlot,
  type BatchPublishedReceipt,
  type CompleteRoster,
  type OrchestrationRunId,
  type PublicationAuthorityResolver,
  type SpawnRequest,
} from "../../src/core/orchestration-contract";
import { STANDALONE_REVIEW_SUBJECT } from "../../src/core/reviewer-contract";
import {
  aggregateStandaloneReview,
  finalizeStandaloneReview,
  parseStandaloneAggregate,
  proveStandaloneRosterCompletion,
  parseStandaloneRosterCompletionProof,
  type StandaloneRosterCompletionProof,
  STANDALONE_REVIEW_DECLARED_TRANSITIONS,
  isDeclaredStandaloneReviewTransition,
  parseAuthoritativeStandaloneReviewResult,
  reduceStandaloneReviewEvents,
  reduceStandaloneReviewMachine,
  startStandaloneReviewMachine,
  type StandaloneReviewMachineEvent,
  type StandaloneReviewMachineState,
} from "../../src/core/standalone-review";
import { parseSlotRestart, type SlotRestart } from "../../src/core/standalone-slot-restart";
import { parseStandaloneRunState, standaloneRunAuthority } from "../../src/core/standalone-run-authority";
import { agentRequestIdentity } from "../fixtures/agent-request-identity";
import { value } from "../fixtures/parse-result";
import { restartedOver, storedRestart } from "../fixtures/slot-restart";
import {
  bindStandaloneCaptureAuthority,
  captureStandaloneReviewerBytes,
  capturedReviewerResultFromBytes,
  completeStandaloneReviewerCapture,
  fingerprintCapturedReviewerResult,
  parseCapturedReviewerResult,
  type CapturedReviewerResult,
} from "../../src/core/standalone-reviewer-capture";
import { parseStandalonePanelOutcomes, type FrozenStandalonePanelAuthority } from "../../src/core/standalone-refutation-panel";
import { prepareFreshStandaloneReview, prepareStandaloneReview, parseStandaloneReviewAuthority } from "../../src/core/standalone-review-preparation";
import { renderStandaloneReviewSummary, serializeAdjudicatedStandaloneReview, serializeStandaloneAggregate, serializeStandaloneReviewAuthority } from "../../src/core/standalone-review-records";
import { admitStandaloneTranscript } from "../../src/core/standalone-transcript-admission";
import { type FrozenStandaloneReviewAuthority, type StandaloneReviewState } from "../../src/core/standalone-review-model";
import { parseStandaloneReviewScope } from "../../src/core/standalone-review-scope";
import { freezeStandaloneRefutationPanelAuthority, parseStandaloneRefutationCompletion, type StandaloneRefutationCompletionReceipt } from "../../src/core/standalone-refutation-completion";
import { parseStandaloneReviewMachineState, serializeStandaloneReviewMachineState } from "../../src/core/standalone-review-checkpoint";
import {
  deriveRefutationVerifierBinding,
  parseRestartableRefutationPanelAuthority,
  type RefutationPanelAuthority,
} from "../../src/core/panel-authority";
import {
  completePersistentRefutationPanel,
  panelRequestIdentity,
  refutationPanelCheckpoint,
  startPersistentRefutationPanel,
  submitRefutationVerdict,
  type PersistentRefutationPanelEvent,
  type RefutationPanelCheckpoint,
  type RefutationPanelState,
} from "../../src/core/persistent-panel";
import type { NonEmpty } from "../../src/core/orchestration-contract";

const transcript = (critical: string[] = [], advisory: string[] = []) => [
  "### Machine Summary",
  `CRITICAL_COUNT: ${critical.length}`,
  `ADVISORY_COUNT: ${advisory.length}`,
  ...critical.map((claim) => `CRITICAL: ${claim}`),
  ...advisory.map((claim) => `ADVISORY: ${claim}`),
  "",
  "```findings",
  JSON.stringify([
    ...critical.map((claim) => ({ severity: "critical", file: "src/x.ts", line: 3, claim })),
    ...advisory.map((claim) => ({ severity: "advisory", file: "src/x.ts", line: 4, claim })),
  ]),
  "```",
].join("\n");

interface MutablePanelOutcome {
  finding_id: string;
  task_id: string;
  claim: string;
  survives: boolean;
  refuted_by: string[];
  reasoning: string[];
  upheld_by: string[];
  uncertain_from: string[];
}

interface MutablePanelOutcomes {
  lenses: string[];
  threshold: number;
  surviving: number;
  refuted: number;
  outcomes: MutablePanelOutcome[];
}

/**
 * A standalone review state built the way a registered run builds it: the
 * prepared two-reviewer roster (code-reviewer, type-design-analyzer), its
 * captured transcripts in that order, the complete-roster proof, and
 * `aggregateStandaloneReview`.
 */
function canonicalState(outputs: readonly [string, string]): StandaloneReviewState {
  const authority = preparedAuthority();
  const { completion } = completeCapturedRoster(authority, outputs);
  const result = aggregateStandaloneReview({ authority, completion });
  if (!result.ok) throw new Error(result.errors.join("\n"));
  return result.value;
}

function required() {
  const state = canonicalState([
    transcript(["real blocker"], ["small improvement"]),
    transcript(["duplicate wording"]),
  ]);
  if (state.kind !== "requires-refutation") throw new Error("expected criticals");
  return state;
}

/** Only code-reviewer raises findings; the type-design-analyzer transcript is clean. */
function codeReviewerCritical(claim: string) {
  const state = canonicalState([transcript([claim]), transcript()]);
  if (state.kind !== "requires-refutation") throw new Error("critical fixture required");
  return state;
}

describe("standalone review aggregate", () => {
  it("parses, attributes, and preserves findings from every reviewer", () => {
    const state = required();
    expect(state.criticals.map((finding) => finding.id)).toEqual(["code-reviewer-1", "type-design-analyzer-1"]);
    expect(state.aggregate.findings.map((finding) => finding.claim)).toEqual([
      "real blocker", "small improvement", "duplicate wording",
    ]);
  });

  it("fails closed when a reviewer omits its evidence marker", () => {
    const admission = admitIssuedLegacyTranscript(["src/x.ts"], "looks fine");
    expect(admission.ok).toBe(false);
    expect(!admission.ok && admission.problems.join("\n")).toContain("CRITICAL_COUNT marker not found");
  });

  it.each([
    ["absolute", "/tmp/outside.ts", "repository-relative"],
    ["drive-absolute", "C:/outside.ts", "repository-relative"],
    ["traversal", "src/../../outside.ts", "canonical"],
    ["dot alias", "./src/x.ts", "canonical"],
    ["repeated separator", "src//x.ts", "canonical"],
    ["backslash alias", "src\\x.ts", "POSIX"],
    ["newline", "src/bad\npath.ts", "single line without NUL"],
    ["NUL", "src/bad\0path.ts", "NUL"],
  ])("rejects malformed %s scope paths", (_label, scopePath, message) => {
    const result = parseStandaloneReviewScope([scopePath]);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.errors.join("\n")).toContain(message);
  });

  it("rejects duplicate canonical scope paths", () => {
    const result = parseStandaloneReviewScope(["src/x.ts", "src/x.ts"]);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.errors.join("\n")).toContain("must be distinct");
  });

  describe("admitStandaloneTranscript", () => {
    it("admits an in-scope transcript carrying its parsed findings", () => {
      const admission = admitIssuedLegacyTranscript(["src/x.ts"], transcript(["blocker"]));
      expect(admission.ok).toBe(true);
      if (admission.ok) {
        expect(admission.findings.drafts).toHaveLength(1);
        expect(admission.findings.drafts[0]?.claim).toContain("blocker");
      }
    });

    it("names every out-of-scope finding exactly as aggregation does", () => {
      const admission = admitIssuedLegacyTranscript(["src/inside.ts"], transcript(["blocker"]));
      expect(admission.ok).toBe(false);
      if (!admission.ok) {
        expect(admission.problems).toEqual([
          "code-reviewer findings[0].file is outside the frozen review scope: src/x.ts",
        ]);
      }
    });

    it("reports evidence failure with the aggregation prefix", () => {
      const admission = admitIssuedLegacyTranscript(["src/x.ts"], "not a machine summary");
      expect(admission.ok).toBe(false);
      if (!admission.ok) {
        expect(admission.problems.length).toBe(1);
        expect(admission.problems[0]).toContain("code-reviewer: ");
      }
    });

    it("is the exact predicate aggregation uses", () => {
      // The façade rejects a slot for attempt 2 exactly when aggregation would
      // have refused the whole run: an aggregate that fails on a transcript
      // with zero admission problems must be a GLOBAL (cross-agent) error,
      // never a per-transcript one — otherwise the retry path and the
      // aggregate boundary could drift.
      const output = transcript(["in scope blocker"]);
      const admission = admitIssuedLegacyTranscript(["src/x.ts"], output);
      expect(admission.ok).toBe(true);
      expect(canonicalState([output, transcript()]).kind).toBe("requires-refutation");
    });
  });

  it("preserves an honestly unlocated finding while enforcing scope on located findings", () => {
    const output = transcript(["unlocated blocker"]).replace(
      '"file":"src/x.ts"',
      '"file":null',
    );
    expect(canonicalState([output, transcript()]).aggregate.findings[0]?.file).toBeNull();
  });

  it("represents zero criticals as an explicit clean state", () => {
    expect(canonicalState([transcript([], ["small improvement"]), transcript()]).kind).toBe("clean");
  });

  it("round-trips the aggregate through its untrusted boundary", () => {
    const aggregate = required().aggregate;
    const parsed = parseStandaloneAggregate(JSON.parse(serializeStandaloneAggregate(aggregate)));
    expect(parsed).toEqual({ ok: true, value: aggregate });
  });

  /** Promote a stored evidence entry to request-bound with the given profile. */
  const withRequestBoundProfile = (modelProfile: unknown) => {
    const raw = JSON.parse(serializeStandaloneAggregate(required().aggregate));
    expect(raw.reviewer_evidence.length).toBeGreaterThan(0);
    raw.reviewer_evidence[0] = {
      ...raw.reviewer_evidence[0],
      authority_kind: "request-bound",
      model_profile: modelProfile,
      context_digest: "c".repeat(64),
    };
    return raw;
  };

  it("rejects a stored aggregate whose model_profile is outside the closed profile set", () => {
    // aggregate.json is untrusted on-disk input: shape-checking `model_profile`
    // as a non-empty string and casting it to LlmProfileId would type an
    // off-roster value as a member of a finite enum it never belonged to.
    const parsed = parseStandaloneAggregate(withRequestBoundProfile("not-a-real-profile"));
    expect(parsed.ok).toBe(false);
    expect(!parsed.ok && parsed.errors.join("\n")).toContain("model profile must be one of");
  });

  it("rejects a non-string model_profile on request-bound evidence", () => {
    for (const bogus of [null, 42, {}, [], ""]) {
      const parsed = parseStandaloneAggregate(withRequestBoundProfile(bogus));
      expect(parsed.ok, `model_profile ${JSON.stringify(bogus)} must be refused`).toBe(false);
    }
  });

  it("still accepts a request-bound entry naming a real profile", () => {
    expect(parseStandaloneAggregate(withRequestBoundProfile("general-review")).ok).toBe(true);
  });

  it("rejects a stored aggregate tampered with an out-of-scope finding", () => {
    const raw = JSON.parse(serializeStandaloneAggregate(required().aggregate));
    raw.findings[0].file = "src/outside.ts";
    const parsed = parseStandaloneAggregate(raw);
    expect(parsed.ok).toBe(false);
    expect(!parsed.ok && parsed.errors.join("\n")).toContain(
      "aggregate.findings[0].file is outside the frozen review scope: src/outside.ts",
    );
  });

  it("accepts and round-trips a stored aggregate with a null finding location", () => {
    const raw = JSON.parse(serializeStandaloneAggregate(required().aggregate));
    raw.findings[0].file = null;
    raw.findings[0].line = null;
    const parsed = parseStandaloneAggregate(raw);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.findings[0]?.file).toBeNull();
  });
});

describe("standalone brief source invariant", () => {
  it("constructs only canonical standalone subjects", () => {
    const brief = buildStandaloneFindingBrief(required().aggregate);
    expect(brief.taskIds).toEqual([STANDALONE_REVIEW_SUBJECT]);
    expect(brief.findings.every((finding) => finding.taskId === STANDALONE_REVIEW_SUBJECT)).toBe(true);
  });
});

describe("standalone review adjudication", () => {
  it("partitions every critical into surviving or audibly refuted", () => {
    const state = required();
    const raw = {
      lenses: ["reproduction", "intent", "blast-radius"],
      threshold: 2,
      surviving: 1,
      refuted: 1,
      outcomes: state.criticals.map((finding, index) => ({
        finding_id: `${STANDALONE_REVIEW_SUBJECT}:${finding.id}`,
        task_id: STANDALONE_REVIEW_SUBJECT,
        claim: finding.claim,
        survives: index === 0,
        refuted_by: index === 0 ? [] : ["reproduction", "intent"],
        reasoning: index === 0 ? [] : ["cannot trigger", "deliberate"],
        upheld_by: index === 0 ? ["reproduction", "intent"] : ["blast-radius"],
        uncertain_from: index === 0 ? ["blast-radius"] : [],
      })),
    };
    const panel = parseStandalonePanelOutcomes(
      raw,
      state.criticals,
      buildStandaloneFindingBrief(state.aggregate).findings,
      ["reproduction", "intent", "blast-radius"],
    );
    expect(panel.ok).toBe(true);
    if (!panel.ok) return;
    expect(panel.value.outcomes[1]?.refutations).toEqual([
      { lens: "reproduction", reason: "cannot trigger" },
      { lens: "intent", reason: "deliberate" },
    ]);
    const result = finalizeStandaloneReview(state.aggregate, panel.value);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // A given panel is a returned panel: the proven-outcome digest the ready
    // state and publication re-verification share is read from it.
    expect(result.value.panel).toEqual(panel.value);
    expect(result.value.survivingCriticals.map((finding) => finding.claim)).toEqual(["real blocker"]);
    expect(result.value.refutedCriticals[0]?.finding.claim).toBe("duplicate wording");
    expect(result.value.refutedCriticals[0]?.refutations).toEqual([
      { lens: "reproduction", reason: "cannot trigger" },
      { lens: "intent", reason: "deliberate" },
    ]);
    expect(result.value.advisories.map((finding) => finding.claim)).toEqual(["small improvement"]);
  });

  it("rejects missing, foreign, duplicate, or threshold-inconsistent outcomes", () => {
    const state = required();
    const one = state.criticals[0]!;
    const parsed = parseStandalonePanelOutcomes({
      lenses: ["reproduction", "intent", "blast-radius"], threshold: 2,
      outcomes: [{
        finding_id: `${STANDALONE_REVIEW_SUBJECT}:${one.id}`,
        claim: one.claim,
        survives: false,
        refuted_by: ["intent"], reasoning: ["not enough"], upheld_by: [], uncertain_from: [],
      }],
    }, state.criticals, buildStandaloneFindingBrief(state.aggregate).findings, ["reproduction", "intent", "blast-radius"]);
    expect(parsed.ok).toBe(false);
    expect(!parsed.ok && parsed.errors.join("\n")).toContain("must meet threshold");
    expect(!parsed.ok && parsed.errors.join("\n")).toContain("missing critical finding");
  });

  it.each([
    ["canonical claim", (raw: MutablePanelOutcomes) => { raw.outcomes[0]!.claim = "forged claim"; }],
    ["vote partition", (raw: MutablePanelOutcomes) => { raw.outcomes[0]!.upheld_by.push("reproduction"); }],
    ["refutation reasoning", (raw: MutablePanelOutcomes) => { raw.outcomes[1]!.reasoning.pop(); }],
    ["derived counts", (raw: MutablePanelOutcomes) => { raw.surviving = 2; raw.refuted = 0; }],
  ])("rejects a %s mismatch in canonical panel outcomes", (_label, corrupt) => {
    const state = required();
    const panelFindings = buildStandaloneFindingBrief(state.aggregate).findings;
    const raw: MutablePanelOutcomes = {
      lenses: ["reproduction", "intent", "blast-radius"],
      threshold: 2,
      surviving: 1,
      refuted: 1,
      outcomes: state.criticals.map((finding, index) => ({
        finding_id: `${STANDALONE_REVIEW_SUBJECT}:${finding.id}`,
        task_id: STANDALONE_REVIEW_SUBJECT,
        claim: finding.claim,
        survives: index === 0,
        refuted_by: index === 0 ? [] : ["reproduction", "intent"],
        reasoning: index === 0 ? [] : ["cannot trigger", "deliberate"],
        upheld_by: index === 0 ? ["reproduction", "intent"] : ["blast-radius"],
        uncertain_from: index === 0 ? ["blast-radius"] : [],
      })),
    };
    corrupt(raw);

    const parsed = parseStandalonePanelOutcomes(
      raw,
      state.criticals,
      panelFindings,
      ["reproduction", "intent", "blast-radius"],
    );

    expect(parsed.ok).toBe(false);
  });

  it("deep-copies and freezes every nested panel outcome, vote, and refutation record", () => {
    const aggregated = codeReviewerCritical("mutable blocker");
    const finding = aggregated.criticals[0]!;
    const panelFindings = buildStandaloneFindingBrief(aggregated.aggregate).findings;
    const raw: MutablePanelOutcomes = {
      lenses: ["reproduction", "intent"], threshold: 2, surviving: 0, refuted: 1,
      outcomes: [{
        finding_id: `${STANDALONE_REVIEW_SUBJECT}:${finding.id}`,
        task_id: STANDALONE_REVIEW_SUBJECT,
        claim: panelFindings[0]!.claim,
        survives: false,
        refuted_by: ["reproduction", "intent"],
        reasoning: ["cannot reproduce", "contradicts intent"],
        upheld_by: [], uncertain_from: [],
      }],
    };
    const parsed = parseStandalonePanelOutcomes(
      raw, aggregated.criticals, panelFindings, ["reproduction", "intent"],
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    raw.outcomes[0]!.reasoning[0] = "mutated after proof";
    raw.outcomes[0]!.refuted_by.length = 0;
    expect(parsed.value.outcomes[0]?.refutations[0]).toEqual({
      lens: "reproduction", reason: "cannot reproduce",
    });
    expect(Object.isFrozen(parsed.value)).toBe(true);
    expect(Object.isFrozen(parsed.value.outcomes)).toBe(true);
    expect(Object.isFrozen(parsed.value.outcomes[0])).toBe(true);
    expect(Object.isFrozen(parsed.value.outcomes[0]!.refutations)).toBe(true);
    expect(Object.isFrozen(parsed.value.outcomes[0]!.refutations[0])).toBe(true);
    expect(Object.isFrozen(parsed.value.outcomes[0]!.upheldBy)).toBe(true);
    expect(() => (parsed.value.outcomes[0]!.refutations as unknown as Array<{ lens: string; reason: string }>).push({
      lens: "forged", reason: "forged",
    })).toThrow();
  });

  it("accepts sanitized panel claims while retaining the original aggregate claim", () => {
    const aggregated = codeReviewerCritical("the {config} value is unchecked");
    const panelFindings = buildStandaloneFindingBrief(aggregated.aggregate).findings;
    expect(panelFindings[0]?.claim).toBe("the config value is unchecked");
    const raw = {
      lenses: ["reproduction", "intent"], threshold: 2, surviving: 1, refuted: 0,
      outcomes: [{
        finding_id: panelFindings[0]!.id,
        task_id: STANDALONE_REVIEW_SUBJECT,
        claim: panelFindings[0]!.claim,
        survives: true,
        refuted_by: [], reasoning: [], upheld_by: ["reproduction", "intent"], uncertain_from: [],
      }],
    };
    const parsed = parseStandalonePanelOutcomes(
      raw,
      aggregated.criticals,
      panelFindings,
      ["reproduction", "intent"],
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const finalized = finalizeStandaloneReview(aggregated.aggregate, parsed.value);
    expect(finalized.ok).toBe(true);
    if (finalized.ok) {
      expect(finalized.value.survivingCriticals[0]?.claim).toBe("the {config} value is unchecked");
    }
  });

  it("cannot finalize critical findings without a panel", () => {
    const result = finalizeStandaloneReview(required().aggregate, null);
    expect(result).toEqual({ ok: false, errors: ["standalone review has unadjudicated critical findings"] });
  });
});

const reviewerBindings = {
  "code-reviewer": {
    profile: "general-review",
    pi: { harness: "pi", provider: "openai-codex", model: "gpt-5.6-sol", thinking: "high" },
    claude: { harness: "claude-code", model: "sonnet" },
  },
  "type-design-analyzer": {
    profile: "focused-review",
    pi: { harness: "pi", provider: "openai-codex", model: "gpt-5.5", thinking: "high" },
    claude: { harness: "claude-code", model: "sonnet" },
  },
  "comment-analyzer": {
    profile: "focused-review",
    pi: { harness: "pi", provider: "openai-codex", model: "gpt-5.5", thinking: "high" },
    claude: { harness: "claude-code", model: "sonnet" },
  },
} as const;

function rawStandaloneAuthority(role: keyof typeof reviewerBindings, slot: number, attempt: 1 | 2, scope: readonly string[] = ["src/x.ts"]) {
  const binding = reviewerBindings[role];
  return {
    runId: "run.review-1",
    requestId: `request:${slot}:${attempt}`,
    slotId: `slot:${slot}`,
    program: "standalone-review",
    role,
    attempt,
    modelProfile: binding.profile,
    harnessBinding: { pi: binding.pi, claude: binding.claude },
    requiredSkill: null,
    contextDigest: legacyStandaloneContext({ runId: "run.review-1", requestId: `request:${slot}:${attempt}`, role, attempt, requiredSkill: null }, scope).digest,
    outputSlot: `transcripts/slot-${slot}/attempt-${attempt}.raw`,
  };
}

function rawStandaloneRoster() {
  return (["code-reviewer", "type-design-analyzer"] as const).map((role, index) => ({
    slotId: `slot:${index + 1}`,
    attempts: [
      rawStandaloneAuthority(role, index + 1, 1),
      rawStandaloneAuthority(role, index + 1, 2),
    ],
  }));
}

function preparationInput(overrides: Readonly<Record<string, unknown>> = {}) {
  return {
    runId: "run.review-1",
    explicitScope: ["src/x.ts"],
    changedPaths: {
      unstaged: ["src/x.ts"], staged: [], committed: [],
      base_revision: null, head_revision: "0123456789abcdef0123456789abcdef01234567",
    },
    reviewMetadata: {
      requested_kinds: ["types"], docs_only: false, source_or_test_changed: false,
      types_changed: true, comments_changed: false, additions: 1, file_count: 1,
      new_structure: false, languages: ["TypeScript"],
    },
    scopeSafety: [{ path: "src/x.ts", status: "safe" }],
    roster: rawStandaloneRoster(),
    ...overrides,
  };
}

function preparedAuthority(): FrozenStandaloneReviewAuthority {
  const prepared = prepareStandaloneReview(preparationInput());
  expect(prepared.ok).toBe(true);
  if (!prepared.ok) throw new Error(prepared.error.errors.join("; "));
  return prepared.value.authority;
}

function rawRequest(request: AgentRequestAuthority) {
  return {
    authority: request,
    context: {
      digest: request.contextDigest,
      slot: `contexts/${request.contextDigest}.json`,
    },
  };
}

interface ProvenCapturedRoster {
  readonly roster: CompleteRoster<AcceptedAgentResult<CapturedReviewerResult>>;
  readonly completion: StandaloneRosterCompletionProof;
  readonly resolver: PublicationAuthorityResolver;
  readonly reviewerProtocols: ReviewerProtocolAuthorityResolver;
}

/** One issued request's exact output, captured against the artifact its bytes prove. */
function capturedOutput(runId: string, request: SpawnRequest, output: string): CapturedReviewerResult {
  const rawBytes = Buffer.from(output, "utf-8");
  const artifact = parseArtifactRef({
    runId,
    slot: request.authority.outputSlot,
    digest: createHash("sha256").update(rawBytes).digest("hex"),
    byteLength: rawBytes.byteLength,
  });
  expect(artifact.ok).toBe(true);
  if (!artifact.ok) throw new Error(artifact.error.message);
  const captured = capturedReviewerResultFromBytes(artifact.value, rawBytes);
  expect(captured.ok).toBe(true);
  if (!captured.ok) throw new Error(captured.error.message);
  return captured.value;
}

function completeCapturedRoster(
  authority: FrozenStandaloneReviewAuthority,
  outputs: readonly string[],
  completionOrder: readonly number[] = [0, 1],
): ProvenCapturedRoster {
  const requests = authority.roster.orderedSlots.map((slot) => slot.attempts[0]);
  const rawRequests = requests.map(rawRequest);
  const intent = prepareInitialBatchPublicationIntent(authority.runId, "effect:review-batch", rawRequests);
  expect(intent.ok).toBe(true);
  if (!intent.ok) throw new Error(intent.error.message);
  const receipt: BatchPublishedReceipt = {
    schemaVersion: 1,
    kind: "batch-published",
    effectId: intent.value.identity.effectId,
    runId: intent.value.identity.runId,
    requestIds: intent.value.requestIds,
    contextDigests: intent.value.contextDigests,
    issuedRequests: intent.value.issuedRequests,
    publicationDigest: intent.value.identity.publicationDigest,
  };
  const bytes = [...new TextEncoder().encode(JSON.stringify(receipt))];
  const reconciler = createInitialBatchPublicationReconciler(
    createInitialPublicationEffectPort(() => ({ ok: true, value: bytes })),
    createAtomicInitialPublicationClaimPort((claim) => ({
      ok: true,
      value: {
        schemaVersion: 1,
        kind: "initial-publication-claimed",
        key: claim.key,
        identity: claim.identity,
      },
    })),
  );
  const issuance = reconciler(intent.value);
  expect(issuance.ok).toBe(true);
  if (!issuance.ok) throw new Error(issuance.error.message);
  const action = spawnBatchAction(issuance.value, rawRequests);
  expect(action.ok).toBe(true);
  if (!action.ok) throw new Error(action.error.message);
  const issuedBySlot = new Map(action.value.requests.map((request) => [request.authority.slotId, request] as const));
  const accepted = outputs.map((output, index) => {
    const request = issuedBySlot.get(authority.roster.orderedSlots[index]!.slotId) as SpawnRequest;
    const result = acceptedAgentResult(request, capturedOutput(authority.runId, request, output));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  });
  const registration = createPublicationAuthorityResolver(() => ({ ok: true, value: bytes }));
  const exact = parseExactRoster(authority.roster.orderedSlots);
  expect(exact.ok).toBe(true);
  if (!exact.ok) throw new Error("exact roster failed");
  const complete = parseCompleteRoster(
    registration,
    exact.value,
    completionOrder.map((index) => accepted[index]),
    parseCapturedReviewerResult,
  );
  expect(complete.ok).toBe(true);
  if (!complete.ok) throw new Error(complete.error.violations.map(({ kind }) => kind).join(","));
  const reviewerProtocols = legacyFixtureReviewerProtocols(authority, registration, action.value.requests);
  const completion = proveStandaloneRosterCompletion(
    authority,
    registration,
    completionOrder.map((index) => accepted[index]),
    reviewerProtocols,
  );
  expect(completion.ok).toBe(true);
  if (!completion.ok) throw new Error(completion.error.violations.map(({ kind }) => kind).join(","));
  return { roster: complete.value, completion: completion.value, resolver: registration, reviewerProtocols };
}

function admitIssuedLegacyTranscript(scope: readonly string[], output: string) {
  const prepared = prepareStandaloneReview(preparationInput({ explicitScope: scope,
    scopeSafety: scope.map((path) => ({ path, status: "safe" })),
    roster: (["code-reviewer", "type-design-analyzer"] as const).map((role, index) => ({ slotId: `slot:${index + 1}`,
      attempts: [rawStandaloneAuthority(role, index + 1, 1, scope), rawStandaloneAuthority(role, index + 1, 2, scope)] })),
  }));
  if (!prepared.ok) throw new Error(JSON.stringify(prepared));
  const complete = completeCapturedRoster(prepared.value.authority, [transcript(), transcript()]);
  const protocol = complete.reviewerProtocols(prepared.value.initialRequests[0]);
  if (!protocol.ok || protocol.value.subject.kind !== "standalone-review") throw new Error(JSON.stringify(protocol));
  return admitStandaloneTranscript(protocol.value as IssuedStandaloneReviewerProtocol, Buffer.from(output));
}

function registeredFixtureAuthority(authority: FrozenStandaloneReviewAuthority) {
  const parsed = parsedAuthority(standaloneFixtureRegistration(authority));
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.value.registered;
}

function aggregationEntry(authority: FrozenStandaloneReviewAuthority) {
  return (complete: ProvenCapturedRoster) => {
    const awaiting = reduceStandaloneReviewMachine(startStandaloneReviewMachine(authority), {
      kind: "review-batch-published",
      runId: authority.runId,
    });
    if (!awaiting.ok) throw new Error(awaiting.error.message);
    const aggregating = reduceStandaloneReviewMachine(awaiting.value, {
      kind: "complete-roster-proved",
      completion: complete.completion,
    });
    if (!aggregating.ok) throw new Error(aggregating.error.message);
    return aggregating.value;
  };
}

function completedRefutationPanel(
  standaloneAuthority: FrozenStandaloneReviewAuthority,
  aggregate: ReturnType<typeof required>["aggregate"],
  /** The lens whose verifier was restarted once (ADR-0204). */
  restartedLens: string | null = null,
): Readonly<{
  frozen: FrozenStandalonePanelAuthority;
  authority: RefutationPanelAuthority;
  completed: RefutationPanelState;
  checkpoint: RefutationPanelCheckpoint;
  completion: StandaloneRefutationCompletionReceipt;
  resolver: PublicationAuthorityResolver;
}> {
  const panelRunId = "run.refutation-review-1";
  const binding = {
    profile: "refutation",
    pi: { harness: "pi", provider: "openai-codex", model: "gpt-5.6-sol", thinking: "high" },
    claude: { harness: "claude-code", model: "opus" },
  } as const;
  const lenses = ["reproduction", "intent"] as const;
  const brief = buildStandaloneFindingBrief(aggregate);
  // Verifier roster identities are semantic: each slot derives from the run,
  // its lens, and the exact finding set.
  const findingIds = brief.findings.map(({ id }) => id) as unknown as NonEmpty<WaveFindingId>;
  const verifierSlots = lenses.map((lens, index) => {
    const derived = deriveRefutationVerifierBinding(panelRunId as OrchestrationRunId, lens as ReviewLens, findingIds);
    if (!derived.ok) throw new Error(derived.errors.join("; "));
    const restart = lens === restartedLens ? ":restart-1" : "";
    return {
      slotId: `${derived.value.slotId}${restart}`,
      attempts: ([1, 2] as const).map((attempt, attemptIndex) => ({
        runId: panelRunId,
        requestId: `${derived.value.requestIds[attemptIndex]}${restart}`,
        slotId: `${derived.value.slotId}${restart}`,
        program: "refutation-panel",
        role: "review-verifier-agent",
        attempt,
        modelProfile: binding.profile,
        harnessBinding: { pi: binding.pi, claude: binding.claude },
        requiredSkill: null,
        contextDigest: (900 + index * 10 + attempt).toString(16).padStart(64, "0"),
        outputSlot: `transcripts/panel-${index + 1}/attempt-${attempt}.raw`,
      })),
    };
  });
  const parsedAuthority = parseRestartableRefutationPanelAuthority({
    runId: panelRunId,
    findings: brief.findings,
    lenses,
    verifierSlots,
  });
  expect(parsedAuthority.ok).toBe(true);
  if (!parsedAuthority.ok) throw new Error(parsedAuthority.error.message);
  const panelAuthority: RefutationPanelAuthority = parsedAuthority.value;
  const frozen = freezeStandaloneRefutationPanelAuthority({
    standaloneAuthority,
    aggregate,
    panelAuthority,
    threshold: 2,
  });
  expect(frozen.ok).toBe(true);
  if (!frozen.ok) throw new Error(frozen.error.message);

  const requests = panelAuthority.verifierRoster.orderedSlots.map(({ attempts }) => rawRequest(attempts[0]));
  const intent = prepareInitialBatchPublicationIntent(panelRunId, "effect:panel-batch", requests);
  expect(intent.ok).toBe(true);
  if (!intent.ok) throw new Error(intent.error.message);
  const rawReceipt = {
    schemaVersion: 1 as const,
    kind: "batch-published" as const,
    effectId: intent.value.identity.effectId,
    runId: intent.value.identity.runId,
    requestIds: intent.value.requestIds,
    contextDigests: intent.value.contextDigests,
    issuedRequests: intent.value.issuedRequests,
    publicationDigest: intent.value.identity.publicationDigest,
  };
  const publicationBytes = [...new TextEncoder().encode(JSON.stringify(rawReceipt))];
  const reconciler = createInitialBatchPublicationReconciler(
    createInitialPublicationEffectPort(() => ({ ok: true, value: publicationBytes })),
    createAtomicInitialPublicationClaimPort((claim) => ({
      ok: true,
      value: { schemaVersion: 1, kind: "initial-publication-claimed", key: claim.key, identity: claim.identity },
    })),
  );
  const issuance = reconciler(intent.value);
  expect(issuance.ok).toBe(true);
  if (!issuance.ok) throw new Error(issuance.error.message);
  const action = spawnBatchAction(issuance.value, requests);
  expect(action.ok).toBe(true);
  if (!action.ok) throw new Error(action.error.message);
  const resolver = createPublicationAuthorityResolver(() => ({ ok: true, value: publicationBytes }));

  let state = startPersistentRefutationPanel(panelAuthority).state;
  const events: PersistentRefutationPanelEvent[] = [];
  action.value.requests.forEach((request, index) => {
    const submitted = submitRefutationVerdict(
      state,
      resolver,
      panelRequestIdentity(request),
      JSON.stringify({
        criterion: lenses[index],
        verdicts: panelAuthority.findings.map((finding) => ({
          finding_id: finding.id,
          verdict: "refuted",
          reasoning: `${lenses[index]} disproves ${finding.id}`,
        })),
      }), EXTRACTION_SOURCE,
    );
    expect(submitted.ok).toBe(true);
    if (!submitted.ok || submitted.value.recordedEvent === undefined) {
      throw new Error(submitted.ok ? "submitted panel verdict did not record an event" : submitted.error.message);
    }
    events.push(submitted.value.recordedEvent);
    state = submitted.value.state;
  });
  const done = completePersistentRefutationPanel(state, resolver);
  expect(done.ok && done.value.state.stage).toBe("done");
  if (!done.ok || done.value.state.stage !== "done" || done.value.recordedEvent === undefined) {
    throw new Error("completed panel required");
  }
  events.push(done.value.recordedEvent);
  const checkpoint = refutationPanelCheckpoint(done.value.state, events, resolver);
  expect(checkpoint.ok).toBe(true);
  if (!checkpoint.ok) throw new Error(checkpoint.error.message);
  const completion = parseStandaloneRefutationCompletion({
    panelAuthority: frozen.value,
    aggregate,
    completedPanelState: done.value.state,
  });
  expect(completion.ok).toBe(true);
  if (!completion.ok) throw new Error(completion.error.message);
  return {
    frozen: frozen.value,
    authority: panelAuthority,
    completed: done.value.state,
    checkpoint: checkpoint.value,
    completion: completion.value,
    resolver,
  };
}

describe("standalone v1 authority and byte-aware complete-roster aggregation", () => {
  it("derives only the sorted canonical changed-path union when explicit scope is absent", () => {
    const prepared = prepareStandaloneReview(preparationInput({
      explicitScope: undefined,
      changedPaths: {
        unstaged: ["src/z.ts"], staged: ["src/a.ts"], committed: ["src/z.ts"],
        base_revision: "fedcba9876543210fedcba9876543210fedcba98", head_revision: "0123456789abcdef0123456789abcdef01234567",
      },
      scopeSafety: [
        { path: "src/a.ts", status: "safe" },
        { path: "src/z.ts", status: "absent" },
      ],
    }));
    expect(prepared.ok).toBe(true);
    if (prepared.ok) {
      expect(prepared.value.authority.scopeSource).toBe("changed-path-union");
      expect(prepared.value.authority.scope).toEqual(["src/a.ts", "src/z.ts"]);
    }
  });

  it("rejects changed_paths revisions that are not git SHAs, exactly as the sibling boundaries do", () => {
    const branches = prepareStandaloneReview(preparationInput({
      changedPaths: {
        unstaged: ["src/x.ts"], staged: [], committed: [],
        base_revision: "main", head_revision: "HEAD",
      },
    }));
    expect(branches.ok).toBe(false);
    if (!branches.ok) {
      const messages = JSON.stringify(branches.error.errors);
      expect(messages).toContain("base_revision");
      expect(messages).toContain("head_revision");
    }
    const shortSha = prepareStandaloneReview(preparationInput({
      changedPaths: {
        unstaged: ["src/x.ts"], staged: [], committed: [],
        base_revision: null, head_revision: "0123456789abcdef",
      },
    }));
    expect(shortSha.ok).toBe(false);
    const padded = prepareStandaloneReview(preparationInput({
      changedPaths: {
        unstaged: ["src/x.ts"], staged: [], committed: [],
        base_revision: null, head_revision: ` ${"0123456789abcdef0123456789abcdef01234567"}`,
      },
    }));
    expect(padded.ok).toBe(false);
  });

  it("accepts 40-hex and 64-hex revisions and a null base", () => {
    const sha64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const prepared = prepareStandaloneReview(preparationInput({
      changedPaths: {
        unstaged: ["src/x.ts"], staged: [], committed: [],
        base_revision: "fedcba9876543210fedcba9876543210fedcba98", head_revision: sha64,
      },
    }));
    expect(prepared.ok).toBe(true);
  });

  it.each([
    ["empty explicit", { explicitScope: [] }],
    ["traversal", { explicitScope: ["src/../../outside.ts"] }],
    ["external", { explicitScope: ["/tmp/outside.ts"] }],
    ["unsafe", { scopeSafety: [{ path: "src/x.ts", status: "symlink" }] }],
  ])("blocks %s scope rather than broadening it", (_label, override) => {
    const prepared = prepareStandaloneReview(preparationInput(override));
    expect(prepared.ok).toBe(false);
  });

  it("round-trips all frozen v1 authority including request/model/context/output slots", () => {
    const authority = preparedAuthority();
    const parsed = parseStandaloneReviewAuthority(JSON.parse(serializeStandaloneReviewAuthority(authority)));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.roster.orderedSlots.map((slot) => slot.attempts.map((request) => ({
        requestId: request.requestId,
        model: request.modelProfile,
        context: request.contextDigest,
        output: request.outputSlot.path,
      })))).toEqual(authority.roster.orderedSlots.map((slot) => slot.attempts.map((request) => ({
        requestId: request.requestId,
        model: request.modelProfile,
        context: request.contextDigest,
        output: request.outputSlot.path,
      }))));
    }
  });

  it("preserves UTF-8 bytes and canonical roster order independent of completion order", () => {
    const authority = preparedAuthority();
    const first = transcript([], ["snowman ☃"]);
    const second = transcript(["typed blocker"]);
    const complete = completeCapturedRoster(authority, [first, second], [1, 0]);
    const aggregated = aggregateStandaloneReview({ authority, completion: complete.completion });
    expect(aggregated.ok).toBe(true);
    if (!aggregated.ok) return;
    expect(aggregated.value.aggregate.reviewerEvidence.map(({ agent }) => agent)).toEqual([
      "code-reviewer", "type-design-analyzer",
    ]);
    expect(aggregated.value.aggregate.reviewerEvidence[0]?.artifact.byteLength).toBe(Buffer.byteLength(first, "utf-8"));
    expect(aggregated.value.kind).toBe("requires-refutation");
  });

  it("rejects invalid UTF-8 captured bytes before findings parsing", () => {
    const authority = preparedAuthority();
    const complete = completeCapturedRoster(authority, [transcript(), transcript()]);
    const issued = complete.roster.ordered[0]!.issuedRequest;
    const bytes = Buffer.from([0xff, 0xfe, 0x00, 0x61]);
    const artifact = parseArtifactRef({
      runId: authority.runId,
      slot: issued.authority.outputSlot,
      digest: createHash("sha256").update(bytes).digest("hex"),
      byteLength: bytes.byteLength,
    });
    if (!artifact.ok) throw new Error(artifact.error.message);
    const captured = capturedReviewerResultFromBytes(artifact.value, bytes);
    if (!captured.ok) throw new Error(captured.error.message);
    const accepted = acceptedAgentResult(issued, captured.value);
    if (!accepted.ok) throw new Error(accepted.error.message);
    const reproved = proveStandaloneRosterCompletion(authority, complete.resolver, [
      accepted.value,
      complete.roster.ordered[1]!,
    ], complete.reviewerProtocols);
    expect(reproved.ok).toBe(false);
    expect(JSON.stringify(reproved)).toContain("not valid UTF-8");
    expect(JSON.stringify(reproved)).not.toContain("CRITICAL_COUNT marker not found");
  });

  it("fails closed when captured byte metadata is stale", () => {
    const output = transcript();
    const artifact = parseArtifactRef({
      runId: "run.review-1", slot: "transcripts/slot-1/attempt-1.raw",
      digest: "0".repeat(64), byteLength: Buffer.byteLength(output, "utf-8"),
    });
    expect(artifact.ok).toBe(true);
    if (!artifact.ok) return;
    expect(capturedReviewerResultFromBytes(artifact.value, Buffer.from(output, "utf-8")).ok).toBe(false);
  });
});

describe("fresh preparation and request-bound byte capture", () => {
  it("constructs fresh run/roster authority without caller-authored attribution", () => {
    const contexts = [1, 2].map((slot) => ({
      attempts: [
        (slot * 100 + 1).toString(16).padStart(64, "0"),
        (slot * 100 + 2).toString(16).padStart(64, "0"),
      ] as const,
    }));
    const fresh = prepareFreshStandaloneReview({
      ...preparationInput(),
      reviewerContexts: contexts,
    });
    expect(fresh.ok).toBe(true);
    if (!fresh.ok) return;
    expect(fresh.value.authority.reviewers).toEqual(["code-reviewer", "type-design-analyzer"]);
    expect(fresh.value.authority.roster.orderedSlots.map((slot) => ({
      role: slot.attempts[0].role,
      slot: slot.slotId,
      profile: slot.attempts[0].modelProfile,
      outputs: slot.attempts.map((attempt) => attempt.outputSlot.path),
    }))).toEqual([
      {
        role: "code-reviewer",
        slot: "standalone-slot:1:code-reviewer",
        profile: "general-review",
        outputs: [
          "transcripts/standalone-slot:1:code-reviewer/attempt-1.raw",
          "transcripts/standalone-slot:1:code-reviewer/attempt-2.raw",
        ],
      },
      {
        role: "type-design-analyzer",
        slot: "standalone-slot:2:type-design-analyzer",
        profile: "focused-review",
        outputs: [
          "transcripts/standalone-slot:2:type-design-analyzer/attempt-1.raw",
          "transcripts/standalone-slot:2:type-design-analyzer/attempt-2.raw",
        ],
      },
    ]);
    expect(new Set(fresh.value.authority.roster.orderedSlots.flatMap((slot) =>
      slot.attempts.map(({ requestId }) => requestId))).size).toBe(4);
  });

  it("preserves reviewer-specific context preparation failure causes", () => {
    const malformedContexts = [
      { attempts: ["a".repeat(64), "b".repeat(64)] as const },
      { attempts: ["c".repeat(64)] as unknown as readonly [unknown, unknown] },
    ];
    const fresh = prepareFreshStandaloneReview({
      ...preparationInput(),
      reviewerContexts: malformedContexts,
    });
    expect(fresh.ok).toBe(false);
    if (!fresh.ok) {
      expect(fresh.error.errors.join("\n")).toContain("type-design-analyzer");
      expect(fresh.error.errors.join("\n")).toContain("exactly two immutable attempt context digests");
    }
  });

  it("refuses a reviewer context digest that is not a string before minting its requests", () => {
    const fresh = prepareFreshStandaloneReview({
      ...preparationInput(),
      reviewerContexts: [
        { attempts: ["a".repeat(64), "b".repeat(64)] as const },
        { attempts: ["c".repeat(64), 7] as const },
      ],
    });
    expect(fresh.ok).toBe(false);
    if (!fresh.ok) expect(fresh.error.errors).toEqual(["type-design-analyzer: attempt context digests must be strings"]);
  });

  it("resolves all attribution internally from an issued request identity", () => {
    const authority = preparedAuthority();
    const complete = completeCapturedRoster(authority, [transcript(), transcript()]);
    const bound = bindStandaloneCaptureAuthority(authority, complete.roster.ordered.map(({ issuedRequest }) => issuedRequest));
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;
    const issued = complete.roster.ordered[0]!.issuedRequest;
    const bytes = Uint8Array.from([0xff, 0xfe, 0x00, 0x61]);
    const prepared = captureStandaloneReviewerBytes(bound.value, issued.authority.requestId, bytes);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.value.request).toBe(issued.authority);
    expect(prepared.value.intent.runId).toBe(authority.runId);
    expect(prepared.value.intent.request.role).toBe("code-reviewer");
    expect(prepared.value.intent.request.contextDigest).toBe(issued.authority.contextDigest);
    expect(prepared.value.expectedArtifact.slot.path).toBe(issued.authority.outputSlot.path);
    expect(Buffer.from(prepared.value.rawBytes.data, "base64")).toEqual(Buffer.from(bytes));

    const completed = completeStandaloneReviewerCapture(prepared.value, {
      kind: "raw-transcript-captured",
      effectId: prepared.value.intent.effectId,
      runId: authority.runId,
      requestId: issued.authority.requestId,
      artifact: prepared.value.expectedArtifact,
    });
    expect(completed.ok).toBe(true);
    if (completed.ok) {
      expect(completed.value.value.rawBytes.data).toBe(Buffer.from(bytes).toString("base64"));
      expect(JSON.stringify(completed.value.value)).not.toContain("�");
      expect(parseCapturedReviewerResult(completed.value.value).ok).toBe(true);
    }
  });

  it("rejects route mismatch and every capture receipt authority tamper before aggregation", () => {
    const authority = preparedAuthority();
    const complete = completeCapturedRoster(authority, [transcript(), transcript()]);
    const bound = bindStandaloneCaptureAuthority(authority, complete.roster.ordered.map(({ issuedRequest }) => issuedRequest));
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;
    expect(captureStandaloneReviewerBytes(bound.value, "request:foreign", [1]).ok).toBe(false);

    const issued = complete.roster.ordered[0]!.issuedRequest;
    const prepared = captureStandaloneReviewerBytes(bound.value, issued.authority.requestId, [1, 2, 3]);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    const base = {
      kind: "raw-transcript-captured" as const,
      effectId: prepared.value.intent.effectId,
      runId: authority.runId,
      requestId: issued.authority.requestId,
      artifact: prepared.value.expectedArtifact,
    };
    const wrongArtifact = (field: "runId" | "slot" | "digest" | "byteLength") => ({
      ...base.artifact,
      ...(field === "runId" ? { runId: "run.foreign" } : {}),
      ...(field === "slot" ? { slot: "transcripts/foreign.raw" } : {}),
      ...(field === "digest" ? { digest: "0".repeat(64) } : {}),
      ...(field === "byteLength" ? { byteLength: base.artifact.byteLength + 1 } : {}),
    });
    const tampered = [
      { ...base, runId: "run.foreign" },
      { ...base, requestId: "request:foreign" },
      ...(["runId", "slot", "digest", "byteLength"] as const).map((field) => ({ ...base, artifact: wrongArtifact(field) })),
    ];
    for (const receipt of tampered) expect(completeStandaloneReviewerCapture(prepared.value, receipt).ok).toBe(false);
  });
});

describe("LC-2 standalone lifecycle machine", () => {
  it("routes zero criticals directly to finalization and criticals only to refutation", () => {
    const authority = preparedAuthority();
    const enterAggregation = aggregationEntry(authority);

    const cleanRoster = completeCapturedRoster(authority, [transcript(), transcript([], ["small advisory"])], [1, 0]);
    const cleanAggregate = aggregateStandaloneReview({ authority, completion: cleanRoster.completion });
    expect(cleanAggregate.ok && cleanAggregate.value.kind).toBe("clean");
    if (!cleanAggregate.ok) return;
    const ready = reduceStandaloneReviewMachine(enterAggregation(cleanRoster), {
      kind: "aggregate-clean", aggregate: cleanAggregate.value.aggregate,
    });
    expect(ready.ok && ready.value.kind).toBe("ready-to-finalize");

    const criticalRoster = completeCapturedRoster(authority, [transcript(), transcript(["blocker"])], [1, 0]);
    const criticalAggregate = aggregateStandaloneReview({ authority, completion: criticalRoster.completion });
    expect(criticalAggregate.ok && criticalAggregate.value.kind).toBe("requires-refutation");
    if (!criticalAggregate.ok) return;
    const panel = completedRefutationPanel(authority, criticalAggregate.value.aggregate);
    const awaitingRefutation = reduceStandaloneReviewMachine(enterAggregation(criticalRoster), {
      kind: "aggregate-has-criticals",
      aggregate: criticalAggregate.value.aggregate,
      panelAuthority: panel.frozen,
      refutationAuthority: panel.authority,
    });
    expect(awaitingRefutation.ok && awaitingRefutation.value.kind).toBe("awaiting-refutation");
    const criticalLabeledClean = reduceStandaloneReviewMachine(enterAggregation(criticalRoster), {
      kind: "aggregate-clean",
      aggregate: criticalAggregate.value.aggregate,
    });
    expect(criticalLabeledClean.ok).toBe(false);
    if (!criticalLabeledClean.ok) expect(criticalLabeledClean.error.kind).toBe("aggregate-route-mismatch");
  });

  it("rejects a route label that disagrees with the canonical aggregate", () => {
    const authority = preparedAuthority();
    const cleanRoster = completeCapturedRoster(authority, [transcript(), transcript()]);
    const clean = aggregateStandaloneReview({ authority, completion: cleanRoster.completion });
    expect(clean.ok && clean.value.kind).toBe("clean");
    if (!clean.ok) return;
    const started = startStandaloneReviewMachine(authority);
    const awaiting = reduceStandaloneReviewMachine(started, { kind: "review-batch-published", runId: authority.runId });
    if (!awaiting.ok) return;
    const aggregating = reduceStandaloneReviewMachine(awaiting.value, {
      kind: "complete-roster-proved", completion: cleanRoster.completion,
    });
    if (!aggregating.ok) return;
    const criticalRoster = completeCapturedRoster(authority, [transcript(["panel authority source"]), transcript()]);
    const critical = aggregateStandaloneReview({ authority, completion: criticalRoster.completion });
    if (!critical.ok) return;
    const panel = completedRefutationPanel(authority, critical.value.aggregate);
    const mismatched = reduceStandaloneReviewMachine(aggregating.value, {
      kind: "aggregate-has-criticals",
      aggregate: clean.value.aggregate,
      panelAuthority: panel.frozen,
      refutationAuthority: panel.authority,
    });
    expect(mismatched.ok).toBe(false);
    if (!mismatched.ok) expect(mismatched.error.kind).toBe("aggregate-route-mismatch");
  });

  it("requires opaque T2 completed-panel authority; caller panel/result values cannot self-prove", () => {
    const authority = preparedAuthority();
    const roster = completeCapturedRoster(authority, [transcript(["blocker"]), transcript()]);
    const aggregate = aggregateStandaloneReview({ authority, completion: roster.completion });
    if (!aggregate.ok || aggregate.value.kind !== "requires-refutation") throw new Error("critical aggregate required");
    const panel = completedRefutationPanel(authority, aggregate.value.aggregate);
    const started = startStandaloneReviewMachine(authority);
    const awaiting = reduceStandaloneReviewMachine(started, { kind: "review-batch-published", runId: authority.runId });
    if (!awaiting.ok) throw new Error(awaiting.error.message);
    const aggregating = reduceStandaloneReviewMachine(awaiting.value, {
      kind: "complete-roster-proved", completion: roster.completion,
    });
    if (!aggregating.ok) throw new Error(aggregating.error.message);
    const routed = reduceStandaloneReviewMachine(aggregating.value, {
      kind: "aggregate-has-criticals",
      aggregate: aggregate.value.aggregate,
      panelAuthority: panel.frozen,
      refutationAuthority: panel.authority,
    });
    if (!routed.ok || routed.value.kind !== "awaiting-refutation") throw new Error("refutation state required");

    const callerSupplied = reduceStandaloneReviewMachine(routed.value, {
      kind: "refutation-completed",
      panel: panel.completion.panel,
      result: finalizeStandaloneReview(aggregate.value.aggregate, panel.completion.panel),
    } as unknown as StandaloneReviewMachineEvent);
    expect(callerSupplied.ok).toBe(false);

    const persistedReceipt = JSON.parse(JSON.stringify(panel.completion)) as StandaloneRefutationCompletionReceipt;
    expect(reduceStandaloneReviewMachine(routed.value, {
      kind: "refutation-completed",
      completion: persistedReceipt,
    }).ok).toBe(false);
    const forgedReceipt = { ...persistedReceipt, outcomeDigest: "0".repeat(64) } as StandaloneRefutationCompletionReceipt;
    expect(reduceStandaloneReviewMachine(routed.value, {
      kind: "refutation-completed",
      completion: forgedReceipt,
    }).ok).toBe(false);
    const persistedCompletedState = JSON.parse(JSON.stringify(panel.completed)) as RefutationPanelState;
    expect(parseStandaloneRefutationCompletion({
      panelAuthority: panel.frozen,
      aggregate: aggregate.value.aggregate,
      completedPanelState: persistedCompletedState,
    }).ok).toBe(false);
    expect(parseStandaloneRefutationCompletion({
      panelAuthority: panel.frozen,
      aggregate: aggregate.value.aggregate,
      completedPanelState: persistedCompletedState,
      publicationResolver: panel.resolver,
    }).ok).toBe(true);
    const forgedCompletedState = {
      ...persistedCompletedState,
      decision: { ...(persistedCompletedState as Extract<RefutationPanelState, { stage: "done" }>).decision, threshold: 1 },
    } as RefutationPanelState;
    expect(parseStandaloneRefutationCompletion({
      panelAuthority: panel.frozen,
      aggregate: aggregate.value.aggregate,
      completedPanelState: forgedCompletedState,
      publicationResolver: panel.resolver,
    }).ok).toBe(false);
    const emptySlotCompletion = {
      ...persistedCompletedState,
      slots: (persistedCompletedState as Extract<RefutationPanelState, { stage: "done" }>).slots.map((slot, index) =>
        index === 0 ? { slotId: slot.slotId, status: "pending", nextAttempt: 1 } : slot),
    } as unknown as RefutationPanelState;
    expect(parseStandaloneRefutationCompletion({
      panelAuthority: panel.frozen,
      aggregate: aggregate.value.aggregate,
      completedPanelState: emptySlotCompletion,
      publicationResolver: panel.resolver,
    }).ok).toBe(false);

    const ready = reduceStandaloneReviewMachine(routed.value, {
      kind: "refutation-completed",
      completion: panel.completion,
    });
    expect(ready.ok && ready.value.kind).toBe("ready-to-finalize");
    if (!ready.ok || ready.value.kind !== "ready-to-finalize") return;
    const finalizationBeforeMutation = serializeAdjudicatedStandaloneReview(ready.value.result);
    const outcome = panel.completion.panel.outcomes[0]!;
    expect(Object.isFrozen(outcome)).toBe(true);
    expect(Object.isFrozen(outcome.refutations)).toBe(true);
    expect(Object.isFrozen(outcome.refutations[0])).toBe(true);
    expect(Object.isFrozen(outcome.upheldBy)).toBe(true);
    expect(() => (outcome.refutations as unknown as Array<{ lens: string; reason: string }>).push({
      lens: "forged", reason: "post-proof mutation",
    })).toThrow();
    expect(serializeAdjudicatedStandaloneReview(ready.value.result)).toBe(finalizationBeforeMutation);
  });

  it("rejects structurally identical or forged roster-completion values", () => {
    const authority = preparedAuthority();
    const complete = completeCapturedRoster(authority, [transcript(), transcript()]);
    const started = startStandaloneReviewMachine(authority);
    const awaiting = reduceStandaloneReviewMachine(started, { kind: "review-batch-published", runId: authority.runId });
    if (!awaiting.ok || awaiting.value.kind !== "awaiting-results") throw new Error("awaiting state required");

    const structuralClone = structuredClone(complete.completion) as StandaloneRosterCompletionProof;
    expect(aggregateStandaloneReview({ authority, completion: structuralClone }).ok).toBe(false);
    const rehydrated = parseStandaloneRosterCompletionProof(authority, complete.resolver, structuralClone, complete.reviewerProtocols);
    expect(rehydrated.ok).toBe(true);
    if (rehydrated.ok) expect(aggregateStandaloneReview({ authority, completion: rehydrated.value }).ok).toBe(true);
    expect(reduceStandaloneReviewMachine(awaiting.value, {
      kind: "complete-roster-proved",
      completion: structuralClone,
    }).ok).toBe(false);

    const forged = {
      ...complete.completion,
      accepted: complete.completion.accepted.map((entry, index) => index === 0
        ? { ...entry, requestId: "request:forged" }
        : entry),
    } as unknown as StandaloneRosterCompletionProof;
    expect(aggregateStandaloneReview({ authority, completion: forged }).ok).toBe(false);

    const malformed = parseStandaloneRosterCompletionProof(authority, complete.resolver, {}, complete.reviewerProtocols);
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) {
      expect(malformed.error.violations).toEqual([expect.objectContaining({
        kind: "malformed-result-boundary",
        message: expect.stringContaining("persisted standalone roster completion"),
      })]);
      expect(malformed.error.violations).not.toContainEqual({ kind: "empty-roster" });
    }
  });

  it("rejects the full run/agent/request/context/model/output authority tamper matrix before aggregation", () => {
    const authority = preparedAuthority();
    const complete = completeCapturedRoster(authority, [transcript(), transcript()]);
    const started = startStandaloneReviewMachine(authority);
    const awaiting = reduceStandaloneReviewMachine(started, { kind: "review-batch-published", runId: authority.runId });
    if (!awaiting.ok || awaiting.value.kind !== "awaiting-results") throw new Error("awaiting state required");
    const original = complete.roster.ordered[0]!;
    const changedAuthorities = [
      { ...original.authority, runId: "run.foreign" },
      { ...original.authority, role: "type-design-analyzer" },
      { ...original.authority, requestId: "request:foreign" },
      { ...original.authority, contextDigest: "f".repeat(64) },
      { ...original.authority, modelProfile: "focused-review" },
      { ...original.authority, outputSlot: { kind: "fixed-artifact-slot", path: "transcripts/foreign.raw" } },
      {
        ...original.authority,
        harnessBinding: { ...original.authority.harnessBinding, claude: { harness: "claude-code", model: "opus" } },
      },
    ];
    for (const changed of changedAuthorities) {
      const tampered = { ...original, authority: changed } as unknown as AcceptedAgentResult<CapturedReviewerResult>;
      expect(reduceStandaloneReviewMachine(awaiting.value, { kind: "result-accepted", result: tampered }).ok).toBe(false);
    }
  });

  it("retains the canonical accepted payload/artifact fingerprint across complete-roster proof", () => {
    const authority = preparedAuthority();
    const complete = completeCapturedRoster(authority, [transcript([], ["accepted"]), transcript()]);
    const started = startStandaloneReviewMachine(authority);
    const awaiting = reduceStandaloneReviewMachine(started, { kind: "review-batch-published", runId: authority.runId });
    if (!awaiting.ok || awaiting.value.kind !== "awaiting-results") throw new Error("awaiting state required");
    const accepted = reduceStandaloneReviewMachine(awaiting.value, {
      kind: "result-accepted", result: complete.roster.ordered[0]!,
    });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok || accepted.value.kind !== "awaiting-results") return;

    const request = complete.roster.ordered[0]!.issuedRequest;
    const replacementText = transcript([], ["payload was swapped"]);
    const bytes = Buffer.from(replacementText, "utf-8");
    const replacementArtifact = parseArtifactRef({
      runId: authority.runId,
      slot: request.authority.outputSlot,
      digest: createHash("sha256").update(bytes).digest("hex"),
      byteLength: bytes.byteLength,
    });
    expect(replacementArtifact.ok).toBe(true);
    if (!replacementArtifact.ok) return;
    const replacementPayload = capturedReviewerResultFromBytes(replacementArtifact.value, Buffer.from(replacementText, "utf-8"));
    expect(replacementPayload.ok).toBe(true);
    if (!replacementPayload.ok) return;
    expect(fingerprintCapturedReviewerResult(replacementPayload.value)).not.toBe(
      fingerprintCapturedReviewerResult(complete.roster.ordered[0]!.value),
    );
    const replacement = acceptedAgentResult(request, replacementPayload.value);
    expect(replacement.ok).toBe(true);
    if (!replacement.ok) return;
    const forgedCompletion = {
      ...complete.completion,
      accepted: complete.completion.accepted.map((entry, index) => index === 0
        ? { ...entry, payloadFingerprint: fingerprintCapturedReviewerResult(replacement.value.value) }
        : entry),
    } as unknown as StandaloneRosterCompletionProof;
    const rejected = reduceStandaloneReviewMachine(accepted.value, {
      kind: "complete-roster-proved", completion: forgedCompletion,
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error.message).toContain("opaque roster-completion proof");
  });

  it("rehydrates durable authority at aggregating, refutation, finalization, and publication boundaries", () => {
    const authority = preparedAuthority();
    const enterAggregation = aggregationEntry(authority);
    const reload = (state: Parameters<typeof serializeStandaloneReviewMachineState>[0], resolver: PublicationAuthorityResolver) => {
      const parsed = parseStandaloneReviewMachineState(
        JSON.parse(serializeStandaloneReviewMachineState(state)),
        resolver,
        legacyFixtureReviewerProtocols(authority, resolver, "completion" in state ? state.completion.results.map(({ issuedRequest }) => issuedRequest) : []),
        registeredFixtureAuthority(authority),
      );
      expect(parsed.ok, parsed.ok ? "" : parsed.error.message).toBe(true);
      if (!parsed.ok) throw new Error(parsed.error.message);
      return parsed.value;
    };

    const cleanRoster = completeCapturedRoster(authority, [transcript(), transcript([], ["durable advisory"])]);
    const awaitingResults = reduceStandaloneReviewMachine(startStandaloneReviewMachine(authority), {
      kind: "review-batch-published", runId: authority.runId,
    });
    if (!awaitingResults.ok) throw new Error(awaitingResults.error.message);
    const partiallyAccepted = reduceStandaloneReviewMachine(awaitingResults.value, {
      kind: "result-accepted", result: cleanRoster.roster.ordered[0]!,
    });
    if (!partiallyAccepted.ok) throw new Error(partiallyAccepted.error.message);
    const reloadedPartial = reload(partiallyAccepted.value, cleanRoster.resolver);
    expect(reloadedPartial.accepted).toEqual(partiallyAccepted.value.accepted);
    expect(reloadedPartial.pending).toEqual(partiallyAccepted.value.pending);
    const cleanAggregate = aggregateStandaloneReview({ authority, completion: cleanRoster.completion });
    if (!cleanAggregate.ok) throw new Error(cleanAggregate.errors.join("; "));
    const reloadedAggregating = reload(enterAggregation(cleanRoster), cleanRoster.resolver);
    expect(reloadedAggregating.kind).toBe("aggregating");
    const ready = reduceStandaloneReviewMachine(reloadedAggregating, {
      kind: "aggregate-clean", aggregate: cleanAggregate.value.aggregate,
    });
    if (!ready.ok || ready.value.kind !== "ready-to-finalize") throw new Error("ready state required");
    const reloadedReady = reload(ready.value, cleanRoster.resolver);
    expect(reloadedReady.kind).toBe("ready-to-finalize");
    if (reloadedReady.kind !== "ready-to-finalize") return;
    const result = JSON.parse(serializeAdjudicatedStandaloneReview(reloadedReady.result));
    const receipt = {
      kind: "artifact-set-published" as const,
      effectId: reloadedReady.publicationIntent.effectId,
      runId: authority.runId,
      artifacts: reloadedReady.publicationIntent.artifacts,
    };
    const done = reduceStandaloneReviewMachine(reloadedReady, { kind: "result-published", result, receipt });
    if (!done.ok || done.value.kind !== "done") throw new Error("done state required");
    const reloadedDone = reload(done.value, cleanRoster.resolver);
    expect(reloadedDone.kind).toBe("done");

    const criticalRoster = completeCapturedRoster(authority, [transcript(["restart blocker"]), transcript()]);
    const criticalAggregate = aggregateStandaloneReview({ authority, completion: criticalRoster.completion });
    if (!criticalAggregate.ok || criticalAggregate.value.kind !== "requires-refutation") {
      throw new Error("critical aggregate required");
    }
    const panel = completedRefutationPanel(authority, criticalAggregate.value.aggregate);
    const awaitingRefutation = reduceStandaloneReviewMachine(enterAggregation(criticalRoster), {
      kind: "aggregate-has-criticals",
      aggregate: criticalAggregate.value.aggregate,
      panelAuthority: panel.frozen,
      refutationAuthority: panel.authority,
    });
    if (!awaitingRefutation.ok || awaitingRefutation.value.kind !== "awaiting-refutation") {
      throw new Error("awaiting refutation required");
    }
    const reloadedRefutation = reload(awaitingRefutation.value, criticalRoster.resolver);
    expect(reloadedRefutation.kind).toBe("awaiting-refutation");
    const rehydratedPanelCompletion = parseStandaloneRefutationCompletion({
      panelAuthority: panel.frozen,
      aggregate: criticalAggregate.value.aggregate,
      completedPanelState: JSON.parse(JSON.stringify(panel.completed)),
      publicationResolver: panel.resolver,
    });
    if (!rehydratedPanelCompletion.ok) throw new Error(rehydratedPanelCompletion.error.message);
    const criticalReady = reduceStandaloneReviewMachine(reloadedRefutation, {
      kind: "refutation-completed", completion: rehydratedPanelCompletion.value,
    });
    expect(criticalReady.ok && criticalReady.value.kind,
      criticalReady.ok ? "unexpected state" : criticalReady.error.message).toBe("ready-to-finalize");
    if (criticalReady.ok) {
      const durableResolver: PublicationAuthorityResolver = (claim) => {
        const panelResolution = panel.resolver(claim);
        return panelResolution.ok ? panelResolution : criticalRoster.resolver(claim);
      };
      expect(reload(criticalReady.value, durableResolver).kind).toBe("ready-to-finalize");
    }
  });

  it("replays a canonical T2 panel checkpoint and round-trips critical-bearing standalone done", () => {
    const authority = preparedAuthority();
    const roster = completeCapturedRoster(authority, [transcript(["durable blocker"]), transcript()]);
    const aggregate = aggregateStandaloneReview({ authority, completion: roster.completion });
    if (!aggregate.ok || aggregate.value.kind !== "requires-refutation") {
      throw new Error("critical aggregate required");
    }
    const panel = completedRefutationPanel(authority, aggregate.value.aggregate);
    const awaitingResults = reduceStandaloneReviewMachine(startStandaloneReviewMachine(authority), {
      kind: "review-batch-published", runId: authority.runId,
    });
    if (!awaitingResults.ok) throw new Error(awaitingResults.error.message);
    const aggregating = reduceStandaloneReviewMachine(awaitingResults.value, {
      kind: "complete-roster-proved", completion: roster.completion,
    });
    if (!aggregating.ok) throw new Error(aggregating.error.message);
    const awaitingRefutation = reduceStandaloneReviewMachine(aggregating.value, {
      kind: "aggregate-has-criticals",
      aggregate: aggregate.value.aggregate,
      panelAuthority: panel.frozen,
      refutationAuthority: panel.authority,
    });
    if (!awaitingRefutation.ok || awaitingRefutation.value.kind !== "awaiting-refutation") {
      throw new Error("awaiting-refutation state required");
    }

    const canonicalCompletion = parseStandaloneRefutationCompletion({
      panelAuthority: panel.frozen,
      aggregate: aggregate.value.aggregate,
      completedPanelState: JSON.parse(JSON.stringify(panel.checkpoint)),
      publicationResolver: panel.resolver,
    });
    expect(canonicalCompletion.ok, canonicalCompletion.ok ? "" : canonicalCompletion.error.message).toBe(true);
    if (!canonicalCompletion.ok) return;
    expect(canonicalCompletion.value.completedPanelCheckpoint).toEqual(panel.checkpoint);

    const ready = reduceStandaloneReviewMachine(awaitingRefutation.value, {
      kind: "refutation-completed",
      completion: canonicalCompletion.value,
    });
    expect(ready.ok && ready.value.kind, ready.ok ? "unexpected state" : ready.error.message).toBe("ready-to-finalize");
    if (!ready.ok || ready.value.kind !== "ready-to-finalize") return;
    const durableResolver: PublicationAuthorityResolver = (claim) => {
      const panelResolution = panel.resolver(claim);
      return panelResolution.ok ? panelResolution : roster.resolver(claim);
    };
    const reloadedReady = parseStandaloneReviewMachineState(
      JSON.parse(serializeStandaloneReviewMachineState(ready.value)),
      durableResolver, roster.reviewerProtocols, registeredFixtureAuthority(authority),
    );
    expect(reloadedReady.ok, reloadedReady.ok ? "" : reloadedReady.error.message).toBe(true);
    if (!reloadedReady.ok || reloadedReady.value.kind !== "ready-to-finalize") return;

    const receipt = {
      kind: "artifact-set-published" as const,
      effectId: reloadedReady.value.publicationIntent.effectId,
      runId: authority.runId,
      artifacts: reloadedReady.value.publicationIntent.artifacts,
    };
    const done = reduceStandaloneReviewMachine(reloadedReady.value, {
      kind: "result-published",
      result: JSON.parse(serializeAdjudicatedStandaloneReview(reloadedReady.value.result)),
      receipt,
    });
    expect(done.ok && done.value.kind).toBe("done");
    if (!done.ok || done.value.kind !== "done") return;
    const reloadedDone = parseStandaloneReviewMachineState(
      JSON.parse(serializeStandaloneReviewMachineState(done.value)),
      durableResolver, roster.reviewerProtocols, registeredFixtureAuthority(authority),
    );
    expect(reloadedDone.ok, reloadedDone.ok ? "" : reloadedDone.error.message).toBe(true);
    if (reloadedDone.ok && reloadedDone.value.kind === "done") {
      expect(reloadedDone.value.result.refutedCriticals).toHaveLength(1);
      expect(reloadedDone.value.result.panel?.outcomes).toHaveLength(1);
      expect(reloadedDone.value.outcome).toEqual(done.value.outcome);
      expect(reloadedDone.value.publicationReceipt).toEqual(done.value.publicationReceipt);
    }
  });

  it("reaches done only from the pre-issued result effect identity and exact canonical receipt", () => {
    const authority = preparedAuthority();
    const complete = completeCapturedRoster(authority, [transcript(), transcript()]);
    const aggregate = aggregateStandaloneReview({ authority, completion: complete.completion });
    expect(aggregate.ok && aggregate.value.kind).toBe("clean");
    if (!aggregate.ok) return;
    const started = startStandaloneReviewMachine(authority);
    const awaiting = reduceStandaloneReviewMachine(started, { kind: "review-batch-published", runId: authority.runId });
    if (!awaiting.ok) return;
    const aggregating = reduceStandaloneReviewMachine(awaiting.value, {
      kind: "complete-roster-proved", completion: complete.completion,
    });
    if (!aggregating.ok) return;
    const ready = reduceStandaloneReviewMachine(aggregating.value, {
      kind: "aggregate-clean", aggregate: aggregate.value.aggregate,
    });
    if (!ready.ok || ready.value.kind !== "ready-to-finalize") throw new Error("ready state required");
    const rawResult = JSON.parse(serializeAdjudicatedStandaloneReview(ready.value.result));
    const receipt = {
      kind: "artifact-set-published" as const,
      effectId: ready.value.publicationIntent.effectId,
      runId: authority.runId,
      artifacts: ready.value.publicationIntent.artifacts,
    };
    const emptyEvidence = structuredClone(rawResult);
    emptyEvidence.reviewer_evidence = [];
    expect(parseAuthoritativeStandaloneReviewResult(ready.value, emptyEvidence, receipt).ok).toBe(false);
    const changedFinalization = structuredClone(rawResult);
    changedFinalization.advisory_findings = [{
      id: "forged-1", agent: "code-reviewer", severity: "advisory",
      file: "src/x.ts", line: 1, claim: "forged after finalization",
    }];
    expect(parseAuthoritativeStandaloneReviewResult(ready.value, changedFinalization, receipt).ok).toBe(false);
    expect(parseAuthoritativeStandaloneReviewResult(
      { ...ready.value }, rawResult, receipt,
    ).ok).toBe(false);

    const wrongEffect = parseEffectId("effect:receipt-selected-identity");
    if (!wrongEffect.ok) throw new Error(wrongEffect.error.message);
    expect(parseAuthoritativeStandaloneReviewResult(ready.value, rawResult, {
      ...receipt, effectId: wrongEffect.value,
    }).ok).toBe(false);
    expect(reduceStandaloneReviewMachine(ready.value, {
      kind: "result-published", result: rawResult, receipt: { ...receipt, effectId: wrongEffect.value },
    }).ok).toBe(false);

    const artifact = ready.value.publicationIntent.artifacts[0];
    const unrelated = parseArtifactRef({ ...artifact, slot: "unrelated.json" });
    const wrongDigest = parseArtifactRef({ ...artifact, digest: "0".repeat(64) });
    const wrongLength = parseArtifactRef({ ...artifact, byteLength: artifact.byteLength + 1 });
    expect(unrelated.ok && wrongDigest.ok && wrongLength.ok).toBe(true);
    if (!unrelated.ok || !wrongDigest.ok || !wrongLength.ok) return;
    for (const wrongReceipt of [
      { ...receipt, artifacts: [unrelated.value] as const },
      { ...receipt, artifacts: [wrongDigest.value] as const },
      { ...receipt, artifacts: [wrongLength.value] as const },
      { ...receipt, artifacts: [artifact, unrelated.value] as const },
    ]) {
      expect(reduceStandaloneReviewMachine(ready.value, {
        kind: "result-published", result: rawResult, receipt: wrongReceipt,
      }).ok).toBe(false);
    }
    const done = reduceStandaloneReviewMachine(ready.value, {
      kind: "result-published", result: rawResult, receipt,
    });
    expect(done.ok && done.value.kind).toBe("done");
    if (done.ok && done.value.kind === "done") {
      expect(done.value.outcome).toEqual(artifact);
      expect(done.value.publicationReceipt).toEqual(receipt);
    }
  });

  it("round-trips accepted progress and terminal-blocks exactly on rejected attempt 2", () => {
    const authority = preparedAuthority();
    const complete = completeCapturedRoster(authority, [transcript([], ["accepted sibling"]), transcript()]);
    const started = startStandaloneReviewMachine(authority);
    const awaiting = reduceStandaloneReviewMachine(started, { kind: "review-batch-published", runId: authority.runId });
    expect(awaiting.ok).toBe(true);
    if (!awaiting.ok || awaiting.value.kind !== "awaiting-results") return;
    const accepted = reduceStandaloneReviewMachine(awaiting.value, {
      kind: "result-accepted", result: complete.roster.ordered[0]!,
    });
    if (!accepted.ok || accepted.value.kind !== "awaiting-results") throw new Error("accepted sibling required");
    const slot = authority.roster.orderedSlots[1]!;
    const retry = reduceStandaloneReviewMachine(accepted.value, {
      kind: "result-rejected",
      request: slot.attempts[0],
      message: "malformed result",
    });
    expect(retry.ok).toBe(true);
    if (!retry.ok || retry.value.kind !== "awaiting-results") return;
    expect(retry.value.pending.find(({ slotId }) => slotId === slot.slotId)?.expectedAttempt).toBe(2);
    const terminal = reduceStandaloneReviewMachine(retry.value, {
      kind: "result-rejected",
      request: slot.attempts[1],
      message: "still malformed",
    });
    expect(terminal.ok && terminal.value.kind).toBe("terminal-blocked");
    if (!terminal.ok || terminal.value.kind !== "terminal-blocked") return;
    const restored = parseStandaloneReviewMachineState(
      JSON.parse(serializeStandaloneReviewMachineState(terminal.value)),
      createPublicationAuthorityResolver(() => ({ ok: true, value: [] })),
      complete.reviewerProtocols, registeredFixtureAuthority(authority),
    );
    expect(restored.ok && restored.value.kind).toBe("terminal-blocked");
    if (restored.ok && restored.value.kind === "terminal-blocked") {
      expect(restored.value.failed).toEqual(terminal.value.failed);
      expect(restored.value.accepted).toEqual(terminal.value.accepted);
      expect(restored.value.pending).toEqual(terminal.value.pending);
    }
    const forged = JSON.parse(serializeStandaloneReviewMachineState(terminal.value));
    forged.failed.requestId = slot.attempts[0].requestId;
    expect(parseStandaloneReviewMachineState(
      forged,
      createPublicationAuthorityResolver(() => ({ ok: true, value: [] })),
      complete.reviewerProtocols, registeredFixtureAuthority(authority),
    ).ok).toBe(false);
  });

  /**
   * The retry's WORDS are not machine state. The discovering pass appends the
   * diagnostic to the run journal — where every later re-issue re-reads it
   * through `observeStandaloneRetry` — and the checkpoint records only that
   * attempt 2 is owed. A copy on the checkpoint is what let a re-issue name a
   * defect other than the one the pass recorded.
   */
  describe("retry expectation durability", () => {
    const resolver = () => createPublicationAuthorityResolver(() => ({ ok: true, value: [] }));
    const rejectedAtAttemptOne = (message: string) => {
      const authority = preparedAuthority();
      const slot = authority.roster.orderedSlots[1]!;
      const awaiting = reduceStandaloneReviewMachine(
        startStandaloneReviewMachine(authority),
        { kind: "review-batch-published", runId: authority.runId },
      );
      if (!awaiting.ok || awaiting.value.kind !== "awaiting-results") throw new Error("awaiting results required");
      const retry = reduceStandaloneReviewMachine(awaiting.value, {
        kind: "result-rejected", request: slot.attempts[0], message,
      });
      if (!retry.ok || retry.value.kind !== "awaiting-results") throw new Error("attempt-2 expectation required");
      return { slot, state: retry.value };
    };

    it("advances only the retried slot and carries none of the rejection's words", () => {
      const { slot, state } = rejectedAtAttemptOne("CRITICAL_COUNT marker not found");
      const retried = state.pending.find(({ slotId }) => slotId === slot.slotId);
      expect(retried?.expectedAttempt).toBe(2);
      for (const entry of state.pending) {
        if (entry.slotId === slot.slotId) continue;
        expect(entry.expectedAttempt).toBe(1);
      }
      expect(serializeStandaloneReviewMachineState(state)).not.toContain("CRITICAL_COUNT marker not found");
    });

    it("survives the checkpoint round trip a later resume replays from", () => {
      const { state } = rejectedAtAttemptOne("ADVISORY_COUNT marker not found");
      const restored = parseStandaloneReviewMachineState(
        JSON.parse(serializeStandaloneReviewMachineState(state)), resolver(),
        legacyFixtureReviewerProtocols(preparedAuthority(), resolver(), []), registeredFixtureAuthority(preparedAuthority()),
      );
      expect(restored.ok).toBe(true);
      if (!restored.ok) return;
      expect(restored.value.pending).toEqual(state.pending);
    });

    it("replays a pre-1c checkpoint that still carries the retired diagnostic field, discarding it", () => {
      const { state } = rejectedAtAttemptOne("marker not found");
      const legacy = JSON.parse(serializeStandaloneReviewMachineState(state));
      // The retired writer's exact shape: the retried slot carried its
      // rejection sentence, every other slot carried null — never a string on
      // an attempt-1 expectation.
      legacy.pending = legacy.pending.map((entry: Record<string, unknown>) =>
        ({ ...entry, rejectionDiagnostic: entry.expectedAttempt === 2 ? "marker not found" : null }));
      const restored = parseStandaloneReviewMachineState(
        legacy, resolver(), legacyFixtureReviewerProtocols(preparedAuthority(), resolver(), []), registeredFixtureAuthority(preparedAuthority()),
      );
      expect(restored.ok).toBe(true);
      if (!restored.ok) return;
      // The field is not authenticated by the codec, so its VALUE is ignored
      // rather than promoted into state; re-issuing re-reads the run journal
      // instead. Its SHAPE is still audited (below), so corruption refuses at
      // parse instead of surfacing as a missing-record refusal later.
      expect(restored.value.pending).toEqual(state.pending);
      expect(serializeStandaloneReviewMachineState(restored.value)).not.toContain("rejectionDiagnostic");
    });

    it("fails closed on a legacy diagnostic field of the wrong shape or beside an attempt-1 expectation", () => {
      const { state } = rejectedAtAttemptOne("marker not found");
      const base = JSON.parse(serializeStandaloneReviewMachineState(state));
      const corrupt = (mutate: (pending: Record<string, unknown>[]) => void) => {
        const legacy = structuredClone(base);
        mutate(legacy.pending as Record<string, unknown>[]);
        return parseStandaloneReviewMachineState(
          legacy, resolver(), legacyFixtureReviewerProtocols(preparedAuthority(), resolver(), []), registeredFixtureAuthority(preparedAuthority()),
        );
      };
      const nonString = corrupt((pending) => { pending[0]!.rejectionDiagnostic = 7; });
      expect(nonString.ok).toBe(false);
      if (!nonString.ok) expect(nonString.error.message).toContain("must be a string or null");
      const besideAttemptOne = corrupt((pending) => {
        const attemptOne = pending.find((entry) => entry.expectedAttempt === 1);
        if (attemptOne === undefined) throw new Error("fixture requires an attempt-1 slot");
        attemptOne.rejectionDiagnostic = "marker not found";
      });
      expect(besideAttemptOne.ok).toBe(false);
      if (!besideAttemptOne.ok) expect(besideAttemptOne.error.message).toContain("without an attempt-2 expectation");
    });
  });

  it("replays a done checkpoint whose retried slot was accepted at attempt 2", () => {
    const authority = preparedAuthority();
    const slotOne = authority.roster.orderedSlots[0]!;
    const slotTwo = authority.roster.orderedSlots[1]!;

    // Original attempt-1 batch publication for every roster slot.
    const batchIntent = prepareInitialBatchPublicationIntent(
      authority.runId, "effect:review-batch",
      authority.roster.orderedSlots.map((slot) => rawRequest(slot.attempts[0])),
    );
    expect(batchIntent.ok).toBe(true);
    if (!batchIntent.ok) throw new Error(batchIntent.error.message);
    const batchReceipt: BatchPublishedReceipt = {
      schemaVersion: 1, kind: "batch-published",
      effectId: batchIntent.value.identity.effectId,
      runId: batchIntent.value.identity.runId,
      requestIds: batchIntent.value.requestIds,
      contextDigests: batchIntent.value.contextDigests,
      issuedRequests: batchIntent.value.issuedRequests,
      publicationDigest: batchIntent.value.identity.publicationDigest,
    };
    const batchBytes = [...new TextEncoder().encode(JSON.stringify(batchReceipt))];

    // Per-slot retry batch publication for the rejected reviewer's attempt 2,
    // exactly as the façade's recoverOrPublishStandaloneRetry creates it.
    const retryIntent = prepareInitialBatchPublicationIntent(
      authority.runId, "effect:standalone-review-retry:batch",
      [rawRequest(slotOne.attempts[1])],
    );
    expect(retryIntent.ok).toBe(true);
    if (!retryIntent.ok) throw new Error(retryIntent.error.message);
    const retryReceipt: BatchPublishedReceipt = {
      schemaVersion: 1, kind: "batch-published",
      effectId: retryIntent.value.identity.effectId,
      runId: retryIntent.value.identity.runId,
      requestIds: retryIntent.value.requestIds,
      contextDigests: retryIntent.value.contextDigests,
      issuedRequests: retryIntent.value.issuedRequests,
      publicationDigest: retryIntent.value.identity.publicationDigest,
    };
    const retryBytes = [...new TextEncoder().encode(JSON.stringify(retryReceipt))];
    const resolver = createPublicationAuthorityResolver((claim) => ({
      ok: true,
      value: claim.effectId === retryIntent.value.identity.effectId ? retryBytes : batchBytes,
    }));

    const issuedBy = (intent: typeof batchIntent.value, bytes: readonly number[], requests: readonly ReturnType<typeof rawRequest>[]) => {
      const reconciler = createInitialBatchPublicationReconciler(
        createInitialPublicationEffectPort(() => ({ ok: true, value: bytes })),
        createAtomicInitialPublicationClaimPort((claim) => ({
          ok: true,
          value: {
            schemaVersion: 1,
            kind: "initial-publication-claimed",
            key: claim.key,
            identity: claim.identity,
          },
        })),
      );
      const issuance = reconciler(intent);
      expect(issuance.ok).toBe(true);
      if (!issuance.ok) throw new Error(issuance.error.message);
      const action = spawnBatchAction(issuance.value, requests);
      expect(action.ok).toBe(true);
      if (!action.ok) throw new Error(action.error.message);
      return new Map(action.value.requests.map((request) => [request.authority.slotId, request] as const));
    };
    const batchIssued = issuedBy(batchIntent.value, batchBytes, authority.roster.orderedSlots.map((slot) => rawRequest(slot.attempts[0])));
    const retryIssued = issuedBy(retryIntent.value, retryBytes, [rawRequest(slotOne.attempts[1])]);
    const retryRequest = retryIssued.get(slotOne.slotId);
    const siblingRequest = batchIssued.get(slotTwo.slotId);
    if (retryRequest === undefined || siblingRequest === undefined) throw new Error("issued requests missing");

    const capturedFor = (request: SpawnRequest, output: string): CapturedReviewerResult =>
      capturedOutput(authority.runId, request, output);
    const acceptedRetry = acceptedAgentResult(retryRequest, capturedFor(retryRequest, transcript()));
    const acceptedSibling = acceptedAgentResult(siblingRequest, capturedFor(siblingRequest, transcript()));
    expect(acceptedRetry.ok && acceptedSibling.ok).toBe(true);
    if (!acceptedRetry.ok || !acceptedSibling.ok) return;

    const reviewerProtocols = legacyFixtureReviewerProtocols(authority, resolver, [retryRequest, siblingRequest]);
    const completion = proveStandaloneRosterCompletion(authority, resolver, [acceptedRetry.value, acceptedSibling.value], reviewerProtocols);
    expect(completion.ok).toBe(true);
    if (!completion.ok) throw new Error(completion.error.violations.map(({ kind }) => kind).join(","));

    // Slot one's attempt 1 is rejected (out-of-scope findings), then the
    // retried attempt-2 roster completes and finalizes exactly as the façade
    // drives it.
    const awaiting = reduceStandaloneReviewMachine(
      startStandaloneReviewMachine(authority),
      { kind: "review-batch-published", runId: authority.runId },
    );
    expect(awaiting.ok).toBe(true);
    if (!awaiting.ok || awaiting.value.kind !== "awaiting-results") return;
    const retried = reduceStandaloneReviewMachine(awaiting.value, {
      kind: "result-rejected",
      request: slotOne.attempts[0],
      message: "code-reviewer findings[0].file is outside the frozen review scope: src/x.ts",
    });
    expect(retried.ok).toBe(true);
    if (!retried.ok || retried.value.kind !== "awaiting-results") return;
    expect(retried.value.pending.find(({ slotId }) => slotId === slotOne.slotId)?.expectedAttempt).toBe(2);
    const aggregating = reduceStandaloneReviewMachine(retried.value, { kind: "complete-roster-proved", completion: completion.value });
    expect(aggregating.ok, aggregating.ok ? "" : aggregating.error.message).toBe(true);
    if (!aggregating.ok || aggregating.value.kind !== "aggregating") return;
    const aggregate = aggregateStandaloneReview({ authority, completion: completion.value });
    expect(aggregate.ok && aggregate.value.kind).toBe("clean");
    if (!aggregate.ok) return;
    const ready = reduceStandaloneReviewMachine(aggregating.value, { kind: "aggregate-clean", aggregate: aggregate.value.aggregate });
    expect(ready.ok && ready.value.kind).toBe("ready-to-finalize");
    if (!ready.ok || ready.value.kind !== "ready-to-finalize") return;
    const done = reduceStandaloneReviewMachine(ready.value, {
      kind: "result-published",
      result: JSON.parse(serializeAdjudicatedStandaloneReview(ready.value.result)),
      receipt: {
        kind: "artifact-set-published" as const,
        effectId: ready.value.publicationIntent.effectId,
        runId: authority.runId,
        artifacts: ready.value.publicationIntent.artifacts,
      },
    });
    expect(done.ok && done.value.kind).toBe("done");
    if (!done.ok || done.value.kind !== "done") return;

    // The done checkpoint carries an attempt-2 acceptance; the parser must
    // replay the rejection that advanced the slot and reach the same terminal
    // state instead of refusing the attempt-2 proof entry as stale.
    const serialized = serializeStandaloneReviewMachineState(done.value);
    const reloaded = parseStandaloneReviewMachineState(JSON.parse(serialized), resolver, reviewerProtocols, registeredFixtureAuthority(authority));
    expect(reloaded.ok, reloaded.ok ? "" : reloaded.error.message).toBe(true);
    if (!reloaded.ok || reloaded.value.kind !== "done") return;
    expect(reloaded.value.outcome).toEqual(done.value.outcome);

    // The retry publication is load-bearing: without it the re-proof cannot
    // resolve the attempt-2 request, so the checkpoint is refused rather than
    // silently replayed from a partial registration.
    const batchOnlyResolver = createPublicationAuthorityResolver(() => ({ ok: true, value: batchBytes }));
    expect(parseStandaloneReviewMachineState(JSON.parse(serialized), batchOnlyResolver,
      legacyFixtureReviewerProtocols(authority, batchOnlyResolver, [retryRequest, siblingRequest]), registeredFixtureAuthority(authority)).ok).toBe(false);
  });

  it("restores the exact predecessor only from a matching recovery receipt", () => {
    const authority = preparedAuthority();
    const started = startStandaloneReviewMachine(authority);
    const effect = parseEffectId("effect:publish");
    if (!effect.ok) throw new Error(effect.error.message);
    const diagnostic = {
      kind: "effect-blocked", category: "infrastructure-failure", runId: authority.runId,
      effectId: effect.value, message: "disk unavailable",
      retry: { kind: "infrastructure", eligible: true, consumesSemanticAttempt: false },
      recovery: { kind: "retry-effect", effectId: effect.value },
    } as const;
    const requests = authority.roster.orderedSlots.map(({ attempts }) => attempts[0]);
    const intent = {
      kind: "reserve-agent-requests" as const,
      effectId: effect.value,
      runId: authority.runId,
      requests: Object.freeze(requests) as [typeof requests[number], ...typeof requests[number][]],
    };
    const blocked = reduceStandaloneReviewMachine(started, { kind: "recoverable-effect-failed", diagnostic, intent });
    expect(blocked.ok && blocked.value.kind).toBe("recoverable-blocked");
    if (!blocked.ok || blocked.value.kind !== "recoverable-blocked") return;
    const resolver = createPublicationAuthorityResolver(() => ({ ok: true, value: [] }));
    const reviewerProtocols = legacyFixtureReviewerProtocols(authority, resolver, []);
    const registeredAuthority = registeredFixtureAuthority(authority);
    const serializedBlocked = JSON.parse(serializeStandaloneReviewMachineState(blocked.value));
    const restoredBlocked = parseStandaloneReviewMachineState(serializedBlocked, resolver, reviewerProtocols, registeredAuthority);
    expect(restoredBlocked.ok && restoredBlocked.value.kind).toBe("recoverable-blocked");
    if (restoredBlocked.ok && restoredBlocked.value.kind === "recoverable-blocked") {
      expect(serializeStandaloneReviewMachineState(restoredBlocked.value.predecessor)).toBe(
        serializeStandaloneReviewMachineState(started),
      );
      expect(restoredBlocked.value.diagnostic).toEqual(diagnostic);
      expect(restoredBlocked.value.expectedIntent).toEqual(intent);
    }
    const staleDigest = structuredClone(serializedBlocked);
    staleDigest.expectedIntentDigest = "0".repeat(64);
    expect(parseStandaloneReviewMachineState(staleDigest, resolver, reviewerProtocols, registeredAuthority).ok).toBe(false);
    const malformedIntent = structuredClone(serializedBlocked);
    malformedIntent.expectedIntent.requests = [];
    malformedIntent.expectedIntentDigest = createHash("sha256")
      .update(JSON.stringify(malformedIntent.expectedIntent))
      .digest("hex");
    expect(parseStandaloneReviewMachineState(malformedIntent, resolver, reviewerProtocols, registeredAuthority).ok).toBe(false);
    const malformedDiagnostic = structuredClone(serializedBlocked);
    malformedDiagnostic.diagnostic.message = " padded diagnostic ";
    expect(parseStandaloneReviewMachineState(malformedDiagnostic, resolver, reviewerProtocols, registeredAuthority).ok).toBe(false);
    const changedPredecessor = structuredClone(serializedBlocked);
    changedPredecessor.predecessor.kind = "done";
    expect(parseStandaloneReviewMachineState(changedPredecessor, resolver, reviewerProtocols, registeredAuthority).ok).toBe(false);

    const replacement = {
      ...intent,
      requests: Object.freeze([requests[0]!]) as [typeof requests[number]],
    };
    expect(reduceStandaloneReviewMachine(blocked.value, {
      kind: "recoverable-effect-failed", diagnostic, intent: replacement,
    }).ok).toBe(false);
    expect(reduceStandaloneReviewMachine(blocked.value, {
      kind: "recovery-receipt-accepted",
      receipt: {
        kind: "agent-requests-reserved", effectId: effect.value, runId: authority.runId,
        requestIds: [requests[0]!.requestId],
      },
    }).ok).toBe(false);
    const indexDigest = parseArtifactDigest("a".repeat(64));
    const witnessDigest = parseArtifactDigest("b".repeat(64));
    if (!indexDigest.ok || !witnessDigest.ok) throw new Error("digest fixture failed");
    expect(reduceStandaloneReviewMachine(blocked.value, {
      kind: "recovery-receipt-accepted",
      receipt: {
        kind: "verified-index-installed", effectId: effect.value, runId: authority.runId,
        indexDigest: indexDigest.value, witnessDigest: witnessDigest.value,
      },
    }).ok).toBe(false);

    const reloadedBlocked = restoredBlocked.ok && restoredBlocked.value.kind === "recoverable-blocked"
      ? restoredBlocked.value
      : null;
    expect(reloadedBlocked).not.toBeNull();
    if (reloadedBlocked === null) return;
    const recovered = reduceStandaloneReviewMachine(reloadedBlocked, {
      kind: "recovery-receipt-accepted",
      receipt: {
        kind: "agent-requests-reserved", effectId: effect.value, runId: authority.runId,
        requestIds: requests.map(({ requestId }) => requestId) as [typeof requests[number]["requestId"], ...typeof requests[number]["requestId"][]],
      },
    });
    expect(recovered.ok).toBe(true);
    if (recovered.ok) {
      expect(recovered.value.kind).toBe("preparing");
      expect(serializeStandaloneReviewMachineState(recovered.value)).toBe(
        serializeStandaloneReviewMachineState(started),
      );
    }
  });

  describe("a restart of the exhausted slot (ADR-0204)", () => {
    const reduced = (state: StandaloneReviewMachineState, event: StandaloneReviewMachineEvent): StandaloneReviewMachineState => {
      const next = reduceStandaloneReviewMachine(state, event);
      if (!next.ok) throw new Error(next.error.message);
      return next.value;
    };
    const refusal = (state: StandaloneReviewMachineState, event: StandaloneReviewMachineEvent) => {
      const next = reduceStandaloneReviewMachine(state, event);
      return next.ok ? null : [next.error.kind, next.error.message];
    };
    const freshSlotOf = (slot: AgentRosterSlot): SlotRestart => {
      const contexts = slot.attempts.map(({ runId, requestId, role, attempt }) => legacyStandaloneContext(
        { runId, requestId: restartedIdentity(requestId, slotRestarts(requestId) + 1), role, attempt, requiredSkill: null }, ["src/x.ts"]).digest);
      return restartedOver(slot, [contexts[0]!, contexts[1]!]);
    };
    /** `state` after both attempts of its slot at `index` were refused. */
    const exhausted = (state: StandaloneReviewMachineState, index: number): StandaloneReviewMachineState =>
      state.authority.roster.orderedSlots[index]!.attempts.reduce<StandaloneReviewMachineState>(
        (blocked, request) => reduced(blocked, { kind: "result-rejected", request, message: "malformed" }), state);
    const awaiting = () => reduced(startStandaloneReviewMachine(preparedAuthority()), { kind: "review-batch-published", runId: preparedAuthority().runId });
    /** The first reviewer answered, the second is exhausted. */
    const blocked = () => {
      const { roster } = completeCapturedRoster(preparedAuthority(), [transcript([], ["accepted sibling"]), transcript()]);
      return exhausted(reduced(awaiting(), { kind: "result-accepted", result: roster.ordered[0]! }), 1);
    };
    const restarted = (state: StandaloneReviewMachineState) =>
      reduced(state, { kind: "slot-restarted", restart: freshSlotOf(state.authority.roster.orderedSlots[1]!) });
    const aggregated = (state: StandaloneReviewMachineState, outputs: readonly string[]) => {
      const captured = completeCapturedRoster(state.authority, outputs);
      const aggregating = reduced(state, { kind: "complete-roster-proved", completion: captured.completion });
      const aggregate = aggregateStandaloneReview({ authority: state.authority, completion: captured.completion });
      if (!aggregate.ok) throw new Error(aggregate.errors.join("; "));
      return { captured, aggregating, aggregate: aggregate.value.aggregate };
    };
    const finalized = (state: StandaloneReviewMachineState) => {
      if (state.kind !== "ready-to-finalize") throw new Error(`ready-to-finalize required, not ${state.kind}`);
      return state;
    };
    const reloaded = (state: StandaloneReviewMachineState, { resolver, reviewerProtocols }: Pick<ProvenCapturedRoster, "resolver" | "reviewerProtocols">) =>
      parseStandaloneReviewMachineState(JSON.parse(serializeStandaloneReviewMachineState(state)), resolver, reviewerProtocols, registeredFixtureAuthority(state.authority));

    it("asks a fresh slot at attempt 1 and keeps every accepted answer", () => {
      const before = blocked();
      const after = restarted(before);
      if (before.kind !== "terminal-blocked" || after.kind !== "awaiting-results") throw new Error(`${before.kind}, ${after.kind}`);
      expect(after.accepted).toEqual(before.accepted);
      expect(after.pending).toEqual([{ slotId: "slot:2:restart-1", expectedAttempt: 1 }]);
      expect(after.authority.roster.orderedSlots.map(({ slotId }) => slotId)).toEqual(["slot:1", "slot:2:restart-1"]);
    });

    it("leaves a slot that still waits where it stood", () => {
      const after = restarted(exhausted(awaiting(), 1));
      expect(after.kind === "awaiting-results" && after.pending).toEqual([
        { slotId: "slot:1", expectedAttempt: 1 }, { slotId: "slot:2:restart-1", expectedAttempt: 1 },
      ]);
    });

    it("is possible again when the fresh slot is exhausted too", () => {
      const twice = restarted(exhausted(restarted(blocked()), 1));
      expect(twice.kind === "awaiting-results" && twice.pending).toEqual([{ slotId: "slot:2:restart-2", expectedAttempt: 1 }]);
    });

    it("refuses another slot than the exhausted one, and a fresh slot that does not fit the roster", () => {
      const state = blocked();
      expect(refusal(state, { kind: "slot-restarted", restart: freshSlotOf(state.authority.roster.orderedSlots[0]!) }))
        .toEqual(["unknown-slot", "slot slot:1 is not the exhausted one, slot:2 is"]);
      /** A slot of the exhausted one's name that another role, or another program, answers for. */
      const namesake = (role: "code-reviewer" | "review-verifier-agent", program: "standalone-review" | "refutation-panel") => {
        const slot = { runId: state.authority.runId, slotId: "slot:2", program };
        return freshSlotOf(value(mintAgentRosterSlot(agentRequestIdentity(role, 1, slot), agentRequestIdentity(role, 2, slot))));
      };
      expect(refusal(state, { kind: "slot-restarted", restart: namesake("code-reviewer", "standalone-review") }))
        .toEqual(["roster-mismatch", "the roster has no code-reviewer slot slot:2 to restart"]);
      expect(refusal(state, { kind: "slot-restarted", restart: namesake("review-verifier-agent", "refutation-panel") }))
        .toEqual(["roster-mismatch", "the roster has no review-verifier-agent slot slot:2 to restart"]);
    });

    it("refuses a restart recorded for another run", () => {
      const slot = { runId: "run.other", slotId: "slot:2" };
      const foreign = freshSlotOf(value(mintAgentRosterSlot(agentRequestIdentity("type-design-analyzer", 1, slot), agentRequestIdentity("type-design-analyzer", 2, slot))));
      expect(refusal(blocked(), { kind: "slot-restarted", restart: foreign })?.[0]).toBe("foreign-run-event");
    });

    describe("which a crash separated from the checkpoint", () => {
      /** The second reviewer exhausted, restarted, exhausted again and restarted again: each state, and what the run recorded. */
      const history = () => {
        const first = exhausted(awaiting(), 1);
        const once = restarted(first);
        const second = exhausted(once, 1);
        const verifier = { runId: first.authority.runId, slotId: "slot:verifier", program: "refutation-panel" } as const;
        const restarts = [
          freshSlotOf(first.authority.roster.orderedSlots[1]!),
          freshSlotOf(second.authority.roster.orderedSlots[1]!),
          // The last record is a verifier's, so the last restart of a reviewer is not the last record.
          freshSlotOf(value(mintAgentRosterSlot(agentRequestIdentity("review-verifier-agent", 1, verifier), agentRequestIdentity("review-verifier-agent", 2, verifier)))),
        ];
        return { first, once, second, twice: restarted(second), restarts };
      };
      const authorityOver = (restarts: readonly SlotRestart[]) =>
        value(standaloneRunAuthority({ registered: registeredFixtureAuthority(preparedAuthority()) }, restarts));
      const read = (state: StandaloneReviewMachineState, restarts: readonly SlotRestart[]) => {
        const { resolver, reviewerProtocols } = completeCapturedRoster(preparedAuthority(), [transcript(), transcript()]);
        return parseStandaloneRunState(JSON.parse(serializeStandaloneReviewMachineState(state)), authorityOver(restarts), resolver, reviewerProtocols);
      };
      const slots = ({ roster }: FrozenStandaloneReviewAuthority) => roster.orderedSlots.map(({ slotId }) => slotId);

      it("knows what the run is under now, and was before its last restart of a reviewer", () => {
        const { restarts } = history();
        const { inForce, last } = authorityOver(restarts);
        expect(slots(inForce)).toEqual(["slot:1", "slot:2:restart-2"]);
        expect(last?.restart).toEqual(restarts[1]);
        expect(last && slots(last.before)).toEqual(["slot:1", "slot:2:restart-1"]);
        expect(authorityOver([restarts[2]!])).toEqual({ inForce: registeredFixtureAuthority(preparedAuthority()), last: null });
      });

      it("refuses recorded restarts that do not follow each other", () => {
        const [once, twice] = history().restarts;
        const registered = { registered: registeredFixtureAuthority(preparedAuthority()) };
        const missing = (slotId: string) => ({ ok: false, error: `the roster has no type-design-analyzer slot ${slotId} to restart` });
        expect(standaloneRunAuthority(registered, [twice!])).toEqual(missing("slot:2:restart-1"));
        expect(standaloneRunAuthority(registered, [twice!, once!])).toEqual(missing("slot:2:restart-1"));
      });

      it("takes a checkpoint that followed the last restart as it is", () => {
        const { twice, restarts } = history();
        expect(value(read(twice, restarts))).toEqual({ state: twice, behind: false });
      });

      it("applies the last restart to a checkpoint it left behind, after an earlier one the checkpoint has", () => {
        const { second, twice, restarts } = history();
        expect(value(read(second, restarts))).toEqual({ state: twice, behind: true });
      });

      it("refuses any other checkpoint, and says why it is not one the last restart left behind", () => {
        const { first, once, restarts } = history();
        const refused = (reason: RegExp) => ({ ok: false, error: expect.stringMatching(new RegExp(`.+; and it does not end where the last restart began: ${reason.source}`, "u")) });
        expect(read(first, restarts)).toEqual(refused(/.*authority/u));
        expect(read(once, restarts)).toEqual(refused(/.*slot-restarted/u));
        const unrestarted = read(once, []);
        expect(unrestarted).toEqual({ ok: false, error: expect.stringMatching(/\S/u) });
        expect(unrestarted).not.toEqual({ ok: false, error: expect.stringContaining("the last restart began") });
      });
    });

    it("names the restarted reviewer in the result, its record and its summary, and nothing when there was none", () => {
      const { captured, aggregating, aggregate } = aggregated(restarted(blocked()), [transcript([], ["accepted sibling"]), transcript()]);
      const ready = finalized(reduced(aggregating, { kind: "aggregate-clean", aggregate }));
      const expected = [{ slot_id: "slot:2:restart-1", role: "type-design-analyzer", restarts: 1 }];
      const record = JSON.parse(serializeAdjudicatedStandaloneReview(ready.result));
      expect(record.restarted_slots).toEqual(expected);
      expect(renderStandaloneReviewSummary(ready.result).split("\n")[0]).toBe("Restarted after both attempts were refused: type-design-analyzer (once).");
      expect(value(reloaded(ready, captured))).toEqual(ready);
      const receipt = { kind: "artifact-set-published" as const, effectId: ready.publicationIntent.effectId, runId: ready.authority.runId, artifacts: ready.publicationIntent.artifacts };
      expect(parseAuthoritativeStandaloneReviewResult(ready, record, receipt).ok).toBe(true);
      expect(parseAuthoritativeStandaloneReviewResult(ready, { ...record, restarted_slots: [] }, receipt).ok).toBe(false);

      const plain = aggregated(awaiting(), [transcript(), transcript()]);
      const unrestarted = finalized(reduced(plain.aggregating, { kind: "aggregate-clean", aggregate: plain.aggregate })).result;
      expect(JSON.parse(serializeAdjudicatedStandaloneReview(unrestarted))).not.toHaveProperty("restarted_slots");
      expect(renderStandaloneReviewSummary(unrestarted)).not.toContain("Restarted");
    });

    describe("of a verifier", () => {
      const awaitingPanel = () => {
        const { aggregating, aggregate } = aggregated(awaiting(), [transcript(["durable blocker"]), transcript()]);
        const original = completedRefutationPanel(aggregating.authority, aggregate);
        const fresh = completedRefutationPanel(aggregating.authority, aggregate, "intent");
        const state = reduced(aggregating, { kind: "aggregate-has-criticals", aggregate, panelAuthority: original.frozen, refutationAuthority: original.authority });
        const [, replaced] = original.authority.verifierRoster.orderedSlots;
        const restart = value(parseSlotRestart(storedRestart(replaced!.slotId, fresh.authority.verifierRoster.orderedSlots[1]!)));
        return { state, original, fresh, restart };
      };

      it("puts the fresh verifier's panel in force and names it, with its lens, in the result", () => {
        const { state, original, fresh, restart } = awaitingPanel();
        // A reviewer's restart, which a run records beside its verifiers', is none of the panel's.
        const after = reduced(state, { kind: "verifiers-in-force", restarts: [freshSlotOf(state.authority.roster.orderedSlots[0]!), restart] });
        expect(after).toEqual({ ...state, panelAuthority: fresh.frozen, refutationAuthority: fresh.authority });
        expect(refusal(after, { kind: "refutation-completed", completion: original.completion })?.[0]).toBe("aggregate-route-mismatch");
        const { result } = finalized(reduced(after, { kind: "refutation-completed", completion: fresh.completion }));
        expect(result.restartedSlots).toEqual([
          { slot_id: fresh.authority.verifierRoster.orderedSlots[1]!.slotId, role: "review-verifier-agent", lens: "intent", restarts: 1 },
        ]);
      });

      it("is put in place and counted in one reduction, which ends at the first event refused", () => {
        const { state, fresh, restart } = awaitingPanel();
        const inForce = { kind: "verifiers-in-force", restarts: [restart] } as const;
        const completed = { kind: "refutation-completed", completion: fresh.completion } as const;
        expect(value(reduceStandaloneReviewEvents(state, []))).toEqual(state);
        expect(value(reduceStandaloneReviewEvents(state, [inForce, completed]))).toEqual(reduced(reduced(state, inForce), completed));
        const refused = reduceStandaloneReviewEvents(state, [completed, inForce]);
        expect(refused).toEqual(reduceStandaloneReviewMachine(state, completed));
        expect(refused.ok).toBe(false);
      });

      it("leaves the panel as it was issued while no verifier was restarted", () => {
        const { state } = awaitingPanel();
        expect(reduced(state, { kind: "verifiers-in-force", restarts: [] })).toEqual(state);
      });

      it("refuses a restart of no verifier in force, and a panel that cannot be frozen again", () => {
        const { state, restart } = awaitingPanel();
        expect(refusal(state, { kind: "verifiers-in-force", restarts: [restart, restart] }))
          .toEqual(["roster-mismatch", `the roster has no review-verifier-agent slot ${restart.replaced} to restart`]);
        if (state.kind !== "awaiting-refutation") throw new Error(`awaiting-refutation required, not ${state.kind}`);
        const unfreezable = { ...state, panelAuthority: { ...state.panelAuthority, threshold: 0 } };
        expect(refusal(unfreezable, { kind: "verifiers-in-force", restarts: [restart] })?.[0]).toBe("aggregate-route-mismatch");
      });
    });
  });

  it("property: terminal states reject every late, stale, or surplus event", () => {
    const authority = preparedAuthority();
    const started = startStandaloneReviewMachine(authority);
    const awaiting = reduceStandaloneReviewMachine(started, { kind: "review-batch-published", runId: authority.runId });
    if (!awaiting.ok || awaiting.value.kind !== "awaiting-results") throw new Error("awaiting state required");
    const slot = authority.roster.orderedSlots[0]!;
    const retry = reduceStandaloneReviewMachine(awaiting.value, { kind: "result-rejected", request: slot.attempts[0], message: "bad" });
    if (!retry.ok || retry.value.kind !== "awaiting-results") throw new Error("retry state required");
    const terminal = reduceStandaloneReviewMachine(retry.value, { kind: "result-rejected", request: slot.attempts[1], message: "bad again" });
    if (!terminal.ok) throw new Error("terminal state required");
    const lateEffect = parseEffectId("effect:late");
    if (!lateEffect.ok) throw new Error(lateEffect.error.message);
    const events: readonly StandaloneReviewMachineEvent[] = [
      { kind: "review-batch-published", runId: authority.runId },
      { kind: "result-rejected", request: slot.attempts[1], message: "late" },
      { kind: "recoverable-effect-failed", diagnostic: {
        kind: "effect-blocked", category: "partial-publication", runId: authority.runId,
        effectId: lateEffect.value, message: "late", retry: { kind: "infrastructure", eligible: true, consumesSemanticAttempt: false },
        recovery: { kind: "retry-effect", effectId: lateEffect.value },
      }, intent: {
        kind: "reserve-agent-requests", effectId: lateEffect.value, runId: authority.runId,
        requests: [authority.roster.orderedSlots[0]!.attempts[0]],
      } },
    ];
    fc.assert(fc.property(fc.constantFrom(...events), (event) => {
      const result = reduceStandaloneReviewMachine(terminal.value, event);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.kind).toBe("undeclared-transition");
    }));
  });

  it("property: the closed transition table is exact and every undeclared pair is denied", () => {
    expect(STANDALONE_REVIEW_DECLARED_TRANSITIONS).toEqual({
      preparing: ["review-batch-published", "recoverable-effect-failed"],
      "awaiting-results": ["result-accepted", "result-rejected", "complete-roster-proved", "recoverable-effect-failed"],
      aggregating: ["aggregate-clean", "aggregate-has-criticals", "recoverable-effect-failed"],
      "awaiting-refutation": ["refutation-completed", "verifiers-in-force", "recoverable-effect-failed"],
      "ready-to-finalize": ["result-published", "recoverable-effect-failed"],
      "recoverable-blocked": ["recoverable-effect-failed", "recovery-receipt-accepted"],
      done: [],
      "terminal-blocked": ["slot-restarted"],
    });
    const states = Object.keys(STANDALONE_REVIEW_DECLARED_TRANSITIONS) as (keyof typeof STANDALONE_REVIEW_DECLARED_TRANSITIONS)[];
    const events: StandaloneReviewMachineEvent["kind"][] = [
      "review-batch-published", "result-accepted", "result-rejected", "complete-roster-proved",
      "aggregate-clean", "aggregate-has-criticals", "refutation-completed", "result-published",
      "recoverable-effect-failed", "recovery-receipt-accepted", "slot-restarted", "verifiers-in-force",
    ];
    fc.assert(fc.property(fc.constantFrom(...states), fc.constantFrom(...events), (state, event) => {
      expect(isDeclaredStandaloneReviewTransition(state, event)).toBe(
        (STANDALONE_REVIEW_DECLARED_TRANSITIONS[state] as readonly string[]).includes(event),
      );
    }));

    const authority = preparedAuthority();
    const preparing = startStandaloneReviewMachine(authority);
    const invalidEvents: readonly StandaloneReviewMachineEvent[] = [
      { kind: "aggregate-clean", aggregate: required().aggregate },
      {
        kind: "result-rejected",
        request: authority.roster.orderedSlots[0]!.attempts[0],
        message: "result cannot arrive before publication",
      },
    ];
    fc.assert(fc.property(fc.constantFrom(...invalidEvents), (event) => {
      expect(reduceStandaloneReviewMachine(preparing, event).ok).toBe(false);
    }));
  });
});

// ---------------------------------------------------------------------------
// Round-33: the roster and slot guards whose REJECTING branch nothing reached
// ---------------------------------------------------------------------------

/**
 * Every fixture above builds a self-consistent roster and submits results only
 * for slots that are genuinely pending, so the guards that refuse a foreign
 * run, a resubmitted slot, an off-roster slot, or a roster diverging from the
 * deterministic selection were present but never made to fire. A test that only
 * asserts `.ok === false` is not enough either: it cannot tell which guard
 * rejected, so these pin the diagnostic `kind` as well.
 */
describe("standalone review rejects a foreign run, a duplicate slot, and an unknown slot", () => {
  /** An awaiting-results state with both slots still pending. */
  function awaitingState() {
    const authority = preparedAuthority();
    const started = startStandaloneReviewMachine(authority);
    const awaiting = reduceStandaloneReviewMachine(started, {
      kind: "review-batch-published", runId: authority.runId,
    });
    if (!awaiting.ok || awaiting.value.kind !== "awaiting-results") throw new Error("awaiting state required");
    return { authority, awaiting: awaiting.value };
  }

  describe("foreign-run-event", () => {
    it("rejects a publication announcing another run, by that exact category", () => {
      const authority = preparedAuthority();
      const rejected = reduceStandaloneReviewMachine(startStandaloneReviewMachine(authority), {
        kind: "review-batch-published", runId: "run.foreign",
      });
      expect(rejected.ok).toBe(false);
      if (rejected.ok) return;
      expect(rejected.error.kind).toBe("foreign-run-event");
      expect(rejected.error.message).toContain("stale or foreign");
    });

    it("rejects an accepted result whose authority names another run", () => {
      const { authority, awaiting } = awaitingState();
      const complete = completeCapturedRoster(authority, [transcript(), transcript()]);
      const original = complete.roster.ordered[0]!;
      const foreign = {
        ...original,
        authority: { ...original.authority, runId: "run.foreign" },
      } as unknown as AcceptedAgentResult<CapturedReviewerResult>;

      const rejected = reduceStandaloneReviewMachine(awaiting, { kind: "result-accepted", result: foreign });

      expect(rejected.ok).toBe(false);
      if (rejected.ok) return;
      // The run check runs BEFORE the roster comparison, so a foreign run is
      // reported as foreign rather than as a generic roster mismatch.
      expect(rejected.error.kind).toBe("foreign-run-event");
    });

    it("rejects a rejected-result event whose request names another run", () => {
      const { authority, awaiting } = awaitingState();
      const slot = authority.roster.orderedSlots[0]!;
      const rejected = reduceStandaloneReviewMachine(awaiting, {
        kind: "result-rejected",
        request: { ...slot.attempts[0], runId: "run.foreign" },
        message: "spawn failed",
      });
      expect(rejected.ok).toBe(false);
      if (rejected.ok) return;
      expect(rejected.error.kind).toBe("foreign-run-event");
    });
  });

  describe("duplicate-result and unknown-slot", () => {
    it("refuses to accept a slot that already has an accepted result", () => {
      const { authority, awaiting } = awaitingState();
      const complete = completeCapturedRoster(authority, [transcript(), transcript()]);
      const first = reduceStandaloneReviewMachine(awaiting, {
        kind: "result-accepted", result: complete.roster.ordered[0]!,
      });
      expect(first.ok).toBe(true);
      if (!first.ok || first.value.kind !== "awaiting-results") return;

      const again = reduceStandaloneReviewMachine(first.value, {
        kind: "result-accepted", result: complete.roster.ordered[0]!,
      });

      expect(again.ok).toBe(false);
      if (again.ok) return;
      expect(again.error.kind).toBe("duplicate-result");
      expect(again.error.message).toContain("already has an accepted result");
    });

    it("refuses to accept a slot that is not in the frozen roster", () => {
      const { authority, awaiting } = awaitingState();
      const complete = completeCapturedRoster(authority, [transcript(), transcript()]);
      const original = complete.roster.ordered[0]!;
      const offRoster = {
        ...original,
        authority: { ...original.authority, slotId: "slot:not-in-roster" },
      } as unknown as AcceptedAgentResult<CapturedReviewerResult>;

      const rejected = reduceStandaloneReviewMachine(awaiting, { kind: "result-accepted", result: offRoster });

      expect(rejected.ok).toBe(false);
      if (rejected.ok) return;
      expect(rejected.error.kind).toBe("unknown-slot");
      expect(rejected.error.message).toContain("not in the frozen roster");
    });

    it("refuses to reject a slot whose result was already accepted", () => {
      const { authority, awaiting } = awaitingState();
      const complete = completeCapturedRoster(authority, [transcript(), transcript()]);
      const accepted = reduceStandaloneReviewMachine(awaiting, {
        kind: "result-accepted", result: complete.roster.ordered[0]!,
      });
      expect(accepted.ok).toBe(true);
      if (!accepted.ok || accepted.value.kind !== "awaiting-results") return;

      const rejected = reduceStandaloneReviewMachine(accepted.value, {
        kind: "result-rejected",
        request: authority.roster.orderedSlots[0]!.attempts[0],
        message: "late failure report",
      });

      expect(rejected.ok).toBe(false);
      if (rejected.ok) return;
      expect(rejected.error.kind).toBe("duplicate-result");
      expect(rejected.error.message).toContain("cannot later be rejected");
    });

    it("refuses to reject a slot that was never pending", () => {
      const { authority, awaiting } = awaitingState();
      const slot = authority.roster.orderedSlots[0]!;
      const rejected = reduceStandaloneReviewMachine(awaiting, {
        kind: "result-rejected",
        request: { ...slot.attempts[0], slotId: "slot:not-in-roster" as typeof slot.attempts[0]["slotId"] },
        message: "spawn failed",
      });

      expect(rejected.ok).toBe(false);
      if (rejected.ok) return;
      expect(rejected.error.kind).toBe("unknown-slot");
      expect(rejected.error.message).toContain("not pending");
    });
  });
});

describe("prepareStandaloneReview refuses a roster that diverges from the selection", () => {
  const errorsOf = (input: ReturnType<typeof preparationInput>): readonly string[] => {
    const prepared = prepareStandaloneReview(input);
    expect(prepared.ok).toBe(false);
    if (prepared.ok) throw new Error("expected the roster to be refused");
    return prepared.error.errors;
  };

  it("accepts the canonical roster these cases are varied from", () => {
    expect(prepareStandaloneReview(preparationInput()).ok).toBe(true);
  });

  it("refuses a roster whose authorities name another run", () => {
    const foreign = rawStandaloneRoster().map((slot) => ({
      ...slot,
      attempts: slot.attempts.map((attempt) => ({ ...attempt, runId: "run.foreign" })),
    }));
    expect(errorsOf(preparationInput({ roster: foreign })).join(" ")).toMatch(/run/i);
  });

  it("refuses a roster whose authorities claim another program", () => {
    const wrongProgram = rawStandaloneRoster().map((slot) => ({
      ...slot,
      attempts: slot.attempts.map((attempt) => ({ ...attempt, program: "wave-gate" })),
    }));
    expect(errorsOf(preparationInput({ roster: wrongProgram })).join(" ")).toMatch(/program/i);
  });

  it("refuses a roster carrying a real reviewer role the selection did not choose", () => {
    // `comment-analyzer` is a legitimate reviewer, so this clears the shape
    // check and lands on the roster-vs-selection comparison rather than on
    // `malformed-attempt-authority` the way an unknown role would.
    const wrongRole = rawStandaloneRoster().map((slot, index) => index === 1
      ? { ...slot, attempts: slot.attempts.map((attempt) => ({ ...attempt, role: "comment-analyzer" })) }
      : slot);
    expect(errorsOf(preparationInput({ roster: wrongRole })).length).toBeGreaterThan(0);
  });

  it("refuses a roster whose selected roles appear in the wrong order", () => {
    const reversed = [...rawStandaloneRoster()].reverse();
    expect(errorsOf(preparationInput({ roster: reversed })).length).toBeGreaterThan(0);
  });

  it("refuses a roster missing a slot the selection requires", () => {
    expect(errorsOf(preparationInput({ roster: rawStandaloneRoster().slice(0, 1) })).length).toBeGreaterThan(0);
  });
});
