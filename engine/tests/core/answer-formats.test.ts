/**
 * Every role whose answer the engine parses is told its format by the engine
 * (ADR-0214), from the value its parser runs. An agent definition may be older
 * or newer than the engine that reads the answer, so it is never the only
 * place a format is stated.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ANSWER_FORMATS, withAnswerFormat } from "../../src/core/answer-formats";
import { AGENT_CATALOG, AGENT_POLICIES, type AgentKind, type LoomAgentName } from "../../src/core/model-profiles";
import { appendixText, issuedRequestInstruction, licensedAppendixKind, type RetryAppendix } from "../../src/core/issued-request-task";
import { parseInterviewDigest } from "../../src/core/panel-contract";
import { reconcileSpecCheck, parseSpecCheckOutput } from "../../src/core/spec-check";
import { manualOverrideFloor } from "../../src/core/requirement-coverage";
import { SPEC_CHECK_FOOTER_FORMAT } from "../../src/core/spec-check-footer";
import { REVIEWER_RESULT_INSTRUCTION } from "../../src/core/spawn-task-text";
import { answerShape } from "../../src/core/answer-shape";
import { DECOMPOSE_FIELDS, DECOMPOSE_TASK_FIELDS } from "../../src/core/decompose-payload";
import {
  agentIdSchema, coverageRefsSchema, fingerprintSchema, positiveIntegerSchema, sourcePathSchema, visibleTextSchema,
} from "../../src/core/security-audit-contract";
import { verifierVoteShape } from "../../src/core/security-adjudication";
import { baseBlockSchema } from "../../src/core/security-lens-index";
import { findResidualPlaceholders } from "../../src/core/validate-template-substitution";
import { agentRequestAuthority } from "../fixtures/agent-request-authority";
import { projectEmissionTaskText, type IssuedSpawnEmissionRoute } from "../../src/core/issued-emission-capability";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import { emissionProducerOf } from "../../src/core/request-emission-route";
import { emissionRouteFor, EXTRACTION_ROUTE, JUDGE_V1, REFUTATION_V1, REVIEWER_V2 } from "../fixtures/issued-emission";
import { formatOf } from "../fixtures/stated-format";
import { assignUnits, HUNTER_UNIT_RULES, parseUnitResults, recordUnitResult, seedCoverageUnit, TERMINAL_DISPOSITIONS } from "../../src/core/security-coverage";
import { aSeed, aUnitResult, HUNTER_AGENT, ok } from "../security/fixtures";
import { governedExamples, readGovernedDocs } from "../support/doc-wire-examples";
import { documentedValue, WIRE_SHAPES } from "../support/doc-wire-shapes";
import type { WireShapeId } from "../support/doc-wire-shape-ids";

const statedBy = (kind: "issued" | "spawned"): readonly LoomAgentName[] =>
  AGENT_POLICIES.map(({ agent }) => agent).filter((agent) => ANSWER_FORMATS[agent].kind === kind);

/** The emission tool of each payload a request may owe. */
const TOOL = { "reviewer-payload": REVIEWER_V2, "refutation-verdict": REFUTATION_V1, "judge-verdict": JUDGE_V1 } as const;

/** Where the format of each catalog kind's answer may be stated; any other place is a role nobody told. */
const ALLOWED: Readonly<Record<AgentKind["kind"], readonly (typeof ANSWER_FORMATS)[LoomAgentName]["kind"][]>> = {
  reviewer: ["carried"],
  impl: ["carried"],
  "spec-check": ["issued"],
  "review-verifier": ["issued"],
  "security-verdict": ["issued", "spawned"],
  "arch-panel": ["issued", "spawned", "document"],
  phase: ["spawned", "document"],
  utility: ["unparsed"],
};

