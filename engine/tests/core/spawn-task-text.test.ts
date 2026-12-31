/**
 * The pure spawn task text: every marker, delivery bootstrap and instruction an
 * engine-issued spawn carries, rendered from plain facts with no run directory.
 * The shell's observation and refusals are covered by spawn-admission.test.ts.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import {
  archivedReviewerInstructionPaths,
  contextPacketReaderPath,
  issuedTaskForDispatch,
  parseIssuedPanelViewPath,
  parseIssuedTaskIdentity,
  renderSpawnTaskText,
  requiredSkillMarker,
  REVIEWER_RESULT_INSTRUCTION,
  type LicensedAppendixTail,
  type SpawnTaskFacts,
  waveV5PayloadLines,
  waveV6PayloadLines,
  wavePriorFindingsSkeleton,
} from "../../src/core/spawn-task-text";
import {
  CITATION_RULE, citationFormsText, parseReviewerPayloadV6, parseWaveReviewerPayloadV5, WAVE_PRIOR_OMISSION_RULE,
} from "../../src/core/reviewer-protocol";
import type { DiagnosticFrame } from "../../src/core/reviewer-retry";
import { STANDALONE_SUCCESSOR_ROSTER_RULE } from "../../src/core/standalone-lineage-contract";
import { FROZEN_DIFF_PAGE_UNITS, freezeDiff } from "../../src/core/standalone-read-coverage";
import { agentRequestAuthority } from "../fixtures/agent-request-authority";

const DIGEST = "c".repeat(64);
/** The canonical request authority fixture, as the render reads it: request
 *  `req-1` over `DIGEST` in the standalone program. */
const authority = (overrides: Readonly<Record<string, unknown>> = {}): AgentRequestAuthority =>
  agentRequestAuthority("run.spawn-task-text", {
    requestId: "req-1",
    contextDigest: DIGEST,
    program: "standalone-review",
    ...overrides,
  });

/** A frozen diff minted by the production constructor, never a forged literal. */
const frozenDiff = (files: Parameters<typeof freezeDiff>[0]["files"]) =>
  freezeDiff({ baseRevision: "a".repeat(40), headRevision: "b".repeat(40), files });

const facts = (overrides: Partial<SpawnTaskFacts> = {}): SpawnTaskFacts => ({
  authority: authority(),
  runDirectory: "/run/dir",
  packageRoot: "/pkg",
  standalone: false,
  descriptor: "",
  instruction: "Complete the request.",
  reviewer: null,
  panelViewPath: null,
  ...overrides,
});

