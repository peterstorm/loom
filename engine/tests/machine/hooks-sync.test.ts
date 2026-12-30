/**
 * GATE_WIRED_TOOLS ↔ hooks/hooks.json sync — enforced by test, not by a
 * comment. The machine parser rejects machines enforcing tools outside
 * GATE_WIRED_TOOLS on the promise that hooks.json wires the PreToolUse gate
 * for exactly those tools; this test makes that promise checkable, and pins
 * the evidence recorder's PostToolUse coverage the same way.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { GATE_WIRED_TOOLS } from "../../src/machine/types";
import { FILE_MODIFYING_TOOLS, SUBAGENT_SPAWN_TOOLS } from "../../src/core/tool-vocabulary";
import { KNOWN_HANDLERS } from "../../src/handler-routes";
import { TYPE_DIAGNOSTICS_DEADLINE_MS } from "../../src/config";
import { MAX_ACCEPTANCE_RUNNER_TIMEOUT_MS } from "../../src/core/verification-manifest";

interface HookEntry {
  readonly matcher?: string;
  readonly hooks: readonly { readonly type: string; readonly command: string }[];
}

const hooksJson = JSON.parse(
  readFileSync(join(__dirname, "../../../hooks/hooks.json"), "utf-8"),
) as { hooks: Record<string, HookEntry[]> };

/**
 * Tools a matcher string covers. Matchers are regex-ish alternations
 * ("Edit", "Read|Edit|Write|MultiEdit|Bash") — assert that shape before
 * splitting so a future regex-y matcher can't silently defeat this parser.
 */
function matcherTools(matcher: string): string[] {
  const tools = matcher.split("|").map((t) => t.trim());
  for (const tool of tools) {
    expect(tool, `matcher segment ${JSON.stringify(tool)} in ${JSON.stringify(matcher)} is not a plain tool name — update matcherTools if hooks.json grows real regex matchers`).toMatch(/^[A-Za-z*]+$/);
  }
  return tools;
}

function entriesWiring(event: string, script: string): HookEntry[] {
  return (hooksJson.hooks[event] ?? []).filter((e) =>
    e.hooks.some((h) => h.command.includes(script)),
  );
}

describe("GATE_WIRED_TOOLS ↔ hooks.json (PreToolUse gate wiring)", () => {
  it("every GATE_WIRED_TOOLS entry has a PreToolUse matcher wiring enforce-phase-tools.sh", () => {
    const gateEntries = entriesWiring("PreToolUse", "enforce-phase-tools.sh");
    expect(gateEntries.length).toBeGreaterThan(0);
    const covered = new Set(gateEntries.flatMap((e) => matcherTools(e.matcher ?? "*")));

    for (const tool of GATE_WIRED_TOOLS) {
      expect(
        covered.has(tool) || covered.has("*"),
        `GATE_WIRED_TOOLS contains "${tool}" but no PreToolUse matcher wires enforce-phase-tools.sh for it — the machine would declare a guarantee the hook never delivers`,
      ).toBe(true);
    }
  });

  it("no PreToolUse matcher wires the gate for a tool OUTSIDE GATE_WIRED_TOOLS (the constant must not understate the wiring)", () => {
    const gateEntries = entriesWiring("PreToolUse", "enforce-phase-tools.sh");
    const wired = (GATE_WIRED_TOOLS as readonly string[]);
    for (const entry of gateEntries) {
      for (const tool of matcherTools(entry.matcher ?? "*")) {
        expect(
          wired.includes(tool),
          `hooks.json wires enforce-phase-tools.sh for "${tool}" but GATE_WIRED_TOOLS omits it — parseMachine would reject machines enforcing a tool the gate actually sees`,
        ).toBe(true);
      }
    }
  });
});

/**
 * The drift this pins actually happened: the harness renamed its spawning tool
 * from `Task` to `Agent`, hooks.json kept matching `Task`, and all five spawn
 * gates — including wave-order enforcement — went dead without a single error.
 * Nothing in the system noticed, because a matcher that matches nothing looks
 * exactly like a run with nothing to gate.
 *
 * Equality, not coverage, in both directions: a name in the constant but not
 * the matcher is a gate that never fires, and a name in the matcher but not
 * the constant is a hook that fires and then early-returns `allow`. Both are
 * silent, so neither is allowed.
 */
