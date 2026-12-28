/**
 * The one composition of an issued request's task text.
 *
 * `issuedRequestInstruction` consolidated the two attempt-1 Wave emission
 * sites' instruction literals into one function of the request authority, and
 * `taskBindingLine` replaced the Task/Wave suffix the Wave publication appended
 * by hand. The retry, Refutation-Panel and security-verifier seams still spell
 * their own instruction texts (byte-identical today) and are migrated by the
 * next slice. The tests here are about totality and about the two facts a
 * reviewer's capture depends on: the instruction it is told to follow, and the
 * Task/Wave binding the capture matcher re-derives from its echoed task.
 */
import { describe, expect, it } from "vitest";
import {
  appendixText,
  issuedRequestInstruction,
  licensedAppendixKind,
  refuseInconsistentAppendix,
  taskBindingLine,
  withTaskBinding,
  type IssuedTaskBinding,
} from "../../src/core/issued-request-task";
import { emissionRouteFor, REVIEWER_V2 } from "../fixtures/issued-emission";
import { REVIEWER_RESULT_INSTRUCTION } from "../../src/core/spawn-task-text";
import { VERIFICATION_RESULT_KIND } from "../../src/core/security-verification";
import { agentRequestAuthority } from "../fixtures/agent-request-authority";

const DIGEST = "d".repeat(64);
const authority = (overrides: Parameters<typeof agentRequestAuthority>[1] = {}) =>
  agentRequestAuthority("run.issued-request-task", { contextDigest: DIGEST, ...overrides });

describe("issuedRequestInstruction", () => {
  it("gives an attempt-1 Wave reviewer and an attempt-1 standalone reviewer the same instruction", () => {
    // The two used to differ by code path alone ("complete the exact Wave review
    // request" vs "emit only the required reviewer result"), which is what made
    // a re-emitted request's text differ from its first emission.
    expect(issuedRequestInstruction(authority({ program: "wave-gate", role: "code-reviewer", attempt: 1 })))
      .toBe(REVIEWER_RESULT_INSTRUCTION);
    expect(issuedRequestInstruction(authority({ program: "standalone-review", role: "code-reviewer", attempt: 1 })))
      .toBe(REVIEWER_RESULT_INSTRUCTION);
  });

  it("names the slot a Wave attempt-2 request retries, by role", () => {
    expect(issuedRequestInstruction(authority({ program: "wave-gate", role: "code-reviewer", attempt: 2 })))
      .toContain("retry the exact current Wave Review Packet slot");
    expect(issuedRequestInstruction(authority({ program: "wave-gate", role: "spec-check-invoker", attempt: 2 })))
      .toContain("retry the exact current Wave spec-check slot");
    expect(issuedRequestInstruction(authority({ program: "wave-gate", role: "spec-check-invoker", attempt: 2 })))
      .not.toContain("Wave Review Packet slot");
  });

  it("keeps the program-specific instructions of the Refutation Panel and the security verifier", () => {
    expect(issuedRequestInstruction(authority({ program: "refutation-panel", role: "review-verifier-agent" })))
      .toContain("complete the exact pending Refutation Panel request");
    expect(issuedRequestInstruction(authority({ program: "security-verification", role: "security-verifier-agent" })))
      .toContain(VERIFICATION_RESULT_KIND);
  });

  it("is defined for every program, role and attempt the authority can name", () => {
    const programs = ["architecture-panel", "refutation-panel", "wave-gate", "standalone-review", "security-verification"] as const;
    const roles = ["code-reviewer", "spec-check-invoker", "review-verifier-agent"] as const;
    for (const program of programs) {
      for (const role of roles) {
        for (const attempt of [1, 2] as const) {
          const instruction = issuedRequestInstruction(authority({ program, role, attempt }));
          expect(instruction.length, `${program}/${role}/${attempt}`).toBeGreaterThan(0);
          expect(instruction, `${program}/${role}/${attempt}`).toContain("LOOM_CONTEXT");
        }
      }
    }
  });
});