describe("every catalog role has an answer format", () => {
  it("answers for exactly the roles of the catalog", () => {
    expect(Object.keys(ANSWER_FORMATS).sort()).toEqual(Object.keys(AGENT_CATALOG).sort());
  });

  it.each(AGENT_POLICIES.map(({ agent, kind }) => [agent, kind.kind] as const))("%s (%s) is told where its kind allows", (agent, kind) => {
    expect(ALLOWED[kind]).toContain(ANSWER_FORMATS[agent].kind);
  });

  it("states a format for each role whose final message is parsed", () => {
    expect(statedBy("issued")).toEqual(["arch-judge-agent", "review-verifier-agent", "security-verifier-agent", "spec-check-invoker"]);
    expect(statedBy("spawned")).toEqual(["arch-interviewer-agent", "decompose-agent", "security-hunter-agent", "security-critic-agent"]);
  });

  it("keeps the reviewers' format in their packet and the implementers' in their brief", () => {
    for (const { agent, kind } of AGENT_POLICIES) {
      if (kind.kind === "reviewer") expect(ANSWER_FORMATS[agent]).toEqual({ kind: "carried", by: "context-packet" });
      if (kind.kind === "impl") expect(ANSWER_FORMATS[agent]).toEqual({ kind: "carried", by: "implementation-brief" });
    }
  });

  it.each([...statedBy("issued"), ...statedBy("spawned")].map((agent) => [agent] as const))("%s: is no unfilled template and stays short", (agent) => {
    expect(findResidualPlaceholders(formatOf(agent))).toEqual([]);
    expect(formatOf(agent).length).toBeLessThan(agent === "security-hunter-agent" ? 4_096 : 1_024);
  });
});

/** Every key of a JSON value, at any depth. */
const keysOf = (value: unknown): readonly string[] => {
  if (Array.isArray(value)) return value.flatMap(keysOf);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, entry]) => [key, ...keysOf(entry)]);
};

