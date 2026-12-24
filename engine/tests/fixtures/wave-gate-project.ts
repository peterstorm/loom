/**
 * A disposable project with one implemented Wave, and the Wave Gate over it
 * driven through the real CLI: start it, capture its reviewers' answers,
 * resume it. A suite that needs one completed or half-finished gate builds it
 * here, so it can live in a file of its own and run alone in seconds.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import type { Finding } from "../../src/core/findings";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import { evaluateTaskProof } from "../../src/core/proof-obligations";
import type { ReviewerDraftV2 } from "../../src/core/reviewer-contract";
import { freezeVerificationManifest } from "../../src/core/verification-manifest";
import { readWaveReviewContext } from "../../src/core/wave-review-authority";
import { openRunDirectory, type RunDirHandle } from "../../src/orchestration/run-directory-handle";
import { parseTaskGraph, StateManager } from "../../src/state-manager";
import { parseNewTestEvidence, type Task, type TaskGraph } from "../../src/types";
import { canonicalTempDir } from "./canonical-temp-dir";
import { collectedChild } from "./collected-child";
import { contract } from "./contract-status-fixtures";
import { facadeParentEnvironment, type FacadeParent } from "./facade-parent";
import { git as gitWithEnvironment, PINNED_COMMIT_DATES } from "./git-repository";
import { value } from "./parse-result";
import { freshPiSession, parsePrintedAction, piDispatchedCliOutput } from "./pi-dispatched-request";
import { disposeFixturePiSessions } from "./pi-session";
import { graphFixture, i6SatisfiedTaskFixture, taskFixture, trustedPassEvidence } from "./task-lifecycle";
import { issuedWaveReviewerPayload } from "./wave-reviewer-payload";

const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const roots: string[] = [];

/** Remove every project `project` made and the Pi sessions that drove them. */
export function disposeWaveProjects(): void {
  disposeFixturePiSessions();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

// Deterministic commit SHAs: frozen-source sections embed workspaceHead, and
// sections minted by separate fixture projects are compared byte-for-byte.
export const git = (root: string, args: readonly string[]) => gitWithEnvironment(root, args, PINNED_COMMIT_DATES);
/** The spec the fixture Tasks trace to: one Requirement and one acceptance scenario. */
export const specText = `# Feature: Wave fixture

## User Scenarios

### US1: [P1] Review a Wave

**Acceptance Scenarios:**
- AS-001: Given evidence, When accepted, Then the Wave progresses

## Functional Requirements

- FR-001: System MUST review the exact Wave

## Out of Scope

- OOS-001: Unrelated work

## Appendix: Glossary

| Term | Definition |
|------|------------|
| Wave evidence | Exact issued evidence |
`;

export const X_SURFACE = { types: "src/x.ts", acceptance: "tests/x.acceptance.test.ts" };
/** One Acceptance Contract whose Contract Task is the fixture Task and whose types file is the file that Task modified. */
export const X_CONTRACT = contract({
  id: "CT-1", title: "x", contractTask: "T1", surface: X_SURFACE, anchors: ["AS-001"], freeze: { state: "awaiting-red" },
});
/** `X_CONTRACT`'s frozen paths: the file list its Contract Task declares. */
export const X_CONTRACT_FILES = [X_SURFACE.types, X_SURFACE.acceptance];
/** A graph whose Task declares `X_CONTRACT_FILES`, stamped with `X_CONTRACT`: that Task is then a Contract Task writing a types file. */
export const asContractTask = (state: TaskGraph): TaskGraph => ({ ...state, acceptance_contracts: [X_CONTRACT] });
/** The report `RED_ACCEPTANCE_CHECK` writes, beneath the protected completion report root. */
const RED_ACCEPTANCE_REPORT = ".loom/completion-reports/acceptance.xml";
/** A project check standing in for the acceptance runner: it reports `X_CONTRACT`'s one AS-001 testcase failing, as its RED Wave requires. */
const RED_ACCEPTANCE_SCRIPT = [
  'import { mkdirSync, writeFileSync } from "node:fs";',
  'mkdirSync(".loom/completion-reports", { recursive: true });',
  `writeFileSync(${JSON.stringify(RED_ACCEPTANCE_REPORT)}, ${JSON.stringify([
    '<?xml version="1.0" encoding="UTF-8" ?>',
    '<testsuites name="vitest tests" tests="1" failures="1" errors="0">',
    `<testsuite name="${X_SURFACE.acceptance}" tests="1" failures="1" errors="0" skipped="0">`,
    `<testcase classname="${X_SURFACE.acceptance}" name="AS-001: the Wave progresses">`,
    '<failure message="expected 1 to be 2" type="AssertionError">expected 1 to be 2</failure>',
    "</testcase>",
    "</testsuite>",
    "</testsuites>",
  ].join("\n"))});`,
  "process.exit(1);",
  "",
].join("\n");
/** The manifest whose one Wave check is `RED_ACCEPTANCE_SCRIPT`. */
const RED_ACCEPTANCE_MANIFEST = value(freezeVerificationManifest(new TextEncoder().encode(JSON.stringify({
  schemaVersion: 1,
  kind: "loom-verification-manifest",
  checks: [{
    id: "project:acceptance",
    scope: "wave",
    executable: "node",
    args: ["acceptance.mjs"],
    cwd: ".",
    timeoutMs: 10_000,
    report: { kind: "required-file", path: RED_ACCEPTANCE_REPORT },
  }],
}))));
/**
 * Make `p`'s Task the Contract Task of `X_CONTRACT` before its Wave Gate
 * starts, as population would: the contract stamped, its acceptance file
 * written, and a frozen check that observes that file RED.
 */
export async function contractWave(p: ReturnType<typeof project>): Promise<void> {
  writeFileSync(join(p.root, ".gitignore"), "runs/\n.loom/completion-reports/\n");
  writeFileSync(join(p.root, "acceptance.mjs"), RED_ACCEPTANCE_SCRIPT);
  mkdirSync(join(p.root, "tests"), { recursive: true });
  writeFileSync(join(p.root, X_SURFACE.acceptance),
    'import { expect, it } from "vitest";\nimport { x } from "../src/x";\n\nit("AS-001: the Wave progresses", () => expect(x).toBe(2));\n');
  await new StateManager(p.statePath).update((state) => ({ ...asContractTask(state), verification_manifest: RED_ACCEPTANCE_MANIFEST }));
}

/** One implemented Wave 1 Task with satisfied proof over `declaredFiles`. */
/** `era` "i6" builds the Task as a graph frozen with a Test-File Classification holds it (red-then-green shown). */
export function implementedTask(id: string, declaredFiles: readonly string[], modified: string,
  trace: Pick<Task, "spec_anchors" | "spec_contributions">, priors: readonly Finding[] = [], era: "pre-i6" | "i6" = "pre-i6"): Task {
  const input = { id, description: `review fixture ${id}`, agent: "code-implementer-agent", wave: 1,
    depends_on: [], status: "implemented" as const, file_list: [...declaredFiles], files_modified: [modified],
    ...trace, test_result: { verdict: "trusted-pass" as const },
    test_evidence: "fixture checks passed", new_test_observation: parseNewTestEvidence(true, "fixture tests present"),
    review_generation: 0, review_status: "pending" as const, findings: [...priors],
    critical_findings: priors.filter(({ severity }) => severity === "critical").map(({ claim }) => claim), advisory_findings: [],
  };
  if (era === "i6") return i6SatisfiedTaskFixture(input);
  const proof = evaluateTaskProof({ declaredArtifactExpectation: "changed", newTestsRequired: true, declaredArtifacts: declaredFiles },
    trustedPassEvidence(declaredFiles));
  if (proof.state !== "satisfied") throw new Error("fixture requires actual satisfied proof construction");
  return taskFixture({ ...input, proof });
}

/** `secondTask` adds T2 over `src/y.ts`, contributing to the Requirement T1 completes. */
export function project(priors: readonly Finding[] = [], declaredFiles: readonly string[] = ["src/x.ts"], secondTask = false) {
  const root = canonicalTempDir("loom-p4-wave-");
  roots.push(root);
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "runs"));
  mkdirSync(join(root, ".claude", "state"), { recursive: true });
  writeFileSync(join(root, "src", "x.ts"), "export const x = 1;\n");
  writeFileSync(join(root, "src", "y.ts"), "export const y = 2;\n");
  writeFileSync(join(root, "spec.md"), specText);
  writeFileSync(join(root, "plan.md"), "# Model-free plan\n");
  writeFileSync(join(root, ".gitignore"), "runs/\n");
  git(root, ["init", "-q"]);
  git(root, ["add", ".gitignore", "src/x.ts", "src/y.ts", "spec.md", "plan.md"]);
  git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture"]);
  const tasks = [
    implementedTask("T1", declaredFiles, "src/x.ts", { spec_anchors: ["FR-001", "AS-001"], spec_contributions: [] }, priors),
    ...(secondTask ? [implementedTask("T2", ["src/y.ts"], "src/y.ts", { spec_anchors: [], spec_contributions: ["FR-001"] })] : []),
  ];
  const graph: TaskGraph = { ...graphFixture(tasks), spec_file: join(root, "spec.md"), plan_file: join(root, "plan.md"), spec_trace_version: 2 };
  const statePath = join(root, ".claude", "state", "active_task_graph.json");
  writeFileSync(statePath, JSON.stringify(value(parseTaskGraph(graph))));
  return { root, statePath, runsRoot: join(root, "runs") };
}