describe("taskBindingLine", () => {
  it("writes no line for a request that reviews a scope rather than a bound subject", () => {
    expect(taskBindingLine({ kind: "none" })).toBe("");
  });

  it("writes the Task the reviewer must name back, on its own trailing line", () => {
    const line = taskBindingLine({ kind: "task", taskId: "T1" });
    expect(line).toBe("\nReview Task T1.");
    expect(line.trimEnd().split("\n")).toHaveLength(2);
  });

  it("writes the Wave a spec-check verifies, never a Task line", () => {
    expect(taskBindingLine({ kind: "spec-check", wave: 3 })).toBe("\nSpec-check Wave 3.");
    expect(taskBindingLine({ kind: "spec-check", wave: 3 })).not.toContain("Review Task");
  });

  it("starts every binding with exactly one newline, so the render is never joined onto it", () => {
    const bindings: readonly IssuedTaskBinding[] = [
      { kind: "none" }, { kind: "task", taskId: "T7" }, { kind: "spec-check", wave: 12 },
    ];
    for (const binding of bindings) {
      const line = taskBindingLine(binding);
      if (line === "") continue;
      expect(line.startsWith("\n"), JSON.stringify(binding)).toBe(true);
      expect(line.startsWith("\n\n"), JSON.stringify(binding)).toBe(false);
      expect(line.endsWith("\n"), JSON.stringify(binding)).toBe(false);
      expect(line.slice(1), JSON.stringify(binding)).not.toContain("\n");
    }
  });
});

describe("withTaskBinding", () => {
  it("appends the binding to the render and nothing else", () => {
    expect(withTaskBinding("RENDER", { kind: "task", taskId: "T2" })).toBe("RENDER\nReview Task T2.");
    expect(withTaskBinding("RENDER", { kind: "none" })).toBe("RENDER");
  });

  it("is idempotent in the sense the renderer needs: binding a render cannot change the render", () => {
    const render = "line one\nline two";
    expect(withTaskBinding(render, { kind: "spec-check", wave: 1 }).startsWith(render)).toBe(true);
  });
});

describe("the appendix of a restarted reviewer slot's first request (ADR-0204)", () => {
  const fresh = authority({ program: "standalone-review", slotId: "slot:a:restart-1", requestId: "request:a:restart-1" });
  const appendix = { kind: "standalone-restart", diagnostic: "both refused", protocolVersion: 2 } as const;

  it("is required there and licensed nowhere else", () => {
    expect(licensedAppendixKind(fresh)).toBe("standalone-restart");
    expect(() => refuseInconsistentAppendix(fresh, appendix)).not.toThrow();
    expect(() => refuseInconsistentAppendix(fresh, { kind: "none" }))
      .toThrow("request request:a:restart-1 (attempt 1, standalone-review) cannot carry the none appendix: its program licenses only the standalone-restart appendix");
    const others = [
      authority({ program: "standalone-review", slotId: "slot:a" }),
      authority({ program: "refutation-panel", role: "review-verifier-agent", slotId: "slot:a:restart-1" }),
    ];
    for (const other of others) {
      expect(licensedAppendixKind(other)).toBeNull();
      expect(() => refuseInconsistentAppendix(other, appendix)).toThrow("is attempt 1");
    }
    expect(licensedAppendixKind(authority({ program: "standalone-review", slotId: "slot:a:restart-1", attempt: 2 }))).toBe("standalone-retry");
  });

  it("says why the attempts before the restart were refused", () => {
    expect(appendixText(emissionRouteFor(REVIEWER_V2), appendix)).toContain('"both refused"');
  });
});

describe("appendixText", () => {
  const route = emissionRouteFor(REVIEWER_V2);

  it("refuses to render an empty diagnostic: the generic-notice shape is unrenderable, not merely unobserved", () => {
    // The observers refuse an empty record already; this pins the composition
    // itself, so no caller can hand a blank fact through the one writer.
    for (const appendix of [
      { kind: "refutation-retry", diagnostic: "" },
      { kind: "security-verifier-retry", diagnostic: "   " },
      { kind: "wave-reviewer-retry", reason: "", protocolVersion: 2 },
    ] as const) {
      expect(() => appendixText(route, appendix)).toThrow(/may not render an empty diagnostic/);
    }
  });

  it("adds no bytes for none, and the retry arms compose through their frames", () => {
    expect(appendixText(route, { kind: "none" })).toBe("");
    expect(appendixText(route, { kind: "refutation-retry", diagnostic: "no verdict object" }))
      .toContain("no verdict object");
  });
});