describe("a stated format is the one its parser admits", () => {
  const examples = governedExamples(readGovernedDocs());
  it.each([
    ["arch-judge-agent", "judge-verdict"],
    ["review-verifier-agent", "refutation-verdict"],
    ["security-verifier-agent", "security-verification-result"],
    ["security-hunter-agent", "security-hunter-result"],
    ["security-critic-agent", "security-critic-result"],
  ] as const satisfies readonly (readonly [LoomAgentName, WireShapeId])[])("%s: names every key of an answer the parser admits", (agent, shapeId) => {
    const documented = examples.filter((example) => example.shapeId === shapeId);
    expect(documented.length).toBeGreaterThan(0);
    for (const { text } of documented) {
      const answer = documentedValue(shapeId, text);
      expect(WIRE_SHAPES[shapeId].parse(answer)).toEqual({ ok: true });
      for (const key of keysOf(answer)) expect(formatOf(agent)).toContain(`"${key}"`);
    }
  });

  it("tells the judge the score range and the order its parser enforces", () => {
    expect(formatOf("arch-judge-agent")).toContain('"score": integer 0..10, "fatal_flaw": string|null');
    expect(formatOf("arch-judge-agent")).toContain("highest score first");
  });

  it("tells the hunter its three verdicts, and the hunter and critic what they may leave out", () => {
    for (const text of ['"verdict": "confirmed"', '"verdict": "needs_validation"', '"verdict": "rejected"', '"findings"?', '"unresolved"?']) {
      expect(formatOf("security-hunter-agent")).toContain(text);
    }
    expect(formatOf("security-critic-agent")).toContain('"lifecycle"?');
  });

  it("tells the critic where its `brief` comes from, that `stop` is required and what each value must come with (ADR-0218)", () => {
    expect(formatOf("security-critic-agent")).toContain('"brief": ');
    expect(formatOf("security-critic-agent")).toContain("brief is the id your brief states, copied exactly");
    expect(formatOf("security-critic-agent")).toContain('"stop": boolean');
    expect(formatOf("security-critic-agent")).toContain("stop is true when no work remains, and then missingUnits and reassignIds are empty");
    expect(formatOf("security-critic-agent")).toContain("stop is false when work remains, and then at least one of them names it");
  });

  describe("the hunter's unit rules are the ones that settle a unit", () => {
    const unit = ok(seedCoverageUnit(aSeed()));
    const { ledger } = ok(assignUnits([unit], [{ coverageId: unit.coverage_id, agentId: HUNTER_AGENT }]));
    const settles = (overrides: Record<string, unknown>): boolean => {
      const [result] = ok(parseUnitResults([aUnitResult(overrides)]));
      if (result === undefined) throw new Error("expected one unit result");
      return recordUnitResult(ledger, result).ok;
    };
    const LISTS = { fingerprints: ["a:1"], unresolved: ["the sink is generated"] } as const;
    const lengths = [true, false].flatMap((fingerprints) => [true, false].map((unresolved) => ({ fingerprints, unresolved })));

    it.each(TERMINAL_DISPOSITIONS)("%s: states what each list must hold", (status) => {
      const admitted = lengths.filter(({ fingerprints, unresolved }) => settles({
        status, fingerprints: fingerprints ? LISTS.fingerprints : [], unresolved: unresolved ? LISTS.unresolved : [],
      }));
      const amount = (list: keyof typeof LISTS): string => {
        const filled = new Set(admitted.map((lists) => lists[list]));
        if (filled.size === 2) return "any";
        return filled.has(true) ? "one or more" : "no";
      };
      expect(admitted.length).toBeGreaterThan(0);
      expect(HUNTER_UNIT_RULES).toMatch(new RegExp(`(^|; )${status}: ${amount("fingerprints")} fingerprints, ${amount("unresolved")} unresolved[;.]`, "m"));
    });

    it("asks every status for checks and for exactly the paths they review", () => {
      const [check] = aUnitResult().checks as readonly Record<string, unknown>[];
      const settled = { covered: {}, candidate: { fingerprints: LISTS.fingerprints }, blocked: { unresolved: LISTS.unresolved } };
      for (const status of TERMINAL_DISPOSITIONS) {
        const lists = { status, ...settled[status] };
        expect(settles(lists), status).toBe(true);
        expect(settles({ ...lists, reviewedPaths: [], checks: [] }), status).toBe(false);
        expect(settles({ ...lists, reviewedPaths: ["src/api/login.ts", "src/unchecked.ts"] }), status).toBe(false);
        expect(settles({ ...lists, checks: [{ ...check, reviewed_paths: ["src/api/login.ts", "src/unnamed.ts"] }] }), status).toBe(false);
      }
      expect(HUNTER_UNIT_RULES).toContain("one or more reviewedPaths and one or more checks, and reviewedPaths is exactly the paths its checks review.");
    });

    it("is told to the hunter", () => {
      expect(formatOf("security-hunter-agent")).toContain(`\n${HUNTER_UNIT_RULES}\n`);
    });
  });

  it.each([
    ["visible text", visibleTextSchema, "string", ["seen"], ["", 1, null]],
    ["a source path", sourcePathSchema, "string", ["src/a.ts"], ["/etc/a", 1, null]],
    ["an agent id", agentIdSchema, "string", ["security-hunter-agent"], ["Not An Id", 1, null]],
    ["a fingerprint", fingerprintSchema, "string", ["auth.bypass:login"], ["", 1, null]],
    ["a base block", baseBlockSchema, "string", ["ATTACK-CLASSES.md#injection"], ["", 1, null]],
    ["a wave", positiveIntegerSchema, "positive integer", [1, 7], [0, -1, 1.5, "1", null]],
  ] as const)("names %s by the form its check admits", (_name, schema, form, admitted, refused) => {
    expect(answerShape(schema)).toBe(form);
    for (const value of admitted) expect(schema.safeParse(value).success, JSON.stringify(value)).toBe(true);
    for (const value of refused) expect(schema.safeParse(value).success, JSON.stringify(value)).toBe(false);
  });

  it("names exactly the coverage coordinates their parser reads, and which one may be left out", () => {
    const stated = [...answerShape(coverageRefsSchema).matchAll(/"(\w+)"(\??): string/g)].map(([, key = "", optional]) => ({ key, optional: optional === "?" }));
    const whole = Object.fromEntries(stated.map(({ key }) => [key, "x"]));
    expect(coverageRefsSchema.safeParse(whole).success).toBe(true);
    expect(coverageRefsSchema.safeParse({ ...whole, other: "x" }).success).toBe(false);
    for (const { key, optional } of stated) {
      const { [key]: _left, ...rest } = whole;
      expect(coverageRefsSchema.safeParse(rest).success, key).toBe(optional);
    }
  });

  it("counts neither an empty finding line nor one that says none", () => {
    const { critical, high, medium } = parseSpecCheckOutput("SPEC_CHECK_WAVE: 3\nCRITICAL: none\nHIGH:\nMEDIUM: drift\nSPEC_CHECK_VERDICT: PASSED");
    expect({ critical, high, medium }).toEqual({ critical: [], high: [], medium: ["drift"] });
  });

  it("names exactly the keys of the decompose object and of a Task, and the trace version", () => {
    expect(formatOf("decompose-agent")).toContain(
      `with exactly these keys: ${DECOMPOSE_FIELDS.join(", ").replace("spec_trace_version", "spec_trace_version (2)")}.\n`);
    expect(formatOf("decompose-agent")).toContain(`every Task has exactly these keys: ${DECOMPOSE_TASK_FIELDS.join(", ")}.\n`);
  });

  /** The lines the digest format states, and the choices one of them lists. */
  const interviewLines = formatOf("arch-interviewer-agent").split("\n").filter((line) => line.startsWith("**"));
  const choicesOf = (line: string): readonly string[] => (/<([^>]*)>/.exec(line)?.[1] ?? "").split(" | ");
  /** The digest with each line's first choice, but `value` on the `changed` line. */
  const digest = (changed: string | null, value = ""): string => interviewLines.map((line) => {
    const [label = ""] = line.split(" <");
    return `${label} ${line === changed ? value : choicesOf(line)[0]}`;
  }).join("\n");

  it("lists for each interview field the vocabulary its parser enforces, and none for free text", () => {
    for (const line of interviewLines) {
      const choices = choicesOf(line);
      for (const choice of choices) expect(parseInterviewDigest(digest(line, choice)).ok, `${line}: ${choice}`).toBe(true);
      expect(parseInterviewDigest(digest(line, "zzz")).ok, line).toBe(choices[0] === "text");
    }
    expect(interviewLines.filter((line) => !line.includes("<text>"))).toHaveLength(4);
    const boundary = interviewLines.find((line) => line.startsWith("**Sensitive boundaries:**")) ?? "";
    expect(parseInterviewDigest(digest(boundary, "zzz"))).toEqual({
      ok: false, errors: ["Sensitive boundaries must begin with 'flagged' or 'none'"],
    });
  });

  it("states interview lines that, once filled in, are a digest", () => {
    expect(interviewLines).toHaveLength(14);
    expect(parseInterviewDigest(digest(null))).toMatchObject({
      ok: true, value: { primaryAxis: "simplicity", testabilityBar: "pure functional core", codebaseMaturity: "greenfield" },
    });
  });

  it("states a spec-check footer that, once filled in, reconciles", () => {
    const answer = (critical: readonly string[], verdict: string): string => [
      "SPEC_CHECK_WAVE: 3", ...critical.map((line) => `CRITICAL: ${line}`), "HIGH: drift",
      `SPEC_CHECK_CRITICAL_COUNT: ${critical.length}`, "SPEC_CHECK_HIGH_COUNT: 1", "SPEC_CHECK_MEDIUM_COUNT: 0", `SPEC_CHECK_VERDICT: ${verdict}`,
    ].join("\n");
    for (const [critical, verdict] of [[[], "PASSED"], [["FR-001 missing"], "BLOCKED"]] as const) {
      const settled = reconcileSpecCheck(parseSpecCheckOutput(answer(critical, verdict)), 3, "now", manualOverrideFloor("format test"));
      expect(settled.kind).toBe("captured");
    }
    expect(SPEC_CHECK_FOOTER_FORMAT).toContain("SPEC_CHECK_VERDICT is PASSED when SPEC_CHECK_CRITICAL_COUNT is 0, else BLOCKED.");
    const order = ["SPEC_CHECK_WAVE:", "CRITICAL:", "HIGH:", "MEDIUM:", "SPEC_CHECK_CRITICAL_COUNT", "SPEC_CHECK_HIGH_COUNT", "SPEC_CHECK_MEDIUM_COUNT", "SPEC_CHECK_VERDICT"];
    const at = order.map((name) => SPEC_CHECK_FOOTER_FORMAT.indexOf(name));
    expect(at).toEqual([...at].sort((left, right) => left - right));
    expect(at[0]).toBeGreaterThanOrEqual(0);
  });

  it.each([
    ["SPEC_CHECK_WAVE"], ["SPEC_CHECK_CRITICAL_COUNT"], ["SPEC_CHECK_HIGH_COUNT"], ["SPEC_CHECK_MEDIUM_COUNT"], ["SPEC_CHECK_VERDICT"],
  ])("refuses a footer without %s by the name the request states", (marker) => {
    const lines = ["SPEC_CHECK_WAVE: 3", "SPEC_CHECK_CRITICAL_COUNT: 0", "SPEC_CHECK_HIGH_COUNT: 0", "SPEC_CHECK_MEDIUM_COUNT: 0", "SPEC_CHECK_VERDICT: PASSED"];
    const parsed = parseSpecCheckOutput(lines.filter((line) => !line.startsWith(`${marker}:`)).join("\n"));
    expect(SPEC_CHECK_FOOTER_FORMAT).toContain(marker);
    expect(reconcileSpecCheck(parsed, 3, "now", manualOverrideFloor("format test"))).toMatchObject({
      kind: "evidence-failed", specCheck: { error: `${marker} marker not found - re-run /wave-gate` },
    });
  });

  it("tells a verifier apart a missing fact it left out and one it left blank", () => {
    const refusal = (value: unknown) => verifierVoteShape.missingFact.safeParse(value).error?.issues.map(({ message }) => message);
    expect(refusal(undefined)).toEqual(["required (null when none)"]);
    expect(refusal(" ")).toEqual(["expected null or visible prose"]);
    expect(refusal(null)).toBeUndefined();
  });
});