describe("renderSpawnTaskText", () => {
  it("renders the shared marker block then the instruction for a plain request", () => {
    expect(renderSpawnTaskText(facts())).toBe(
      "LOOM_REQUEST_ID: req-1\n" +
      `LOOM_CONTEXT_DIGEST: ${DIGEST}\n` +
      `LOOM_CONTEXT_PATH: /run/dir/contexts/${DIGEST}.json\n` +
      "Complete the request.",
    );
  });

  it("prefixes the standalone marker and names the required Skill", () => {
    const text = renderSpawnTaskText(facts({ standalone: true, authority: authority({ requiredSkill: "distill" }) }));
    expect(text.startsWith("LOOM_REVIEW_CONTEXT: standalone\nLOOM_REQUEST_ID: req-1\n")).toBe(true);
    expect(text).toContain(requiredSkillMarker("distill"));
    expect(requiredSkillMarker(null)).toBe("");
  });

  it("delivers the section command only to the spec-check invoker and the security verifier", () => {
    for (const role of ["spec-check-invoker", "security-verifier-agent"] as const) {
      expect(renderSpawnTaskText(facts({ authority: authority({ role }) }))).toContain(
        `LOOM_CONTEXT_SECTION_COMMAND: 'bun' '--cwd=/' '/pkg/scripts/read-context-section.ts' '--packet' '/run/dir/contexts/${DIGEST}.json'\n`);
    }
    expect(renderSpawnTaskText(facts())).not.toContain("LOOM_CONTEXT_SECTION_COMMAND");
  });

  it("places the descriptor before the reviewer delivery and the instruction last", () => {
    const text = renderSpawnTaskText(facts({
      descriptor: "LOOM_EMISSION_TOOL: x\n",
      reviewer: { version: 2, readObligation: null },
      instruction: "tool-primary instruction",
    }));
    const descriptor = text.indexOf("LOOM_EMISSION_TOOL: x");
    const reader = text.indexOf("LOOM_CONTEXT_READ_COMMAND:");
    expect(descriptor).toBeGreaterThan(0);
    expect(reader).toBeGreaterThan(descriptor);
    // The packet's file name is its digest, which covers the request, role and Skill (ADR-0187).
    expect(text).toContain(`LOOM_CONTEXT_READ_COMMAND: 'bun' '--cwd=/' '${contextPacketReaderPath("/pkg")}' '--packet' '/run/dir/contexts/${DIGEST}.json'\n`);
    expect(text).toContain("A failed command says what was wrong: copy it again, or correct what you appended, and go on.");
    expect(text).toContain("its frozen schema and rubric govern your final output.\n");
    expect(text.endsWith("tool-primary instruction")).toBe(true);
  });

  it("names the archived v1 instructions and the successor purpose by version", () => {
    const archived = archivedReviewerInstructionPaths("/pkg", "code-reviewer");
    const v1 = renderSpawnTaskText(facts({ reviewer: { version: 1, ...archived } }));
    expect(v1).toContain(`Load the archived role instructions at ${JSON.stringify(archived.rolePath)}`);
    expect(v1).toContain("This is an issued schema-1 reviewer request.");
    const v3 = renderSpawnTaskText(facts({ reviewer: { version: 3 } }));
    // The packet's path ends the command, so what the reader finds after it was appended (loom#511).
    expect(v3).toContain(`LOOM_CONTEXT_READ_COMMAND: 'bun' '--cwd=/' '${contextPacketReaderPath("/pkg")}' '--purpose' 'standalone-successor' '--packet' '/run/dir/contexts/${DIGEST}.json'\n`);
    expect(v3).toContain("This is an explicitly issued standalone successor v3 request.");
    // Every label `predecessorContextLabel` gives an archived attempt, a restarted slot's included (ADR-0204).
    expect(v3).toContain("Browse an exact predecessor-context:ROLE[:restart-N][:attempt-2] using --archive LABEL");
    // The one roster wording the wire contract and the retry also carry (issue #185).
    expect(v3).toContain(STANDALONE_SUCCESSOR_ROSTER_RULE);
    expect(v1).not.toContain(STANDALONE_SUCCESSOR_ROSTER_RULE);
    expect(v1).not.toContain("--purpose");
  });

  it("lists exactly the text-diff files of a read obligation with their page counts", () => {
    // One text diff just over a page (so it spans two), one binary file.
    const diff = frozenDiff([
      { path: "src/a.ts", base: { kind: "absent" }, head: { kind: "text", text: "x".repeat(FROZEN_DIFF_PAGE_UNITS) } },
      { path: "img.png", base: { kind: "binary" }, head: { kind: "binary" } },
    ]);
    const textDiff = diff.files[0]!;
    if (textDiff.kind !== "text-diff") throw new Error("fixture file must carry a text diff");
    expect(textDiff.totalUnits).toBeGreaterThan(FROZEN_DIFF_PAGE_UNITS);
    expect(textDiff.totalUnits).toBeLessThanOrEqual(2 * FROZEN_DIFF_PAGE_UNITS);
    const text = renderSpawnTaskText(facts({ reviewer: { version: 2, readObligation: diff } }));
    expect(text).toContain("LOOM_READ_COVERAGE: every-frozen-diff-unit\n");
    expect(text).toContain(`Frozen diff to read (1 file(s)):\n- src/a.ts: ${textDiff.totalUnits} units, 2 page(s)\n`);
    expect(text).not.toContain("img.png");
    const empty = renderSpawnTaskText(facts({ reviewer: { version: 2, readObligation: frozenDiff([]) } }));
    expect(empty).toContain("No scoped file has a text diff; there is nothing to read.\n");
  });

  it("delivers the verified panel view path to a successor panel verifier", () => {
    const text = renderSpawnTaskText(facts({ panelViewPath: "/run/dir/views/v.txt" }));
    expect(text).toContain("LOOM_CONTEXT_VIEW_PATH: /run/dir/views/v.txt\n");
    expect(renderSpawnTaskText(facts())).not.toContain("LOOM_CONTEXT_VIEW_PATH");
    expect(text).toContain("views/v.txt\nThis current successor Refutation Panel has Read/Glob/Grep, not Bash.");
  });

  it("reads back the view path it rendered, and only one of the packet the task is bound to", () => {
    const view = (panelViewPath: string | null, instruction?: string) => {
      const text = renderSpawnTaskText(facts({ panelViewPath, ...(instruction === undefined ? {} : { instruction }) }));
      const identity = parseIssuedTaskIdentity(text);
      if (!("contextDigest" in identity)) throw new Error("the rendered task has no identity");
      return { digest: identity.contextDigest, read: parseIssuedPanelViewPath(text, identity) };
    };
    const { digest, read } = view(null, "Explain LOOM_CONTEXT_VIEW_PATH: /x");
    expect(read).toEqual({ ok: true, value: null });
    const path = `/run/artifacts/context-views/${digest}.md`;
    expect(view(path).read).toEqual({ ok: true, value: path });
    expect(view("/run/artifacts/context-views/other.md").read).toMatchObject({ ok: false, error: expect.stringContaining("not the view of the packet") });
    expect(view(path, "x\nLOOM_CONTEXT_VIEW_PATH: /other").read).toMatchObject({ ok: false, error: expect.stringContaining("contradictory") });
  });

  it("property: a shell-quoted command word survives any package path", () => {
    fc.assert(fc.property(fc.string({ maxLength: 20 }), (name) => {
      const packageRoot = `/pkg/${name}`;
      const text = renderSpawnTaskText(facts({ packageRoot, reviewer: { version: 2, readObligation: null } }));
      const quoted = `'${contextPacketReaderPath(packageRoot).replaceAll("'", "'\\''")}'`;
      expect(text).toContain(`LOOM_CONTEXT_READ_COMMAND: 'bun' '--cwd=/' ${quoted} '--packet' `);
    }), { numRuns: 100 });
  });
});

