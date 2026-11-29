/**
 * The reviewer echo-binding contract: the canonical task a Pi extraction-only
 * child is dispatched with must still carry the Task binding the wave
 * publication appends after the rendered task, because the capture matcher
 * re-derives that binding from the child's echoed task (pi/reserved-results.ts,
 * `classifyMissingReservedResults`). A canonical re-render that dropped the
 * binding line — here the wording drift that erased it — terminally rejects
 * every attempt-1 reviewer capture and forces a whole attempt-2 round
 * (fugue-dags wave-gate, 2026-11-18): the matcher's diagnostic names the slot
 * "missing or mismatched" although the child ran to exit 0.
 *
 * Entries are built in the production envelope shape — the raw
 * `details.results` elements `pi/subagent-stop.ts` hands to
 * `parsePiSubagentResults` — never in the parser's own output shape.
 */
import { describe, expect, it } from "vitest";
import { classifyMissingReservedResults } from "../../../pi/reserved-results";
import {
  issuedTaskForDispatch,
  renderSpawnTaskText,
  REVIEWER_RESULT_INSTRUCTION,
  type LicensedAppendixTail,
  type SpawnTaskFacts,
} from "../../src/core/spawn-task-text";
import { withTaskBinding } from "../../src/core/issued-request-task";
import { agentRequestAuthority } from "../fixtures/agent-request-authority";

const DIGEST = "c".repeat(64);

const facts = (overrides: Partial<SpawnTaskFacts> = {}): SpawnTaskFacts => ({
  authority: agentRequestAuthority("run.review-echo-binding", {
    requestId: "req-1",
    contextDigest: DIGEST,
    role: "code-reviewer",
  }),
  runDirectory: "/run/dir",
  packageRoot: "/pkg",
  standalone: false,
  descriptor: "",
  instruction: REVIEWER_RESULT_INSTRUCTION,
  reviewer: null,
  panelViewPath: null,
  ...overrides,
});

/** The fresh extraction-only render, exactly as Pi's re-render composes it:
 *  the pure text plus the packet's Task binding. */
const renderedTask = withTaskBinding(renderSpawnTaskText(facts()), { kind: "task", taskId: "T1" });
/** The issued attempt-1 task: the render itself, binding included. */
const issuedTask = renderedTask;
/** An issued attempt-2 task: the same head, then the retry's own appendix. */
const issuedRetry = `${issuedTask}\n\nYour previous attempt was rejected by the engine's admission check.`;
/** What a render that lost the binding produces — the fugue-dags defect. */
const unboundTask = renderSpawnTaskText(facts());

const reservation = Object.freeze({
  agentType: "code-reviewer",
  taskId: "T1",
  kind: "non-implementation" as const,
});
const retryReservation = Object.freeze({
  agentType: "code-reviewer",
  taskId: null,
  kind: "non-implementation" as const,
});

/** One `details.results` element in the exact shape production hands the parser. */
const result = (task: string): unknown =>
  ({ agent: "code-reviewer", task, exitCode: 0, messages: [] });

/** The dispatch check for this head, against the tail the request licenses. */
const dispatchOf = (task: string, licensed: LicensedAppendixTail) =>
  issuedTaskForDispatch({ rendered: renderedTask, issuedTask: task, licensed });

describe("the Pi extraction-only canonical re-render keeps the echo binding", () => {
  it("dispatches the issued task itself: the publication's binding is inside the render", () => {
    expect(dispatchOf(issuedTask, { kind: "none" })).toEqual({ kind: "issued", task: issuedTask });
  });

  it("the capture matcher accepts a reserved T1 slot whose echo carries the canonical task", () => {
    const missing = classifyMissingReservedResults([reservation], [result(issuedTask)], false);
    expect(missing.reviews).toEqual([]);
  });

  it("a parseable echo that dropped the binding line is rejected for exactly that reason", () => {
    // The drifted echo PARSES fine — the rejection is the binding semantics
    // (`extractTaskId` finds no Task-ID token in the fresh render), not an
    // envelope shape rejection.
    const missing = classifyMissingReservedResults([reservation], [result(unboundTask)], false);
    expect(missing.reviews).toHaveLength(1);
    expect(missing.reviews[0]?.index).toBe(0);
  });

  it("refuses a bare render where the issued task is an attempt-2 retry, instead of dispatching it", () => {
    // The old fallback dispatched the appendix-less render here, prompting the
    // child for a first attempt it had already failed. Refusing names what is
    // missing instead.
    const licensed: LicensedAppendixTail = {
      kind: "words", text: "\nYour previous attempt was rejected by the engine's admission check.",
    };
    expect(dispatchOf(issuedTask, licensed)).toMatchObject({ kind: "refused" });
    expect(dispatchOf(issuedRetry, licensed)).toEqual({ kind: "issued", task: issuedRetry });
    const missing = classifyMissingReservedResults([retryReservation], [result(issuedRetry)], false);
    expect(missing.reviews).toEqual([]);
  });

  it("the standalone route keeps its marker and binding through the same composition", () => {
    const standaloneRendered = withTaskBinding(renderSpawnTaskText(facts({ standalone: true })), { kind: "task", taskId: "T1" });
    const standaloneDispatch = issuedTaskForDispatch({
      rendered: standaloneRendered, issuedTask: standaloneRendered, licensed: { kind: "none" },
    });
    expect(standaloneDispatch).toEqual({ kind: "issued", task: standaloneRendered });
    expect(standaloneRendered.startsWith("LOOM_REVIEW_CONTEXT: standalone\n")).toBe(true);
    const missing = classifyMissingReservedResults([reservation], [result(standaloneRendered)], false);
    expect(missing.reviews).toEqual([]);
  });
});