export type Action = Readonly<{ kind: string; requests?: readonly Readonly<{ authority: AgentRequestAuthority; task: string }>[];
  diagnostic?: { message: string }; request?: { requestId: string }; outcome?: unknown }>;
export async function cliResult(p: ReturnType<typeof project>, args: readonly string[], stdin = "", parent: FacadeParent = "pi") {
  return collectedChild("bun", [cli, "helper", "orchestration", ...args], { cwd: p.root, env: facadeParentEnvironment(parent, p.root) }, stdin);
}
/** A Pi parent's requests are returned as its children receive them: the
 *  printed review request markers expanded from the run (loom#258). */
export async function runCli(p: ReturnType<typeof project>, args: readonly string[], stdin = "", parent: FacadeParent = "pi"): Promise<Action> {
  const result = await cliResult(p, args, stdin, parent);
  expect(result.status, result.stderr).toBe(0);
  if (result.status !== 0) throw new Error(result.stderr);
  return parent === "pi" ? piDispatchedCliOutput(freshPiSession(p.root), args, result.stdout) as Promise<Action> : parsePrintedAction(JSON.parse(result.stdout));
}
export async function start(p: ReturnType<typeof project>, runId = "run.current", parent: FacadeParent = "pi") {
  const action = await runCli(p, ["start", "wave-gate", "--runs-root", p.runsRoot, "--run", runId], JSON.stringify({ wave: 1 }), parent);
  expect(action.kind, JSON.stringify(action)).toBe("spawn-batch");
  return { action, handle: value(openRunDirectory(p.runsRoot, runId)) };
}
export const resume = (p: ReturnType<typeof project>, handle: RunDirHandle, parent: FacadeParent = "pi") =>
  runCli(p, ["resume", "--runs-root", p.runsRoot, "--run", handle.runId], "", parent);