describe("REVIEWER_RESULT_INSTRUCTION", () => {
  it("is the exact packet-read final action publication and the Pi re-render share", () => {
    expect(REVIEWER_RESULT_INSTRUCTION).toBe(
      "Read the immutable context packet at LOOM_CONTEXT_PATH and emit only the required reviewer result.",
    );
  });
});

describe("issuedTaskForDispatch", () => {
  const rendered = renderSpawnTaskText(facts({ instruction: REVIEWER_RESULT_INSTRUCTION }));
  const appendix = "SPEC_CHECK_VERDICT missing";
  const RETRY_FRAME: DiagnosticFrame = Object.freeze({
    before: "YOUR PREVIOUS ATTEMPT WAS REJECTED.\n\nParser rejection reason: ",
    after: "\n\nEmit the spec-check footer.",
    encode: (diagnostic) => JSON.stringify(diagnostic),
  });
  const dispatchOf = (issuedTask: string, licensed: LicensedAppendixTail) =>
    issuedTaskForDispatch({ rendered, issuedTask, licensed });

  it("dispatches a first attempt that is the render itself", () => {
    expect(dispatchOf(rendered, { kind: "none" })).toEqual({ kind: "issued", task: rendered });
  });

  it("dispatches an attempt-2 issued task whose tail is exactly the licensed words", () => {
    const issued = `${rendered}\n${appendix}`;
    expect(dispatchOf(issued, { kind: "words", text: appendix })).toEqual({ kind: "issued", task: issued });
  });

  it("refuses a rewritten tail: equality, not shape", () => {
    // The words come from the run's rejection record; anything else is text the
    // engine never issued, however appendix-shaped it looks.
    const dispatch = dispatchOf(`${rendered}\n${appendix} (retry harder)`, { kind: "words", text: appendix });
    expect(dispatch.kind).toBe("refused");
    if (dispatch.kind !== "refused") return;
    expect(dispatch.reason).toContain("is not the one the request licenses");
    expect(dispatch.reason).toContain('fresh "SPEC_CHECK_VERDICT missing" / issued "SPEC_CHECK_VERDICT missing (retry harder)"');
  });

  it("refuses a tail on a request that licenses no appendix — the old silent fallback", () => {
    // The binding is inside the render, so a tail means a second composer ran;
    // the refusal names the offending CONTENT line, not the separator newline.
    expect(dispatchOf(`${rendered}\nReview Task T1.`, { kind: "none" }))
      .toEqual({ kind: "refused", reason: 'the request licenses no retry appendix, but "Review Task T1." follows the render' });
  });

  it("refuses a head-only task on a request that licenses words, naming the missing tail", () => {
    const dispatch = dispatchOf(rendered, { kind: "words", text: appendix });
    expect(dispatch.kind).toBe("refused");
    if (dispatch.kind !== "refused") return;
    expect(dispatch.reason).toContain("<end>");
  });

  it("dispatches an unobservable diagnostic inside the licensed frame, and only one line of it", () => {
    const licensed: LicensedAppendixTail = { kind: "frame-only", frame: RETRY_FRAME };
    const issued = `${rendered}\n${RETRY_FRAME.before}${JSON.stringify(appendix)}${RETRY_FRAME.after}`;
    expect(dispatchOf(issued, licensed)).toEqual({ kind: "issued", task: issued });
    // A two-line fact, a blank one, and none at all are all refusals.
    expect(dispatchOf(`${rendered}\n${RETRY_FRAME.before}"a\nb"${RETRY_FRAME.after}`, licensed).kind).toBe("refused");
    expect(dispatchOf(`${rendered}\n${RETRY_FRAME.before}   ${RETRY_FRAME.after}`, licensed).kind).toBe("refused");
    expect(dispatchOf(`${rendered}\n${RETRY_FRAME.before}${RETRY_FRAME.after}`, licensed).kind).toBe("refused");
  });

  it("refuses another program's appendix inside the licensed frame", () => {
    // A standalone retry's block on a spec-check request: the idea is identical,
    // the frame is not — so shape alone would have dispatched it.
    const foreign = `${rendered}\n\nYour previous attempt was rejected by the engine's admission check.\n"marker not found"`;
    const dispatch = dispatchOf(foreign, { kind: "frame-only", frame: RETRY_FRAME });
    expect(dispatch.kind).toBe("refused");
    if (dispatch.kind !== "refused") return;
    expect(dispatch.reason).toContain("is not the licensed frame");
    expect(dispatch.reason).toContain(JSON.stringify("YOUR PREVIOUS ATTEMPT WAS REJECTED."));
  });

  it("refuses a divergent head instead of substituting the fresh render, and names where they differ", () => {
    const retry = renderSpawnTaskText(facts({
      instruction: "Read the immutable context packet at LOOM_CONTEXT_PATH, then retry the exact current Wave Review Packet slot.",
    }));
    const dispatch = dispatchOf(retry, { kind: "none" });
    expect(dispatch.kind).toBe("refused");
    if (dispatch.kind !== "refused") return;
    expect(dispatch.reason).toContain("does not begin with the fresh render");
    expect(dispatch.reason).toContain(`line 4: fresh ${JSON.stringify(REVIEWER_RESULT_INSTRUCTION)}`);
  });
});