describe("SUBAGENT_SPAWN_TOOLS ↔ hooks.json (PreToolUse spawn-gate wiring)", () => {
  /** The five handlers that gate a subagent spawn — all wired on one matcher. */
  const SPAWN_GATE_SCRIPTS = [
    "validate-phase-order.sh",
    "validate-task-execution.sh",
    "validate-template-substitution.sh",
    "validate-agent-model.sh",
    "validate-agent-skill.sh",
  ] as const;

  it("the spawn-gate matcher names exactly SUBAGENT_SPAWN_TOOLS", () => {
    for (const script of SPAWN_GATE_SCRIPTS) {
      const entries = entriesWiring("PreToolUse", script);
      expect(entries.length, `${script} is not wired for PreToolUse at all`).toBeGreaterThan(0);
      const covered = entries.flatMap((e) => matcherTools(e.matcher ?? "*"));
      expect(
        [...new Set(covered)].sort(),
        `hooks.json's PreToolUse matcher for ${script} does not name exactly SUBAGENT_SPAWN_TOOLS — ` +
          `a spawn-gate wired for a name the handlers ignore never fires, and a name the handlers ` +
          `accept but the matcher omits never reaches them`,
      ).toEqual([...SUBAGENT_SPAWN_TOOLS].sort());
    }
  });

  it("all five spawn gates ride the SAME matcher entry — one rename, one edit", () => {
    const entries = SPAWN_GATE_SCRIPTS.map((s) => entriesWiring("PreToolUse", s));
    const matchers = new Set(entries.flat().map((e) => e.matcher ?? "*"));
    expect(
      matchers.size,
      `the spawn gates are spread across ${matchers.size} matcher entries (${[...matchers].join(", ")}) — ` +
        "splitting them lets a future rename fix some gates and leave others dead",
    ).toBe(1);
  });
});

describe("guard-state-file ↔ hooks.json (PreToolUse Bash wiring)", () => {
  it("guard-state-file.sh is wired for the PreToolUse Bash matcher — the state-file guard and the call-start stamp both ride on it", () => {
    const guardEntries = entriesWiring("PreToolUse", "guard-state-file.sh");
    expect(guardEntries.length).toBeGreaterThan(0);
    const covered = new Set(guardEntries.flatMap((e) => matcherTools(e.matcher ?? "*")));
    expect(
      covered.has("Bash") || covered.has("*"),
      "guard-state-file.sh is not wired for Bash — state-file writes would go unguarded and call-start stamps would never be written",
    ).toBe(true);
  });
});

describe("implementation binding ↔ hooks.json (PreToolUse wiring)", () => {
  it("block-direct-edits.sh — which binds before deciding — covers every file-modifying tool", () => {
    const covered = new Set(entriesWiring("PreToolUse", "block-direct-edits.sh").flatMap((e) => matcherTools(e.matcher ?? "*")));
    for (const tool of FILE_MODIFYING_TOOLS) {
      expect(covered.has(tool) || covered.has("*"), `block-direct-edits.sh is not wired for ${tool}`).toBe(true);
    }
  });
});