export function payload(handle: RunDirHandle, request: AgentRequestAuthority, findings: readonly ReviewerDraftV2[] = [], verdict = "resolved_by_remediation") {
  const packet = value(handle.readContext(request.contextDigest));
  const context = readWaveReviewContext([packet], packet.digest);
  if (context.kind !== "loaded" || context.value.task === null || context.value.taskRun === null) throw new Error("expected issued Task context");
  const priors = context.value.task.priorFindings.map(({ id }) => ({ finding_id: id, verdict, reason: "  verified against issued bytes\nexact reason  " }));
  // The issued descriptor selects the envelope (ADR-0084): v4 for a Wave Gate
  // registered now, v2 for one registered before it.
  if (packet.schemaVersion === 2) return issuedWaveReviewerPayload(packet, { prior_findings: priors, findings });
  return ["### Machine Summary", `REVIEW_GENERATION: ${context.value.taskRun.generation}`, `REVIEW_PACKET_ID: ${context.value.packetId}`,
    "CRITICAL_COUNT: 0", "ADVISORY_COUNT: 0", "```findings", "[]", "```", "```review_lifecycle", JSON.stringify({ prior_findings: priors }), "```"].join("\n");
}

export async function capture(handle: RunDirHandle, request: AgentRequestAuthority, raw: string | Uint8Array) {
  value(await handle.captureTranscript(request, [...(typeof raw === "string" ? Buffer.from(raw) : raw)]));
}