describe("the Wave v5 payload skeleton (ADR-0128)", () => {
  const ids = ["code-reviewer-1", "type-design-analyzer-2", "x:y \"quoted\""] as const;
  const skeletonOf = (lines: string): unknown => {
    const start = lines.indexOf("{");
    return JSON.parse(lines.slice(start, lines.lastIndexOf("}") + 1));
  };

  it("prints a skeleton that parses as JSON and keys every issued ID, in issued order", () => {
    const skeleton = JSON.parse(wavePriorFindingsSkeleton(5, ids)) as { schemaVersion: number; kind: string; prior_findings: object; findings: unknown[] };
    expect(skeleton).toMatchObject({ schemaVersion: 5, kind: "wave-review", findings: [] });
    expect(Object.keys(skeleton.prior_findings)).toEqual([...ids]);
    expect(skeletonOf(waveV5PayloadLines(ids))).toEqual(skeleton);
    expect(waveV5PayloadLines(ids)).toContain(`This request issues ${ids.length} prior Finding(s).`);
  });

  it("says an empty roster is {} rather than printing a skeleton", () => {
    const lines = waveV5PayloadLines([]);
    expect(lines).toContain("This request issues no prior Finding: \"prior_findings\" is {}.");
    expect(lines).not.toContain("Start from this skeleton");
  });

  it("states the omission rule the request is admitted under", () => {
    expect(waveV5PayloadLines(ids)).toContain(WAVE_PRIOR_OMISSION_RULE);
    expect(waveV5PayloadLines([])).toContain(WAVE_PRIOR_OMISSION_RULE);
  });

  it("an unfilled skeleton is refused by the request's own schema: every placeholder must be replaced", () => {
    const unfilled = parseWaveReviewerPayloadV5(new TextEncoder().encode(wavePriorFindingsSkeleton(5, ids)), ids);
    expect(unfilled.ok).toBe(false);
    if (!unfilled.ok) expect(unfilled.error.path).toBe(`/prior_findings/${ids[0]}/verdict`);
  });
});