describe("an issued request states its format from the first attempt", () => {
  const route = emissionRouteFor(REVIEWER_V2);
  const PROGRAM = {
    "arch-judge-agent": "architecture-panel", "review-verifier-agent": "refutation-panel",
    "security-verifier-agent": "security-verification", "spec-check-invoker": "wave-gate",
  } as const;
  const request = (role: keyof typeof PROGRAM, attempt: 1 | 2) =>
    agentRequestAuthority("run.answer-formats", { program: PROGRAM[role], role, attempt });
  const APPENDIX = {
    "arch-judge-agent": { kind: "panel-judge-retry", diagnostic: "refused" },
    "review-verifier-agent": { kind: "refutation-retry", diagnostic: "refused" },
    "security-verifier-agent": { kind: "security-verifier-retry", diagnostic: "refused" },
    "spec-check-invoker": { kind: "spec-check-retry", reason: "refused" },
  } as const satisfies Record<keyof typeof PROGRAM, RetryAppendix>;

  it.each(Object.keys(PROGRAM).map((role) => [role as keyof typeof PROGRAM] as const))("%s: exactly once, on both attempts", (role) => {
    expect(issuedRequestInstruction(request(role, 1)).split(formatOf(role))).toHaveLength(2);
    const retry = request(role, 2);
    expect(licensedAppendixKind(retry)).toBe(APPENDIX[role].kind);
    expect(`${issuedRequestInstruction(retry)}\n${appendixText(route, APPENDIX[role])}`.split(formatOf(role))).toHaveLength(2);
  });

  it("reads the role's entry whatever the program, so a role declared issued is always told", () => {
    for (const role of statedBy("issued")) {
      for (const program of ["wave-gate", "standalone-review", "refutation-panel", "security-verification", "architecture-panel"] as const) {
        for (const attempt of [1, 2] as const) {
          const instruction = issuedRequestInstruction(agentRequestAuthority("run.answer-formats", { program, role, attempt }));
          expect(instruction.endsWith(`\n${formatOf(role)}`), `${program}/${role}/${attempt}`).toBe(true);
        }
      }
    }
  });

  it("covers every role declared issued", () => {
    expect(Object.keys(PROGRAM).sort()).toEqual([...statedBy("issued")].sort());
  });

  it("does not grow a reviewer's request: its packet already states the format", () => {
    for (const program of ["wave-gate", "standalone-review"] as const) {
      expect(issuedRequestInstruction(agentRequestAuthority("run.answer-formats", { program, role: "code-reviewer", attempt: 1 }))).toBe(REVIEWER_RESULT_INSTRUCTION);
    }
  });
});

