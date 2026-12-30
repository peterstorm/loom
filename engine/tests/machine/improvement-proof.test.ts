/**
 * Improvement proof — before/after demonstrations that Phase A (as remediated
 * post-review) changed real outcomes. Each test states the OLD behavior
 * (transcript-regex only, substring command matching, no gating) and asserts
 * the NEW behavior, including the honest limits.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveTestEvidence } from "../../src/core/implementation-evidence";
import { extractTestEvidence } from "../../src/core/test-evidence";
import { parseBashTestOutput } from "../../src/parsers/parse-bash-test-output";
import { readPersistedOutput } from "../../src/utils/persisted-output";
import { claudeBashOutcome } from "../../src/core/harness-tool-call";
import { classifyTestCommand, extractEvidence } from "../../src/machine/extract-evidence";
import { foldEvidence, isToolAllowed, isTerminal, blockExplanation } from "../../src/machine/advance";
import { parseMachineJson } from "../../src/machine/parse-machine";
import { machineToMermaid } from "../../src/machine/mermaid";
import type { Evidence } from "../../src/machine/types";
import { reportSummary } from "./report-summary";
import { claudeCall } from "../fixtures/claude-tool-call";
import { AGENT_COMMAND_EVIDENCE } from "../../src/core/test-evidence-policy";
import { AGENT_COMMAND_ORIGIN } from "../../src/machine/types";

const machinePath = join(__dirname, "../../../machines/code-implementer-agent.machine.json");
const parsed = parseMachineJson(readFileSync(machinePath, "utf-8"));
if (!parsed.ok) throw new Error(parsed.error);
const machine = parsed.value;

const mintedEvents = (...call: Parameters<typeof extractEvidence>) => extractEvidence(...call).events;

// Transcript JSONL for a Bash call whose output the agent controls
function bashTranscript(command: string, output: string): string {
  return [
    JSON.stringify({
      message: { content: [{ type: "tool_use", name: "Bash", id: "t1", input: { command } }] },
    }),
    JSON.stringify({
      message: { content: [{ type: "tool_result", tool_use_id: "t1", content: output }] },
    }),
  ].join("\n");
}

describe("R2 — real exit status beats happy output text", () => {
  const lyingOutput = "Tests run: 12, Failures: 0, Errors: 0\nBUILD SUCCESS";
  const transcript = bashTranscript("mvn test", lyingOutput);
  const bashOutput = parseBashTestOutput(transcript, readPersistedOutput);

  it("OLD: transcript regex is fooled by the output text", () => {
    expect(extractTestEvidence(bashOutput).passed).toBe(true); // the documented weakness
  });

  it("NEW: a ledger failure fact (exit 1) overrides the text — trusted failure", () => {
    const ledger = mintedEvents(claudeCall("Bash", { command: "mvn test" }, { exit_code: 1, stdout: lyingOutput }), () => null);
    const resolved = resolveTestEvidence(ledger, AGENT_COMMAND_EVIDENCE, bashOutput, true);
    expect(resolved.result).toEqual({ verdict: "trusted-fail" }); // a real nonzero exit is trustworthy failure
    expect(resolved.evidence).toContain("ledger: exit 1");
  });
});

describe("R2 — reporter-confirmed pass carries explicit provenance in the verdict", () => {
  it("NEW: exit 0 + parsed report → trusted-pass verdict on the task", () => {
    const ledger = mintedEvents(
      claudeCall("Bash", { command: "npx vitest run --reporter=json --outputFile=out.json" }, { exit_code: 0, stdout: "" }),
      () => reportSummary(9, 0),
    );
    const resolved = resolveTestEvidence(ledger, AGENT_COMMAND_EVIDENCE, "", true);
    expect(resolved.result).toEqual({ verdict: "trusted-pass" });
    expect(resolved.evidence).toContain("9 tests / 0 failed");
  });

  it("NEW: report cross-check — failures or zero-tests never pass", () => {
    const failing = mintedEvents(claudeCall("Bash", { command: "npm test" }, { exit_code: 0, stdout: "" }), () => reportSummary(9, 2));
    expect(resolveTestEvidence(failing, AGENT_COMMAND_EVIDENCE, "irrelevant", true).result).toEqual({ verdict: "trusted-fail" });

    const empty = mintedEvents(claudeCall("Bash", { command: "npm test" }, { exit_code: 0, stdout: "" }), () => reportSummary(0, 0));
    expect(resolveTestEvidence(empty, AGENT_COMMAND_EVIDENCE, "", true).result).toEqual({ verdict: "trusted-fail" });
  });

  it("NEW: last trusted run wins — pass-then-fail fails, fail-then-pass passes", () => {
    const pass: Evidence = { kind: "TestRun", origin: AGENT_COMMAND_ORIGIN, command: "npm test", exit: 0, report: reportSummary(5, 0) };
    const fail: Evidence = { kind: "TestRun", origin: AGENT_COMMAND_ORIGIN, command: "npm test", exit: 1, report: null };
    expect(resolveTestEvidence([pass, fail], AGENT_COMMAND_EVIDENCE, "", true).result).toEqual({ verdict: "trusted-fail" });
    expect(resolveTestEvidence([fail, pass], AGENT_COMMAND_EVIDENCE, "", true).result).toEqual({ verdict: "trusted-pass" });
  });

  it("NEW: an untrusted exit-0 run never displaces a trusted verdict", () => {
    const pass: Evidence = { kind: "TestRun", origin: AGENT_COMMAND_ORIGIN, command: "npm test", exit: 0, report: reportSummary(5, 0) };
    const noise: Evidence = { kind: "TestRun", origin: AGENT_COMMAND_ORIGIN, command: "npm test", exit: 0, report: null };
    const resolved = resolveTestEvidence([pass, noise], AGENT_COMMAND_EVIDENCE, "", true);
    expect(resolved.result).toEqual({ verdict: "trusted-pass" });
  });
});

describe("R2 — the spoofs the review found are dead", () => {
  it("comment spoof mints no TestRun at all", () => {
    // The review's end-to-end trusted-pass forgery:
    const cmd = `echo '{"numTotalTests":5,"numFailedTests":0}' # npm test --json`;
    expect(classifyTestCommand(cmd)).toBeNull();
    expect(mintedEvents(claudeCall("Bash", { command: cmd }, { exit_code: 0, stdout: '{"numTotalTests":5,"numFailedTests":0}' }), () => {
      throw new Error("report discovery must not even run for unclassified commands");
    })).toEqual([]);
  });

  it("prose false-failures are dead: grep exiting 1 is not a trusted failure", () => {
    const cmd = 'git grep "cargo test" src/';
    expect(mintedEvents(claudeCall("Bash", { command: cmd }, { exit_code: 1, stdout: "" }), () => null)).toEqual([]);
  });

  it("plain echo spoof: unanchored Node/Mocha prose mints no pass", () => {
    const spoofCmd = 'echo "npm test: 5 passing"';
    const transcript = bashTranscript(spoofCmd, "npm test: 5 passing");
    const bashOutput = parseBashTestOutput(transcript, readPersistedOutput);

    expect(extractTestEvidence(bashOutput)).toEqual({ passed: false, evidence: "" });
    const ledger = mintedEvents(claudeCall("Bash", { command: spoofCmd }, { exit_code: 0, stdout: "npm test: 5 passing" }), () => null);
    expect(ledger).toEqual([]);
    expect(resolveTestEvidence(ledger, AGENT_COMMAND_EVIDENCE, bashOutput, true).result).toEqual({
      verdict: "untrusted",
      passed: false,
      label: "degraded (machine bound, no ledger evidence; transcript-regex)",
      provenance: "unverified",
    });
  });

  it("recorder failure is visible: machine bound + empty ledger → degraded label", () => {
    const resolved = resolveTestEvidence([], AGENT_COMMAND_EVIDENCE, "12 passing", true);
    expect(resolved.result.verdict).toBe("untrusted");
    expect(resolved.result.verdict === "untrusted" && resolved.result.label).toContain("degraded");
  });

  it("unbound runs keep the plain fallback label", () => {
    const resolved = resolveTestEvidence([], AGENT_COMMAND_EVIDENCE, "12 passing", false);
    expect(resolved.result).toEqual({
      verdict: "untrusted",
      passed: true,
      label: "transcript-regex (fallback)",
      provenance: "unverified",
    });
    expect(resolved.evidence).toContain("transcript-regex (fallback)");
  });
});

describe("R1 — write-before-read is structurally impossible for the bound agent", () => {
  it("NEW: Write/Edit/MultiEdit denied in read-context, with a precise message", () => {
    const state = foldEvidence(machine, []);
    for (const tool of ["Write", "Edit", "MultiEdit"]) {
      expect(isToolAllowed(machine, state, tool)).toBe(false);
    }
    const msg = blockExplanation(machine, state, "Write");
    expect(msg).toContain("read-context");
    expect(msg).toContain("FileRead");
  });

  it("NEW: one real FileRead unlocks writes — no friction beyond the rule", () => {
    const state = foldEvidence(machine, [{ kind: "FileRead", path: "/plan.md" }]);
    expect(isToolAllowed(machine, state, "Write")).toBe(true);
  });

  it("NEW: read-only and unenforced tools are never blocked (no false positives)", () => {
    const state = foldEvidence(machine, []);
    for (const tool of ["Read", "Grep", "Glob", "Bash", "Task", "WebFetch"]) {
      expect(isToolAllowed(machine, state, tool)).toBe(true);
    }
  });

  it("machine terminal stays unreachable without a fact-confirmed pass", () => {
    const events: Evidence[] = [
      { kind: "FileRead", path: "/a.ts" },
      { kind: "FileWrite", path: "/a.ts", via: "tool" },
      { kind: "TestRun", origin: AGENT_COMMAND_ORIGIN, command: "npm test", exit: 0, report: null }, // no artifact
    ];
    expect(isTerminal(machine, foldEvidence(machine, events))).toBe(false);
  });
});

describe("transcript text is never evidence (standing invariant)", () => {
  it("narrative text claiming success produces zero evidence events", () => {
    expect(
      mintedEvents(claudeCall("Bash", { command: "ls -la" }, { exit_code: 0, stdout: "BUILD SUCCESS 99 passing" }), () => null),
    ).toEqual([]);
  });

  it("unknown tool_response shapes yield exit: null → judged untrusted, never success", () => {
    expect(claudeBashOutcome({ kind: "succeeded", toolResponse: { weird: true }, input: {} })).toEqual({ kind: "exit-unknown", stdout: "" });
    const ledger = mintedEvents(claudeCall("Bash", { command: "npm test" }, { weird: true, stdout: "5 passing" }), () => null);
    const resolved = resolveTestEvidence(ledger, AGENT_COMMAND_EVIDENCE, "", true);
    expect(resolved.result.verdict).toBe("untrusted");
  });
});

describe("docs stay true — README diagram is generated, not hand-drawn", () => {
  it("machines/README.md contains the exact machineToMermaid output", () => {
    const readme = readFileSync(join(__dirname, "../../../machines/README.md"), "utf-8");
    expect(readme).toContain(machineToMermaid(machine));
  });
});