describe("the v6 payload lines (ADR-0182)", () => {
  const ids = ["code-reviewer-1", "type-design-analyzer-2"] as const;
  const encode = (text: string) => new TextEncoder().encode(text);

  it("prints a skeleton that keys every issued ID, which the request's schema refuses unfilled", () => {
    const skeleton: unknown = JSON.parse(wavePriorFindingsSkeleton(6, ids));
    expect(skeleton).toEqual({ schemaVersion: 6, kind: "wave-review", findings: [],
      prior_findings: { "code-reviewer-1": "<your verdict>", "type-design-analyzer-2": "<your verdict>" } });
    expect(waveV6PayloadLines(ids)).toContain(wavePriorFindingsSkeleton(6, ids));
    expect(parseReviewerPayloadV6(encode(wavePriorFindingsSkeleton(6, ids)), { kind: "wave-review", priorRoster: ids }))
      .toMatchObject({ ok: false, error: { code: "invalid-payload", path: `/prior_findings/${ids[0]}` } });
  });

  it("shows both verdict forms with every citation form each admits, and no form it refuses", () => {
    const lines = waveV6PayloadLines(ids);
    const [fixed, open] = ["- fixed: ", "- not fixed: "].map((lead) => lines.split("\n").find((line) => line.startsWith(lead))!);
    expect(fixed).toContain(citationFormsText("fixedAt"));
    expect(fixed).toContain("removed-code");
    expect(open).toContain(citationFormsText("counterEvidence"));
    expect(open).not.toContain("removed-code");
    expect(lines).toContain(WAVE_PRIOR_OMISSION_RULE);
    expect(lines).toContain(CITATION_RULE);
  });

  it("an empty roster is {}, with no verdict form to fill", () => {
    const lines = waveV6PayloadLines([]);
    expect(lines).toContain("This request issues no prior Finding: \"prior_findings\" is {}.");
    expect(lines).not.toContain("\"fixedAt\"");
    expect(lines).toContain(CITATION_RULE);
  });

  it("delivers a standalone request its own envelope and its read obligation, and a Wave request neither", () => {
    const obligation = frozenDiff([{ path: "src/a.ts", base: { kind: "absent" }, head: { kind: "text", text: "x" } }]);
    const standalone = renderSpawnTaskText(facts({ standalone: true,
      reviewer: { version: 6, review: { kind: "standalone-review", readObligation: obligation } } }));
    expect(standalone).toContain('"schemaVersion" is 6 and its "kind" is "standalone-review"');
    expect(standalone).toContain("LOOM_READ_COVERAGE: every-frozen-diff-unit\n");
    expect(standalone).not.toContain("prior_findings");
    const wave = renderSpawnTaskText(facts({ reviewer: { version: 6, review: { kind: "wave-review", priorFindingIds: ids } } }));
    expect(wave).toContain(waveV6PayloadLines(ids));
    expect(wave).not.toContain("LOOM_READ_COVERAGE");
  });
});