/**
 * A request that names an emission tool asks for the call as the final action
 * and for the final message only when the call fails. Any other sentence that
 * demands the final message would give the child two contracts.
 */
describe("no request demands both the tool and the final message", () => {
  const DEMANDS_MESSAGE = /your final message (?:is|must be)/i;
  const PROGRAMS = ["wave-gate", "standalone-review", "refutation-panel", "security-verification", "architecture-panel"] as const;
  const RETRY: Readonly<{ [K in RetryAppendix["kind"]]: Extract<RetryAppendix, { kind: K }> }> = {
    none: { kind: "none" },
    "wave-reviewer-retry": { kind: "wave-reviewer-retry", reason: "refused", protocolVersion: 2 },
    "spec-check-retry": { kind: "spec-check-retry", reason: "refused" },
    "refutation-retry": { kind: "refutation-retry", diagnostic: "refused" },
    "security-verifier-retry": { kind: "security-verifier-retry", diagnostic: "refused" },
    "panel-judge-retry": { kind: "panel-judge-retry", diagnostic: "refused" },
    "standalone-retry": { kind: "standalone-retry", diagnostic: "refused", protocolVersion: 2 },
    "standalone-restart": { kind: "standalone-restart", diagnostic: "refused", protocolVersion: 2 },
  };
  /** All an issued request says of the answer, on `route`: its instruction, the route's own words and the retry's. */
  const said = (request: AgentRequestAuthority, route: IssuedSpawnEmissionRoute): string =>
    `${projectEmissionTaskText(route, issuedRequestInstruction(request)).instruction}\n${appendixText(route, RETRY[licensedAppendixKind(request) ?? "none"])}`;
  const requests = PROGRAMS.flatMap((program) => AGENT_POLICIES.flatMap(({ agent: role }) => ([1, 2] as const).map((attempt) =>
    agentRequestAuthority("run.answer-formats", { program, role, attempt }))));
  const withTool = requests.flatMap((request) => {
    const kind = emissionProducerOf(request);
    return kind === null ? [] : [{ request, route: emissionRouteFor(TOOL[kind]) }];
  });

  it("holds for every role, program and attempt that owes a tool payload", () => {
    expect(new Set(withTool.map(({ request }) => request.role))).toEqual(new Set([
      ...AGENT_POLICIES.flatMap(({ agent, kind }) => kind.kind === "reviewer" ? [agent] : []), "review-verifier-agent", "arch-judge-agent",
    ]));
    for (const { request, route } of withTool) {
      const text = said(request, route);
      expect(text, `${request.program}/${request.role}/${request.attempt}`).toContain("make that tool call your primary final action");
      expect(text, `${request.program}/${request.role}/${request.attempt}`).not.toMatch(DEMANDS_MESSAGE);
    }
  });

  it("names no tool to a request without one, and asks its verdict of a verifier and a judge all the same", () => {
    for (const request of requests) expect(said(request, EXTRACTION_ROUTE)).not.toMatch(/\btool\b/);
    for (const role of ["review-verifier-agent", "arch-judge-agent"] as const) {
      expect(formatOf(role).startsWith("Your answer is exactly one JSON object of this shape")).toBe(true);
    }
  });

  it("asks the final message of each role that has no tool to call", () => {
    for (const role of ["security-verifier-agent", "security-hunter-agent", "security-critic-agent", "decompose-agent"] as const) {
      expect(formatOf(role)).toMatch(DEMANDS_MESSAGE);
    }
  });
});

describe("withAnswerFormat", () => {
  it.each(statedBy("spawned").map((agent) => [agent] as const))("%s: appends its format once, under either name", (agent) => {
    const told = withAnswerFormat(agent, "Do the work.");
    expect(told).toBe(`Do the work.\n\n${formatOf(agent)}`);
    expect(withAnswerFormat(`loom:${agent}`, "Do the work.")).toBe(told);
    expect(withAnswerFormat(agent, told)).toBe(told);
  });

  it("changes no other spawn", () => {
    for (const agent of ["code-reviewer", ...statedBy("issued"), "brainstorm-agent", "Explore", "other:security-critic-agent", null, undefined]) {
      expect(withAnswerFormat(agent, "Do the work.")).toBe("Do the work.");
    }
  });
});

describe("Claude Code's spawn shim", () => {
  it("hands the roles told at the spawn, and no other, to the engine when no TaskGraph exists: a security audit has none", () => {
    const shim = readFileSync(fileURLToPath(new URL("../../../hooks/scripts/validate-task-execution.sh", import.meta.url)), "utf8");
    expect([...shim.matchAll(/\*([a-z-]+)\*/g)].map(([, agent]) => agent).sort()).toEqual([...statedBy("spawned")].sort());
  });
});