describe("hooks.json shim routes ⊆ cli.ts KNOWN_HANDLERS", () => {
  it("every cli.ts route a wired shim invokes is a known handler route", () => {
    const scriptsDir = join(__dirname, "../../../hooks/scripts");
    const wiredScripts = new Set(
      Object.values(hooksJson.hooks)
        .flat()
        .flatMap((entry) => entry.hooks.map((h) => basename(h.command.trim().split(/\s+/).pop() ?? ""))),
    );
    expect(wiredScripts.size).toBeGreaterThan(0);

    let routesChecked = 0;
    for (const script of wiredScripts) {
      const content = readFileSync(join(scriptsDir, script), "utf-8");
      // A guard names only its route: `guard-verdict.sh` holds the command.
      for (const m of content.matchAll(/(?:engine\/src\/cli\.ts"?|guard_verdict|answer_or_pass)\s+([a-z-]+)\s+([a-z-]+)/g)) {
        routesChecked++;
        const [, hookType, handler] = m;
        const typeSet = KNOWN_HANDLERS[hookType];
        expect(typeSet, `${script} invokes unknown hook type "${hookType}"`).toBeDefined();
        expect(
          typeSet?.has(handler),
          `${script} invokes cli.ts ${hookType} ${handler}, which KNOWN_HANDLERS does not route — the shim would exit "Unknown handler" at runtime`,
        ).toBe(true);
      }
    }
    // Sanity: the regex actually found routes (a format change must fail
    // loudly here, not silently check nothing).
    expect(routesChecked).toBeGreaterThan(5);
  });
});

describe("evidence recorder ↔ hooks.json (PostToolUse coverage)", () => {
  it("record-evidence.sh covers {Read, Bash} ∪ FILE_MODIFYING_TOOLS", () => {
    const recorderEntries = entriesWiring("PostToolUse", "record-evidence.sh");
    expect(recorderEntries.length).toBeGreaterThan(0);
    const covered = new Set(recorderEntries.flatMap((e) => matcherTools(e.matcher ?? "*")));

    const required = new Set(["Read", "Bash", ...FILE_MODIFYING_TOOLS]);
    for (const tool of required) {
      expect(
        covered.has(tool) || covered.has("*"),
        `record-evidence.sh's PostToolUse matcher does not cover "${tool}" — evidence for it would never reach the ledger`,
      ).toBe(true);
    }
  });
});

describe("evidence recorder ↔ hooks.json (PostToolUseFailure coverage)", () => {
  // Claude Code fires PostToolUse only for a call that succeeded. A Bash
  // command that exits non-zero arrives as PostToolUseFailure, so without this
  // wiring a failing test run, the red I6 must see, never reaches the ledger.
  it("record-evidence.sh covers Bash on PostToolUseFailure", () => {
    const recorderEntries = entriesWiring("PostToolUseFailure", "record-evidence.sh");
    const covered = new Set(recorderEntries.flatMap((e) => matcherTools(e.matcher ?? "*")));
    expect(covered.has("Bash") || covered.has("*"), "record-evidence.sh's PostToolUseFailure matcher does not cover Bash").toBe(true);
  });
});

describe("type diagnostics ↔ hooks.json (PostToolUse advisory wiring)", () => {
  const entries = entriesWiring("PostToolUse", "type-diagnostics.sh");

  it("type-diagnostics.sh covers every file-modifying tool", () => {
    expect(entries.length).toBeGreaterThan(0);
    const covered = new Set(entries.flatMap((e) => matcherTools(e.matcher ?? "*")));
    for (const tool of FILE_MODIFYING_TOOLS) {
      expect(covered.has(tool), `type-diagnostics.sh does not cover "${tool}"`).toBe(true);
    }
  });

  it("the hook timeout outlasts the engine's tsc deadline, so the hook reports instead of being killed", () => {
    for (const entry of entries) {
      for (const hook of entry.hooks.filter((h) => h.command.includes("type-diagnostics.sh"))) {
        const timeoutSeconds = (hook as { timeout?: number }).timeout;
        expect(timeoutSeconds, "type-diagnostics.sh needs an explicit timeout").toBeDefined();
        expect(timeoutSeconds! * 1000).toBeGreaterThan(TYPE_DIAGNOSTICS_DEADLINE_MS + 5_000);
      }
    }
  });
});

describe("Acceptance Stop Check ↔ hooks.json (SubagentStop budget)", () => {
  it("the SubagentStop hook timeout outlasts the longest permitted acceptance runner, with room to settle after it", () => {
    const entries = entriesWiring("SubagentStop", "dispatch.sh");
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      for (const hook of entry.hooks.filter((h) => h.command.includes("dispatch.sh"))) {
        const timeoutSeconds = (hook as { timeout?: number }).timeout;
        expect(timeoutSeconds, "the SubagentStop dispatch needs an explicit timeout").toBeDefined();
        // Killed mid-run, the hook would neither fail open nor release its runner lock until it went stale.
        expect(timeoutSeconds! * 1000).toBeGreaterThanOrEqual(MAX_ACCEPTANCE_RUNNER_TIMEOUT_MS + 60_000);
      }
    }
  });
});
