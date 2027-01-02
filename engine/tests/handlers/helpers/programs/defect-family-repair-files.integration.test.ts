/**
 * End-to-end remediation with runner-over-files critical checks (loom#621):
 * repairs a surviving critical using ONLY the manifest's operator-frozen
 * `affectedRunner`/`acceptanceRunner` over explicit test files (with `checks: []`
 * and zero edits to `.loom/verification-manifest.json`).
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REVIEWER_PAYLOAD_EXAMPLE_V2 } from "../../../../src/core/reviewer-contract";
import {
  inspectRemediationFacade,
  prepareRemediationFacadeStart,
  resumeRemediationFacade,
  startRemediationFacade,
} from "../../../../src/handlers/helpers/programs/remediation";
import { parseRegistration } from "../../../../src/handlers/helpers/programs/registration";
import { resumeStandaloneFacade, startStandaloneFacade } from "../../../../src/handlers/helpers/programs/standalone";
import { createRunDirectory, type RunDirHandle } from "../../../../src/orchestration/run-directory-handle";
import { canonicalTempDir } from "../../../fixtures/canonical-temp-dir";
import { standaloneAnswer } from "../../../fixtures/cited-review";
import { git } from "../../../fixtures/git-repository";
import { disposeFixturePiSessions, withFixturePiSession as inDirectory } from "../../../fixtures/pi-session";
import { ALLOWED_GATE } from "../../../fixtures/remediation-gate";
import { captureStandaloneCliEvidence as capture } from "../../../fixtures/standalone-cli-capture";

const cleanup: string[] = [];
const ACCEPTANCE_REPORT = ".loom/completion-reports/acceptance.xml";
const AFFECTED_REPORT = ".loom/completion-reports/affected.xml";

afterEach(() => {
  disposeFixturePiSessions();
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function repoWithRunnersOnly(): Readonly<{ repository: string; runsRoot: string }> {
  const repository = canonicalTempDir("loom-621-repo-");
  const runsRoot = canonicalTempDir("loom-621-runs-");
  cleanup.push(repository, runsRoot);
  git(repository, ["init", "--quiet", "--initial-branch=main"]);
  git(repository, ["config", "user.email", "fixture@example.invalid"]);
  git(repository, ["config", "user.name", "Fixture"]);
  mkdirSync(join(repository, "src"), { recursive: true });
  mkdirSync(join(repository, ".loom", "completion-reports"), { recursive: true });
  writeFileSync(join(repository, "src", "repair.mjs"), "export const repaired = () => false;\n");
  writeFileSync(join(repository, ".gitignore"), ".loom/completion-reports/\n");
  writeFileSync(join(repository, ".loom", "verification-manifest.json"), JSON.stringify({
    schemaVersion: 2,
    kind: "loom-verification-manifest",
    checks: [],
    testFileSuffixes: [".test.mjs"],
    acceptanceRunner: {
      executable: "node",
      args: ["--test", "--test-reporter=junit", `--test-reporter-destination=${ACCEPTANCE_REPORT}`, "{files}"],
      cwd: ".",
      timeoutMs: 15_000,
      report: { kind: "required-file", path: ACCEPTANCE_REPORT },
    },
    affectedRunner: {
      executable: "node",
      args: ["--test", "--test-reporter=junit", `--test-reporter-destination=${AFFECTED_REPORT}`, "{files}"],
      cwd: ".",
      timeoutMs: 15_000,
      report: { kind: "required-file", path: AFFECTED_REPORT },
    },
  }, null, 2));
  git(repository, ["add", ".gitignore", ".loom/verification-manifest.json", "src/repair.mjs"]);
  git(repository, ["commit", "--quiet", "-m", "baseline with runners only"]);
  writeFileSync(join(repository, "src", "repair.mjs"), "export const repaired = () => false; // vulnerable\n");
  return Object.freeze({ repository, runsRoot });
}

function registered(handle: RunDirHandle) {
  const stored = handle.readProgramRegistration();
  if (!stored.ok) throw new Error(stored.error.message);
  const parsed = parseRegistration(stored.value);
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.value;
}

async function completeCriticalReview(repository: string, runsRoot: string): Promise<Readonly<{ sourceRun: string; findingId: string }>> {
  const sourceRun = "run.source-621";
  const created = createRunDirectory(runsRoot, sourceRun);
  if (!created.ok) throw new Error(created.error.message);
  const started = await inDirectory(repository, () => startStandaloneFacade(created.value, {
    kind: "types",
    files: ["src/repair.mjs"],
    dryRun: false,
  }));
  if (!started.ok || started.action.kind !== "spawn-batch") throw new Error("expected spawn-batch");
  const criticalFinding = { ...REVIEWER_PAYLOAD_EXAMPLE_V2.findings[0], severity: "critical" as const, file: "src/repair.mjs", line: 1, claim: "repair predicate returns false" };
  for (const [idx, request] of started.action.requests.entries()) {
    await capture(created.value, request.authority, standaloneAnswer(idx === 0 ? [criticalFinding] : []));
  }
  const panel = await inDirectory(repository, () => resumeStandaloneFacade(created.value, registered(created.value)));
  if (!panel.ok || panel.action.kind !== "spawn-batch") throw new Error("expected refutation panel");
  for (const request of panel.action.requests) {
    const context = created.value.readContext(request.authority.contextDigest);
    if (!context.ok) throw new Error(context.error.message);
    const section = context.value.fixedContext.find(({ label }) => label === "refutation-authority");
    if (section === undefined) throw new Error("missing refutation-authority");
    const auth = JSON.parse(Buffer.from(section.bytes).toString("utf8")) as {
      lens: string;
      findings: readonly { id: string }[];
    };
    await capture(created.value, request.authority, {
      criterion: auth.lens,
      verdicts: auth.findings.map(({ id }) => ({ finding_id: id, verdict: "upheld", reasoning: "Still returns false." })),
    });
  }
  const done = await inDirectory(repository, () => resumeStandaloneFacade(created.value, registered(created.value)));
  if (!done.ok || done.action.kind !== "done") throw new Error("expected done");
  const parsed = JSON.parse(readFileSync(join(created.value.runDirectory, "result.json"), "utf8")) as {
    surviving_critical_findings: readonly { id: string }[];
  };
  const findingId = parsed.surviving_critical_findings[0]?.id;
  if (findingId === undefined) throw new Error("expected surviving critical");
  return { sourceRun, findingId };
}

function writeTest(repository: string, body: string): void {
  mkdirSync(join(repository, "tests"), { recursive: true });
  writeFileSync(join(repository, "tests", "repair.test.mjs"), [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { repaired } from "../src/repair.mjs";',
    body,
    "",
  ].join("\n"));
}

function declaration(findingId: string, files: readonly string[]) {
  return {
    kind: "declared-defect-family-accounting",
    provenance: "DECLARED",
    dispositions: [{ findingId, status: "repaired", repairGroupId: "group.repair-621" }],
    groups: [{
      kind: "declared-repair-group",
      provenance: "DECLARED",
      repairGroupId: "group.repair-621",
      findingIds: [findingId],
      rootCause: { provenance: "DECLARED", statement: "Predicate returned false." },
      invariant: { provenance: "DECLARED", statement: "Predicate returns true." },
      siblings: { kind: "none-declared", provenance: "DECLARED", reason: "No sibling paths." },
      checks: [{
        files,
        historicalRed: {
          kind: "historical-red",
          provenance: "DECLARED",
          statement: "Fails against vulnerable false return.",
          reference: null,
        },
      }],
    }],
  };
}

describe.sequential("remediation with runner-over-files checks (loom#621)", () => {
  it("runs acceptanceRunner over explicit test files without editing verification-manifest.json, installs verified index, and replays cleanly on resume/inspect", async () => {
    const fixture = repoWithRunnersOnly();
    const { sourceRun, findingId } = await completeCriticalReview(fixture.repository, fixture.runsRoot);
    writeFileSync(join(fixture.repository, "src", "repair.mjs"), "export const repaired = () => true;\n");
    writeTest(fixture.repository, 'test("returns true", () => assert.equal(repaired(), true));');

    const prepared = await prepareRemediationFacadeStart({
      ...ALLOWED_GATE,
      input: {
        sourceRunsRoot: fixture.runsRoot,
        sourceRun,
        supportPaths: ["tests/repair.test.mjs"],
        defectFamily: declaration(findingId, ["tests/repair.test.mjs"]),
      },
      repositoryStartPath: fixture.repository,
      remediationRunsRoot: fixture.runsRoot,
      remediationRun: "run.rem-621",
    });
    expect(prepared.ok, prepared.ok ? "" : prepared.message).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.value.registration.verification.kind).toBe("selected-operator-checks");
    if (prepared.value.registration.verification.kind === "selected-operator-checks") {
      expect(prepared.value.registration.verification.checks[0]?.command.checkId).toBe("project:repair-runner");
      expect(prepared.value.registration.verification.checks[0]?.command.reportPolicy.path).toBe(ACCEPTANCE_REPORT);
    }

    const handle = createRunDirectory(fixture.runsRoot, "run.rem-621");
    if (!handle.ok) throw new Error(handle.error.message);
    const installed = await startRemediationFacade(handle.value, prepared.value.registration);
    expect(installed.ok, installed.ok ? "" : installed.message).toBe(true);
    if (!installed.ok || installed.action.kind !== "done") throw new Error("expected done");
    expect(installed.action.outcome.defectFamilyAssessment?.status).toBe("repair-checked");

    const inspected = await inspectRemediationFacade(handle.value, prepared.value.registration);
    expect(inspected).toEqual({ ok: true, label: "repair-checked" });

    const resumed = await resumeRemediationFacade(handle.value, prepared.value.registration);
    expect(resumed.ok).toBe(true);
    if (!resumed.ok || resumed.action.kind !== "done") throw new Error("expected resumed done");
    expect(resumed.action.outcome.defectFamilyAssessment?.status).toBe("repair-checked");
  });

  it("refuses a nonexistent repair test file at preflight via inputSourcePaths and blocks when the repair test fails", async () => {
    const fixture = repoWithRunnersOnly();
    const { sourceRun, findingId } = await completeCriticalReview(fixture.repository, fixture.runsRoot);
    writeFileSync(join(fixture.repository, "src", "repair.mjs"), "export const repaired = () => true;\n");

    const missing = await prepareRemediationFacadeStart({
      ...ALLOWED_GATE,
      input: {
        sourceRunsRoot: fixture.runsRoot,
        sourceRun,
        supportPaths: [],
        defectFamily: declaration(findingId, ["tests/does-not-exist.test.mjs"]),
      },
      repositoryStartPath: fixture.repository,
      remediationRunsRoot: fixture.runsRoot,
      remediationRun: "run.rem-missing",
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.message).toContain("tests/does-not-exist.test.mjs");

    writeTest(fixture.repository, 'test("fails", () => assert.equal(repaired(), false));');
    const prepared = await prepareRemediationFacadeStart({
      ...ALLOWED_GATE,
      input: {
        sourceRunsRoot: fixture.runsRoot,
        sourceRun,
        supportPaths: ["tests/repair.test.mjs"],
        defectFamily: declaration(findingId, ["tests/repair.test.mjs"]),
      },
      repositoryStartPath: fixture.repository,
      remediationRunsRoot: fixture.runsRoot,
      remediationRun: "run.rem-failing",
    });
    expect(prepared.ok, prepared.ok ? "" : prepared.message).toBe(true);
    if (!prepared.ok) return;
    const handle = createRunDirectory(fixture.runsRoot, "run.rem-failing");
    if (!handle.ok) throw new Error(handle.error.message);
    const blocked = await startRemediationFacade(handle.value, prepared.value.registration);
    expect(blocked.ok).toBe(true);
    if (!blocked.ok || blocked.action.kind !== "blocked") throw new Error("expected blocked");
    expect(blocked.action.diagnostic.message).toContain("did not exit normally with status zero");
  });
});
