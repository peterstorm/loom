import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { LOCAL_PI_MODEL_ARGUMENT } from "../../fixtures/local-pi-binding";
import { afterEach, describe, expect, it } from "vitest";
import { captureLoomRuntimeIdentity, PI_EXTENSION_RUNTIME_ROOT_ENV, PI_EXTENSION_RUNTIME_REVISION_ENV } from "../../../src/runtime-compatibility";
import { readReviewPacketPostimage } from "../../../src/handlers/helpers/review-packet";
import { preI6DefaultVerificationManifest } from "../../../src/core/verification-manifest";

const ENGINE = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const ROOT = resolve(ENGINE, "..");
const CLI = join(ENGINE, "src/cli.ts");
const cleanup: string[] = [];
afterEach(() => { for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true }); });

const PROGRAM_VOLUMES = join(ENGINE, "src", "handlers", "helpers", "programs");
const productionTypeScriptFiles = (root: string): readonly string[] => readdirSync(root).flatMap((entry) => {
  const path = join(root, entry);
  if (statSync(path).isDirectory()) return productionTypeScriptFiles(path);
  return entry.endsWith(".ts") || entry.endsWith(".tsx") ? [path] : [];
});

const runtime = captureLoomRuntimeIdentity(ROOT);
function admittedEnv(): NodeJS.ProcessEnv {
  return { ...process.env, PI_CODING_AGENT: "true", [PI_EXTENSION_RUNTIME_ROOT_ENV]: runtime.packageRoot,
    [PI_EXTENSION_RUNTIME_REVISION_ENV]: runtime.revision };
}
function disposableDirectory(): string {
  const root = canonicalTempDir("loom-quality-cli-");
  cleanup.push(root);
  return root;
}
function historicalCorpusRepository(): string {
  const root = disposableDirectory();
  execFileSync("git", ["clone", "--quiet", "--shared", "--no-checkout", ROOT, root]);
  return root;
}
function reviewPacketRepository(): string {
  const root = disposableDirectory();
  for (const path of ["engine/src/core/model-profiles.ts", "engine/src/types.ts"]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), readFileSync(join(ROOT, path)));
  }
  for (const args of [["init", "-q"], ["add", "."], ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture"]]) {
    execFileSync("git", args, { cwd: root });
  }
  return root;
}
function cli(args: string[], stdin = "", env: Record<string, string> = {}, cwd = disposableDirectory()): string {
  return execFileSync("bun", [CLI, ...args.map((arg) => arg === "agents" || arg === "calibration/corpus.json" ? join(ROOT, arg) : arg)], {
    cwd,
    input: stdin,
    encoding: "utf-8",
    env: { ...admittedEnv(), LOOM_STATE_PATH: join(cwd, "state.json"), ...env },
  });
}

/**
 * Hermetic env for CLI children that render Pi agents: no parent model in the
 * environment and no routing config on disk. Without it, a test launched from
 * inside a Pi session inherits PI_PROVIDER/PI_MODEL plus the machine's
 * model-routing.json, and the render routes to the local model — making the
 * asserted bindings machine-dependent.
 */
function routingIsolatedEnv(piAgentDir?: string): Record<string, string> {
  const home = canonicalTempDir("loom-pi-home-");
  cleanup.push(home);
  return {
    PI_PROVIDER: "",
    PI_MODEL: "",
    HOME: home,
    PI_CODING_AGENT_DIR: piAgentDir ?? home,
  };
}

function writeReviewPacketTaskGraph(
  statePath: string,
  taskOverrides: Readonly<Record<string, unknown>>,
): void {
  writeFileSync(statePath, JSON.stringify({
    current_phase: "execute",
    verification_manifest: preI6DefaultVerificationManifest(),
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: null,
    plan_file: null,
    current_wave: 1,
    tasks: [{
      id: "T1",
      description: "packet",
      agent: "code-implementer-agent",
      wave: 1,
      status: "pending",
      depends_on: [],
      ...taskOverrides,
    }],
    wave_gates: {},
  }));
}

/**
 * A `git` shim that runs `body` when the invoked subcommand is `subcommand` and
 * otherwise defers to the real Git. The subcommand is the first non-option
 * argument after any `-c key=value` pairs, because the shared Git execution
 * policy prefixes every invocation with `-c core.fsmonitor=false`.
 */
function writeFakeGit(path: string, subcommand: string, body: readonly string[]): void {
  const realGit = execFileSync("which", ["git"], { encoding: "utf-8" }).trim();
  writeFileSync(path, [
    "#!/bin/sh",
    "sub=\"\"",
    "skip=0",
    "for arg in \"$@\"; do",
    "  if [ \"$skip\" = 1 ]; then skip=0; continue; fi",
    "  case \"$arg\" in",
    "    -c) skip=1 ;;",
    "    -*) ;;",
    "    *) sub=\"$arg\"; break ;;",
    "  esac",
    "done",
    `if [ "$sub" = ${JSON.stringify(subcommand)} ]; then`,
    ...body.map((line) => `  ${line}`),
    "fi",
    `exec ${JSON.stringify(realGit)} "$@"`,
    "",
  ].join("\n"), { mode: 0o755 });
}

function hostileReviewPacketRepository(
  driver: "textconv" | "external" | "clean",
): Readonly<{ root: string; marker: string; packet: string }> {
  const root = canonicalTempDir(`loom-review-packet-${driver}-`);
  cleanup.push(root);
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  execFileSync("git", ["config", "user.email", "loom@example.invalid"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Loom Test"], { cwd: root });
  const marker = join(root, "DRIVER_EXECUTED");
  const executable = join(root, "external-diff.sh");
  writeFileSync(join(root, "data.dat"), "before\n");
  if (driver === "textconv") writeFileSync(join(root, ".gitattributes"), "*.dat diff=evil\n");
  if (driver === "clean") writeFileSync(join(root, ".gitattributes"), "*.dat filter=evil\n");
  if (driver === "external") {
    writeFileSync(executable, `#!/bin/sh\ntouch ${marker}\nexit 0\n`, { mode: 0o755 });
  }
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "--quiet", "-m", "baseline"], { cwd: root });
  if (driver === "textconv") {
    execFileSync("git", ["config", "diff.evil.textconv", `sh -c 'touch ${marker}; cat'`], { cwd: root });
  }
  if (driver === "clean") {
    execFileSync("git", ["config", "filter.evil.clean", `sh -c 'touch ${marker}; cat'`], { cwd: root });
  }
  if (driver === "external") execFileSync("git", ["config", "diff.external", executable], { cwd: root });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  execFileSync("git", ["update-ref", "refs/remotes/origin/main", head], { cwd: root });
  execFileSync("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], { cwd: root });
  writeFileSync(join(root, "data.dat"), "after\n");
  const state = join(root, "state.json");
  const packet = join(root, ".claude", "reviews", "packet.json");
  writeReviewPacketTaskGraph(state, {
    start_sha: head,
    file_list: ["data.dat"],
    files_modified: ["data.dat"],
  });
  execFileSync("bun", [
    CLI, "helper", "review-packet", "create", "--task", "T1", "--output", ".claude/reviews/packet.json",
  ], {
    cwd: root,
    encoding: "utf8",
    env: { ...admittedEnv(), LOOM_STATE_PATH: state },
  });
  return { root, marker, packet };
}

describe("quality-program helper boundaries", () => {
  it("keeps the program-driver Public Surface limited to parent caller operations", async () => {
    const surface = await import("../../../src/handlers/helpers/programs");

    expect(Object.keys(surface).sort()).toEqual([
      "applyWaveFacadeSubmission",
      "describeReviewRequestRefusal",
      "earlierRoundRefusal",
      "expandReviewRequest",
      "inspectRemediationFacade",
      "inspectStandaloneFacade",
      "judgeBranchAt",
      "keepCompletion",
      "observeIssuedRetryAppendix",
      "observeOwedContractReviews",
      "observeOwedRevisionReviews",
      "observeRefutationRetry",
      "observeSpecCheckRetry",
      "observeStandaloneRetry",
      "observeWaveReviewerRetry",
      "parseCliBindableFacadeProgram",
      "parseRegisteredFacadeProgram",
      "parseRemediationStartInput",
      "parseStandaloneStartInput",
      "parseWaveGateStartInput",
      "prepareContractReviewStart",
      "prepareFixReviewStart",
      "preparePanelJudgingFacadeStart",
      "prepareRemediationFacadeStart",
      "prepareSecurityVerificationFacadeStart",
      "prepareStandaloneSuccessorFacadeStart",
      "prepareWaveGateFacadeStart",
      "publishedReviewerRequest",
      "readFixRoundConvergence",
      "readPlanDesignEvidence",
      "readReviewRunAuthority",
      "readStandaloneReviewedSource",
      "recoverOrphanedWaveGateFacade",
      "renderExtractionOnlyTask",
      "renderIssuedRequestHead",
      "replayStandaloneCapturedEvidence",
      "replayStandaloneResultFromEvidence",
      "replayVerificationOutcome",
      "replayVerificationResult",
      "restartStandaloneFacade",
      "restartWaveGateFacade",
      "resumePanelJudgingFacade",
      "resumeRemediationFacade",
      "resumeSecurityVerificationFacade",
      "resumeStandaloneFacade",
      "resumeWaveGateFacade",
      "reviewerProtocolResolver",
      "startPanelJudgingFacade",
      "startPreparedContractReview",
      "startPreparedFixReview",
      "startPreparedStandaloneSuccessor",
      "startRemediationFacade",
      "startSecurityVerificationFacade",
      "startStandaloneFacade",
      "startWaveGateFacade",
      "waveAdvisoryDecisionRequestId",
    ]);
    // The program-path emission seam (T6) is deliberately volume-internal: the
    // issued descriptor/route projection and its required registration
    // authority are not parent-caller operations, so they must never leak onto
    // this curated surface (FR-001/FR-020; the parent callers get the
    // durable-compatibility `renderSpawnTask` and the publication-proving
    // `publishedReviewerRequest` only).
    expect(Object.keys(surface)).not.toContain("renderReviewProgramSpawn");
    expect(Object.keys(surface)).not.toContain("publishReviewInitialBatch");
    expect(Object.keys(surface)).not.toContain("projectEmissionTaskText");
  });

  it("keeps production callers on the curated program-driver Public Surface", () => {
    const productionFiles = [join(ENGINE, "src"), join(ROOT, "pi"), join(ROOT, "hooks"), join(ROOT, "scripts")]
      .flatMap(productionTypeScriptFiles)
      .filter((path) => !path.startsWith(PROGRAM_VOLUMES));
    // Deny by default: every module under programs/ except the curated index is
    // volume-private. The only exceptions are these named importer -> module
    // seams, each a separate published adapter rather than a program volume.
    const allowedVolumeImports = new Set([
      // The shared ProgramParse failure constructor (`failed`): the plan design
      // acceptance and its evidence reader build the same refusals with it.
      "engine/src/handlers/helpers/accept-plan-design-review.ts -> program-result",
      "engine/src/handlers/helpers/orchestration.ts -> remediation-events",
      // The run-directory-only effect runner the façade's transcript capture uses.
      "engine/src/handlers/helpers/orchestration.ts -> run-directory-effects",
      "engine/src/handlers/helpers/orchestration.ts -> standalone-disposition",
      "engine/src/handlers/helpers/orchestration.ts -> standalone-source",
      "pi/extension.ts -> review-authority-bridge",
    ]);
    const volumeSpecifier = /(?:from\s+|import\(\s*)["'][^"']*\/programs\/([\w-]+)(?:\.ts)?["']/g;
    const volumeImports = productionFiles.flatMap((path) =>
      [...readFileSync(path, "utf-8").matchAll(volumeSpecifier)]
        .map((match) => match[1]!)
        .filter((module) => module !== "index")
        .map((module) => `${relative(ROOT, path)} -> ${module}`));
    const volumes = new Set(readdirSync(PROGRAM_VOLUMES).filter((entry) => entry.endsWith(".ts")).map((entry) => entry.slice(0, -3)));

    expect(volumeImports.filter((edge) => !allowedVolumeImports.has(edge))).toEqual([]);
    // The allowlist stays exact: no stale edge, and every named module still exists.
    expect([...allowedVolumeImports].filter((edge) => !volumeImports.includes(edge))).toEqual([]);
    expect([...allowedVolumeImports].map((edge) => edge.split(" -> ")[1]!).filter((module) => !volumes.has(module))).toEqual([]);
  });

  it("validates source profiles and renders every Pi agent onto the exact local route", () => {
    // The count is the agents directory's own fact, not a literal every added
    // agent must chase: the helper validates each `.md` there.
    const agentFiles = readdirSync(join(ROOT, "agents"))
      .filter((name) => name.endsWith(".md"));
    expect(cli(["helper", "model-profiles", "validate", "--agents-dir", "agents"]))
      .toContain(`Validated ${agentFiles.length} Loom agent model profiles.`);
    const output = canonicalTempDir("loom-pi-agents-");
    cleanup.push(output);
    const symlinkTarget = join(output, "source-agent.md");
    const reviewerOutput = join(output, "code-reviewer.md");
    writeFileSync(symlinkTarget, "source must remain unchanged\n");
    symlinkSync(symlinkTarget, reviewerOutput);

    cli([
      "helper", "model-profiles", "render-pi",
      "--agents-dir", "agents",
      "--package-root", ROOT,
      "--output", output,
    ], "", routingIsolatedEnv());

    expect(readFileSync(symlinkTarget, "utf-8")).toBe("source must remain unchanged\n");
    expect(lstatSync(reviewerOutput).isSymbolicLink()).toBe(false);
    const renderedReviewer = readFileSync(reviewerOutput, "utf-8");
    // Pi runs local models only: general-review and focused-review, once two
    // distinct cloud targets, now lower to the one local route.
    expect(renderedReviewer).toMatch(/^model-profile: general-review$/m);
    expect(renderedReviewer.split("\n")).toContain(`model: ${LOCAL_PI_MODEL_ARGUMENT}`);
    expect(renderedReviewer).toContain(`${ROOT}/rules/architecture.md`);
    expect(renderedReviewer).not.toContain("CLAUDE_PLUGIN_ROOT");
    const commentAnalyzer = readFileSync(join(output, "comment-analyzer.md"), "utf-8");
    expect(commentAnalyzer).toMatch(/^model-profile: focused-review$/m);
    expect(commentAnalyzer.split("\n")).toContain(`model: ${LOCAL_PI_MODEL_ARGUMENT}`);
    for (const rendered of readdirSync(output).filter((entry) => entry.endsWith(".md"))) {
      expect(readFileSync(join(output, rendered), "utf-8")).not.toMatch(/^model: (?:openai-codex|github-copilot)\//m);
    }
    const specify = readFileSync(join(output, "specify-agent.md"), "utf-8");
    expect(specify).toContain("## Preloaded Loom Skill: specify");
    expect(specify).toContain("# Specify - Requirements Before Design");
    expect(specify).toMatch(/^loom-agent-digest: [a-f0-9]{64}$/m);
  });

  describe("rendering while the desktop server is down", () => {
    const render = (target: string) => {
      const piRoot = disposableDirectory();
      const output = join(piRoot, "agents");
      writeFileSync(join(piRoot, "models.json"), JSON.stringify({ providers: { desktop: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "k", models: [{ id: "m" }] } } }));
      writeFileSync(join(piRoot, "model-routing.json"), JSON.stringify({
        schemaVersion: 1, defaultClass: "cloud", modelClasses: { local: ["desktop/*"] },
        targets: { local: { served: "desktop", thinkingLevel: "high" }, list: { firstAvailable: ["local", "parent"] } },
        rules: [{ id: "children", when: { parentClass: "cloud", workload: "subagent" }, use: { kind: "named", target } }],
      }));
      const args = ["helper", "model-profiles", "render-pi", "--agents-dir", join(ROOT, "agents"), "--package-root", ROOT, "--output", output, "--parent-model", "openai-codex/gpt-5.6-sol"];
      const { status, stdout, stderr } = spawnSync("bun", [CLI, ...args], { cwd: piRoot, encoding: "utf-8", env: { ...admittedEnv(), ...routingIsolatedEnv(piRoot) } });
      // A config that does not parse only warns, and would leave nothing here to test.
      expect(stdout).not.toContain("invalid routing config");
      return { status, stderr, output };
    };

    it("fails with the reason, and writes no definition, when a rule names the server alone", () => {
      const { status, stderr, output } = render("local");
      expect(status).not.toBe(0);
      expect(stderr).toContain("routing rule children selects target \"local\", served by provider 'desktop'");
      expect(readdirSync(output)).toEqual([]);
    });

    it("keeps the declared model when a rule lists backends, since the launcher passes the route", () => {
      const { status, output } = render("list");
      expect(status).toBe(0);
      expect(readFileSync(join(output, "code-reviewer.md"), "utf-8").split("\n")).toContain(`model: ${LOCAL_PI_MODEL_ARGUMENT}`);
    });
  });

  it("the user-facing sync script publishes a fully lowered Pi agent catalog", () => {
    const piRoot = canonicalTempDir("loom-pi-agent-home-");
    cleanup.push(piRoot);
    execFileSync("bash", [join(ROOT, "scripts", "sync-pi-agents.sh")], {
      cwd: ROOT,
      env: { ...admittedEnv(), PI_CODING_AGENT_DIR: piRoot, ...routingIsolatedEnv(piRoot) },
      encoding: "utf-8",
    });
    const reviewer = readFileSync(join(piRoot, "agents", "code-reviewer.md"), "utf-8");
    expect(reviewer).toContain("loom-package-root:");
    expect(reviewer).toContain("loom-agent-digest:");
    expect(reviewer).toContain(`${ROOT}/rules/architecture.md`);
    expect(reviewer).not.toContain("CLAUDE_PLUGIN_ROOT");
  });

  it("validates the committed historical corpus and refuses to call missing history green", () => {
    expect(cli(["helper", "model-calibration", "validate", "--corpus", "calibration/corpus.json"], "", {}, historicalCorpusRepository()))
      .toContain("Validated 8 calibration cases");
    const corpus = JSON.parse(readFileSync(join(ROOT, "calibration/corpus.json"), "utf-8")) as { cases: Array<{ id: string }> };
    const predictions = {
      schema_version: 1,
      profile_id: "focused-review",
      cases: corpus.cases.map(({ id }) => ({ case_id: id, status: "not-executed", reason: "fixture" })),
    };
    const score = JSON.parse(cli(
      ["helper", "model-calibration", "score", "--corpus", "calibration/corpus.json"],
      JSON.stringify(predictions),
    ));
    expect(score.execution).toBe("incomplete");
    expect(score.vulnerable.executedCaseCount).toBe(0);
  });

  it("keeps calibration prompts blind to corpus labels and expected findings", () => {
    const corpus = JSON.parse(readFileSync(join(ROOT, "calibration/corpus.json"), "utf-8")) as {
      cases: Array<{
        id: string;
        revision: string;
        state: string;
        expected_criticals: Array<{ claim: string }>;
      }>;
    };
    const selected = corpus.cases[0]!;
    const prompt = cli([
      "helper", "model-calibration", "prompt",
      "--corpus", "calibration/corpus.json",
      "--case", selected.id,
    ], "", {}, historicalCorpusRepository());

    expect(prompt).toContain(`Review historical revision ${selected.revision} for critical correctness defects.`);
    expect(prompt).toContain("complete revision-derived changed-path scope");
    expect(prompt).not.toContain(`(${selected.state})`);
    expect(prompt).not.toContain("seeded");
    expect(prompt).not.toContain(selected.expected_criticals[0]!.claim);
  });

  it("event-sources the architecture candidate batch and waits for every slot", () => {
    const input = {
      input: {
        candidateLenses: ["simplicity-first", "type-driven-fp"],
        judgeCriteria: ["simplicity", "pure functional core"],
      },
      events: [],
    };
    const first = JSON.parse(cli(["helper", "panel-program", "architecture"], JSON.stringify(input)));
    expect(first.action.type).toBe("spawn-batch");
    expect(first.action.requests).toHaveLength(2);
    expect(first.action.requests.map((request: { modelProfile: string }) => request.modelProfile))
      .toEqual(["panel-design", "panel-design"]);

    input.events.push({
      type: "spawn-outcome",
      requestId: "architecture:candidate:1",
      attempt: 1,
      outcome: "succeeded",
    } as never);
    const partial = JSON.parse(cli(["helper", "panel-program", "architecture"], JSON.stringify(input)));
    expect(partial.action).toBeNull();
    expect(partial.state.stage).toBe("candidates");
  });

  it("creates and verifies a task-scoped review packet through the real CLI", () => {
    const root = reviewPacketRepository();
    const dir = mkdtempSync(join(root, ".tmp-review-packet-test-"));
    cleanup.push(dir);
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf-8" }).trim();
    const state = join(dir, "state.json");
    const packet = join(dir, "packet.json");
    writeReviewPacketTaskGraph(state, {
      start_sha: head,
      file_list: ["engine/src/core/model-profiles.ts"],
      // Pi and Claude tool APIs commonly record this as an absolute path.
      // The packet boundary must canonicalize it to the same repo-relative
      // identity as file_list instead of rejecting valid in-repo evidence.
      files_modified: [join(root, "engine/src/core/model-profiles.ts")],
      review_status: "pending",
      review_generation: 1,
      // A pre-identity graph may carry only the derived views. Packet
      // creation must mint the same identity into both packet and run before
      // any reviewer is asked to assess it.
      critical_findings: ["stale finding"],
      advisory_findings: [],
      refuted_findings: [],
      resolved_findings: [],
    });
    const id = cli(
      ["helper", "review-packet", "create", "--task", "T1", "--output", packet],
      "",
      { LOOM_STATE_PATH: state }, root,
    ).trim();
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    const written = JSON.parse(readFileSync(packet, "utf-8"));
    expect(written.modifiedPaths).toEqual(["engine/src/core/model-profiles.ts"]);
    expect(written.task.reviewGeneration).toBe(1);
    expect(written.task.priorFindings.map((finding: { id: string }) => finding.id))
      .toEqual(["recovered-view-1"]);
    expect(written.artifacts.map((artifact: { path: string }) => artifact.path))
      .toEqual(["engine/src/core/model-profiles.ts"]);
    const started = JSON.parse(readFileSync(state, "utf-8"));
    expect(started.tasks[0].review_run).toMatchObject({
      generation: 1,
      packet_id: id,
      prior_finding_ids: ["recovered-view-1"],
      evidence: [],
    });
    expect(started.tasks[0].issued_review_packets).toEqual([{
      task_id: "T1",
      packet_id: id,
      packet_path: relative(root, packet),
      base_sha: head,
      head_sha: head,
      scope: ["engine/src/core/model-profiles.ts"],
    }]);
    expect(started.tasks[0].findings).toMatchObject([
      { id: "recovered-view-1", severity: "critical", claim: "stale finding" },
    ]);
    expect(started.tasks[0].review_run.expected_agents).toEqual([
      "code-reviewer",
      "silent-failure-hunter",
      "pr-test-analyzer",
      "type-design-analyzer",
      "comment-analyzer",
    ]);
    expect(cli(["helper", "review-packet", "verify", "--packet", packet], "", {}, root).trim()).toBe(id);
  });

  it("scopes a review packet to the repository's own paths when the Task records them through a symlink to it (ADR-0116)", () => {
    const root = reviewPacketRepository();
    const alias = join(disposableDirectory(), "checkout");
    symlinkSync(root, alias);
    const dir = mkdtempSync(join(root, ".tmp-review-packet-alias-"));
    cleanup.push(dir);
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf-8" }).trim();
    const state = join(dir, "state.json");
    const packet = join(dir, "packet.json");
    writeReviewPacketTaskGraph(state, {
      start_sha: head,
      file_list: ["engine/src/core/model-profiles.ts"],
      // A tool records the paths it wrote absolute, here through the alias.
      files_modified: [join(alias, "engine/src/core/model-profiles.ts"), join(alias, "engine/src/types.ts")],
      review_status: "pending",
      review_generation: 1,
      critical_findings: [],
      advisory_findings: [],
      refuted_findings: [],
      resolved_findings: [],
    });
    cli(["helper", "review-packet", "create", "--task", "T1", "--output", packet], "", { LOOM_STATE_PATH: state }, root);
    const written = JSON.parse(readFileSync(packet, "utf-8"));
    expect(written.declaredPaths).toEqual(["engine/src/core/model-profiles.ts"]);
    expect(written.modifiedPaths).toEqual(["engine/src/core/model-profiles.ts", "engine/src/types.ts"]);
    expect(written.artifacts.map((artifact: { path: string }) => artifact.path))
      .toEqual(["engine/src/core/model-profiles.ts", "engine/src/types.ts"]);
  });

  it.each(["textconv", "external", "clean"] as const)(
    "does not execute a repository-controlled %s diff driver while creating a Review Packet",
    (driver) => {
      const fixture = hostileReviewPacketRepository(driver);
      expect(existsSync(fixture.marker)).toBe(false);
      const written = JSON.parse(readFileSync(fixture.packet, "utf8"));
      expect(written.artifacts[0].diff.content).toContain("+after");
      expect(written.artifacts[0].postimage.content).toBe("after\n");
    },
  );

  it("does not execute a clean filter for an untracked Review Packet artifact", () => {
    const root = canonicalTempDir("loom-review-packet-untracked-clean-");
    cleanup.push(root);
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["config", "user.email", "loom@example.invalid"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Loom Test"], { cwd: root });
    writeFileSync(join(root, "README.md"), "baseline\n");
    writeFileSync(join(root, ".gitattributes"), "*.dat filter=evil\n");
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "--quiet", "-m", "baseline"], { cwd: root });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    execFileSync("git", ["update-ref", "refs/remotes/origin/main", head], { cwd: root });
    execFileSync("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], { cwd: root });
    const marker = join(root, "CLEAN_EXECUTED");
    execFileSync("git", ["config", "filter.evil.clean", `sh -c 'touch ${marker}; cat'`], { cwd: root });
    writeFileSync(join(root, "new.dat"), "untracked bytes\n");
    const state = join(root, "state.json");
    const packet = join(root, ".claude", "reviews", "packet.json");
    writeReviewPacketTaskGraph(state, {
      start_sha: head,
      file_list: ["new.dat"],
      files_modified: ["new.dat"],
    });

    execFileSync("bun", [
      CLI, "helper", "review-packet", "create", "--task", "T1", "--output", ".claude/reviews/packet.json",
    ], { cwd: root, encoding: "utf8", env: { ...admittedEnv(), LOOM_STATE_PATH: state } });

    expect(existsSync(marker)).toBe(false);
    const written = JSON.parse(readFileSync(packet, "utf8"));
    expect(written.artifacts[0].diff.content).toContain("+untracked bytes");
    expect(written.artifacts[0].postimage.content).toBe("untracked bytes\n");
  });

  it("treats an option-shaped untracked packet path as a path", () => {
    const root = canonicalTempDir("loom-review-packet-option-path-");
    cleanup.push(root);
    const sideEffect = resolve(root, "..", `loom-packet-side-effect-${process.pid}-${Date.now()}.patch`);
    cleanup.push(sideEffect);
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["config", "user.email", "loom@example.invalid"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Loom Test"], { cwd: root });
    writeFileSync(join(root, "README.md"), "baseline\n");
    execFileSync("git", ["add", "README.md"], { cwd: root });
    execFileSync("git", ["commit", "--quiet", "-m", "baseline"], { cwd: root });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    execFileSync("git", ["update-ref", "refs/remotes/origin/main", head], { cwd: root });
    execFileSync("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], { cwd: root });
    const optionPath = `--output=../${basename(sideEffect)}`;
    mkdirSync(join(root, "--output=.."));
    writeFileSync(join(root, optionPath), "reviewed bytes\n");
    const state = join(root, "state.json");
    const packet = join(root, ".claude", "reviews", "packet.json");
    writeReviewPacketTaskGraph(state, {
      start_sha: head,
      file_list: [optionPath],
      files_modified: [optionPath],
    });

    execFileSync("bun", [
      CLI, "helper", "review-packet", "create", "--task", "T1", "--output", ".claude/reviews/packet.json",
    ], {
      cwd: root,
      encoding: "utf8",
      env: { ...admittedEnv(), LOOM_STATE_PATH: state },
    });

    expect(existsSync(sideEffect)).toBe(false);
    expect(readFileSync(join(root, optionPath), "utf8")).toBe("reviewed bytes\n");
    const written = JSON.parse(readFileSync(packet, "utf8"));
    expect(written.artifacts[0].path).toBe(optionPath);
    expect(written.artifacts[0].diff.content).toContain("+reviewed bytes");
  });

  it("captures a staged deletion with a null postimage", () => {
    const root = canonicalTempDir("loom-review-packet-deletion-");
    cleanup.push(root);
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["config", "user.email", "loom@example.invalid"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Loom Test"], { cwd: root });
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "deleted.ts"), "export const deleted = true;\n");
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "--quiet", "-m", "baseline"], { cwd: root });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf-8" }).trim();
    execFileSync("git", ["update-ref", "refs/remotes/origin/main", head], { cwd: root });
    execFileSync("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], { cwd: root });
    rmSync(join(root, "src", "deleted.ts"));
    execFileSync("git", ["add", "-u"], { cwd: root });

    const state = join(root, "state.json");
    const packet = join(root, ".claude", "reviews", "packet.json");
    writeReviewPacketTaskGraph(state, {
      description: "delete",
      start_sha: head,
      file_list: ["src/deleted.ts"],
      files_modified: ["src/deleted.ts"],
      review_status: "pending",
      review_generation: 0,
    });

    const id = execFileSync("bun", [
      CLI, "helper", "review-packet", "create", "--task", "T1", "--output", ".claude/reviews/packet.json",
    ], {
      cwd: root,
      encoding: "utf-8",
      env: { ...admittedEnv(), LOOM_STATE_PATH: state },
    }).trim();
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    const written = JSON.parse(readFileSync(packet, "utf-8"));
    expect(written.artifacts).toMatchObject([{
      path: "src/deleted.ts",
      postimage: null,
    }]);
    expect(written.artifacts[0].diff.content).toContain("deleted file mode");
  });

  it("reviews a scoped directory as its Git-visible leaves, including deletions and symlinks", () => {
    const root = canonicalTempDir("loom-review-packet-directory-");
    cleanup.push(root);
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["config", "user.email", "loom@example.invalid"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Loom Test"], { cwd: root });
    mkdirSync(join(root, "feature", "nested"), { recursive: true });
    writeFileSync(join(root, ".gitignore"), "*.log\nstate.json\n.claude/\n");
    writeFileSync(join(root, "feature", "kept.ts"), "before\n");
    writeFileSync(join(root, "feature", "nested", "removed.ts"), "gone\n");
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "--quiet", "-m", "baseline"], { cwd: root });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf-8" }).trim();
    writeFileSync(join(root, "feature", "kept.ts"), "after\n");
    rmSync(join(root, "feature", "nested", "removed.ts"));
    writeFileSync(join(root, "feature", "added.ts"), "new\n");
    writeFileSync(join(root, "feature", "debug.log"), "ignored\n");
    symlinkSync("kept.ts", join(root, "feature", "link.ts"));
    const state = join(root, "state.json");
    const packet = join(root, ".claude", "reviews", "packet.json");
    writeReviewPacketTaskGraph(state, {
      start_sha: head,
      file_list: ["feature"],
      files_modified: ["feature/kept.ts"],
    });

    const id = execFileSync("bun", [
      CLI, "helper", "review-packet", "create", "--task", "T1", "--output", ".claude/reviews/packet.json",
    ], { cwd: root, encoding: "utf-8", env: { ...admittedEnv(), LOOM_STATE_PATH: state } }).trim();

    const written = JSON.parse(readFileSync(packet, "utf-8"));
    expect(written.declaredPaths).toEqual(["feature"]);
    expect(written.artifacts.map((artifact: { path: string }) => artifact.path)).toEqual([
      "feature/added.ts",
      "feature/kept.ts",
      "feature/link.ts",
      "feature/nested/removed.ts",
    ]);
    const byPath = new Map(written.artifacts.map((artifact: { path: string }) => [artifact.path, artifact]));
    expect(byPath.get("feature/added.ts")).toMatchObject({ postimage: { content: "new\n" } });
    expect(byPath.get("feature/kept.ts")).toMatchObject({ postimage: { content: "after\n" } });
    expect(byPath.get("feature/link.ts")).toMatchObject({ postimage: { content: "kept.ts" } });
    expect(byPath.get("feature/nested/removed.ts")).toMatchObject({ postimage: null });
    expect(written.artifacts[1].diff.content).toContain("+after");
    expect(written.artifacts[3].diff.content).toContain("deleted file mode");
    expect(cli(["helper", "review-packet", "verify", "--packet", packet], "", {}, root).trim()).toBe(id);
  });

  it("reviews a scoped path that is itself a symlink as its target text, retargeted or deleted (ADR-0141)", () => {
    const root = canonicalTempDir("loom-review-packet-leaf-symlink-");
    const outside = canonicalTempDir("loom-review-packet-leaf-target-");
    cleanup.push(root, outside);
    writeFileSync(join(outside, "secret.md"), "never read\n");
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["config", "user.email", "loom@example.invalid"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Loom Test"], { cwd: root });
    mkdirSync(join(root, "skills"), { recursive: true });
    writeFileSync(join(root, ".gitignore"), "state.json\n.claude/\n");
    symlinkSync(join(outside, "coach"), join(root, "skills", "coach"));
    symlinkSync(join(outside, "secret.md"), join(root, "skills", "notes"));
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "--quiet", "-m", "baseline"], { cwd: root });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf-8" }).trim();
    rmSync(join(root, "skills", "coach"));
    rmSync(join(root, "skills", "notes"));
    symlinkSync(join(outside, "elsewhere.md"), join(root, "skills", "notes"));
    const state = join(root, "state.json");
    const packet = join(root, ".claude", "reviews", "packet.json");
    writeReviewPacketTaskGraph(state, {
      start_sha: head,
      file_list: ["skills/coach", "skills/notes"],
      files_modified: ["skills/coach", "skills/notes"],
    });

    const id = execFileSync("bun", [
      CLI, "helper", "review-packet", "create", "--task", "T1", "--output", ".claude/reviews/packet.json",
    ], { cwd: root, encoding: "utf-8", env: { ...admittedEnv(), LOOM_STATE_PATH: state } }).trim();

    const written = JSON.parse(readFileSync(packet, "utf-8"));
    const byPath = new Map(written.artifacts.map((artifact: { path: string }) => [artifact.path, artifact]));
    expect(byPath.get("skills/coach")).toMatchObject({ postimage: null });
    expect(byPath.get("skills/notes")).toMatchObject({ postimage: { content: join(outside, "elsewhere.md") } });
    expect(JSON.stringify(written)).not.toContain("never read");
    expect(cli(["helper", "review-packet", "verify", "--packet", packet], "", {}, root).trim()).toBe(id);
  });

  it("preserves and byte-hashes a binary postimage through the real CLI", () => {
    const root = reviewPacketRepository();
    const dir = mkdtempSync(join(root, ".tmp-review-packet-binary-test-"));
    cleanup.push(dir);
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf-8" }).trim();
    const state = join(dir, "state.json");
    const packet = join(dir, "packet.json");
    const image = join(dir, "icon.png");
    const imagePath = relative(root, image);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0x80]);
    writeFileSync(image, png);
    writeReviewPacketTaskGraph(state, {
      description: "binary packet",
      start_sha: head,
      file_list: [imagePath],
      files_modified: [imagePath],
    });

    const id = cli(
      ["helper", "review-packet", "create", "--task", "T1", "--output", packet],
      "",
      { LOOM_STATE_PATH: state }, root,
    ).trim();
    const written = JSON.parse(readFileSync(packet, "utf-8"));
    const postimage = written.artifacts[0].postimage;
    expect(written.schemaVersion).toBe(2);
    expect(postimage.encoding).toBe("base64");
    expect(Buffer.from(postimage.content, "base64")).toEqual(png);
    expect(postimage.sha256).toBe(createHash("sha256").update(png).digest("hex"));
    expect(cli(["helper", "review-packet", "verify", "--packet", packet], "", {}, root).trim()).toBe(id);
  });

  it("propagates a post-inspection artifact read fault instead of recording a deletion", () => {
    const inspected = { absolute: "/repo/src/reviewed.ts", exists: true };

    expect(() => readReviewPacketPostimage(inspected, () => {
      const failure = new Error("too many symbolic links");
      Object.assign(failure, { code: "ELOOP" });
      throw failure;
    })).toThrow(/too many symbolic links/);
    expect(readReviewPacketPostimage({ ...inspected, exists: false }, () => {
      throw new Error("absent paths must not be read");
    })).toBeNull();
  });

  it("rejects a scoped path that is neither tracked nor present", () => {
    const root = reviewPacketRepository();
    const dir = mkdtempSync(join(root, ".tmp-review-packet-absent-test-"));
    cleanup.push(dir);
    const state = join(dir, "state.json");
    const packet = join(dir, "packet.json");
    writeReviewPacketTaskGraph(state, {
      start_sha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf-8" }).trim(),
      file_list: ["definitely-not-present-review-packet.ts"],
      files_modified: [],
    });

    const run = spawnSync("bun", [CLI, "helper", "review-packet", "create", "--task", "T1", "--output", packet], {
      cwd: root, encoding: "utf-8", env: { ...admittedEnv(), LOOM_STATE_PATH: state },
    });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("neither tracked nor present");
    expect(existsSync(packet)).toBe(false);
  });

  it("refuses to guess HEAD^ when neither Task nor remote authority supplies a packet base", () => {
    const root = canonicalTempDir("loom-review-packet-no-base-authority-");
    cleanup.push(root);
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["config", "user.email", "loom@example.invalid"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Loom Test"], { cwd: root });
    writeFileSync(join(root, "data.dat"), "before\n");
    execFileSync("git", ["add", "data.dat"], { cwd: root });
    execFileSync("git", ["commit", "--quiet", "-m", "first"], { cwd: root });
    writeFileSync(join(root, "data.dat"), "after\n");
    execFileSync("git", ["add", "data.dat"], { cwd: root });
    execFileSync("git", ["commit", "--quiet", "-m", "second"], { cwd: root });
    const state = join(root, "state.json");
    const packet = join(root, ".claude", "reviews", "packet.json");
    writeReviewPacketTaskGraph(state, { file_list: ["data.dat"], files_modified: ["data.dat"] });

    const run = spawnSync("bun", [
      CLI, "helper", "review-packet", "create", "--task", "T1", "--output", ".claude/reviews/packet.json",
    ], { cwd: root, encoding: "utf8", env: { ...admittedEnv(), LOOM_STATE_PATH: state } });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("no task start_sha or remote default branch");
    expect(existsSync(packet)).toBe(false);
  });

  it("does not treat origin/main existence as remote default-branch authority", () => {
    const root = canonicalTempDir("loom-review-packet-unproven-main-");
    cleanup.push(root);
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["config", "user.email", "loom@example.invalid"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Loom Test"], { cwd: root });
    writeFileSync(join(root, "data.dat"), "content\n");
    execFileSync("git", ["add", "data.dat"], { cwd: root });
    execFileSync("git", ["commit", "--quiet", "-m", "baseline"], { cwd: root });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    execFileSync("git", ["update-ref", "refs/remotes/origin/main", head], { cwd: root });
    const state = join(root, "state.json");
    const packet = join(root, ".claude", "reviews", "packet.json");
    writeReviewPacketTaskGraph(state, { file_list: ["data.dat"], files_modified: ["data.dat"] });

    const run = spawnSync("bun", [
      CLI, "helper", "review-packet", "create", "--task", "T1", "--output", ".claude/reviews/packet.json",
    ], { cwd: root, encoding: "utf8", env: { ...admittedEnv(), LOOM_STATE_PATH: state } });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("no task start_sha or remote default branch");
    expect(existsSync(packet)).toBe(false);
  });

  it("fails review-packet creation on an unexpected git probe error", () => {
    const root = reviewPacketRepository();
    const dir = mkdtempSync(join(root, ".tmp-review-packet-git-failure-test-"));
    cleanup.push(dir);
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf-8" }).trim();
    const state = join(dir, "state.json");
    const packet = join(dir, "packet.json");
    writeReviewPacketTaskGraph(state, {
      start_sha: head,
      file_list: ["engine/src/types.ts"],
      files_modified: ["engine/src/types.ts"],
    });

    const fakeBin = join(dir, "bin");
    mkdirSync(fakeBin);
    writeFakeGit(join(fakeBin, "git"), "ls-files", [
      "echo forced-ls-files-failure >&2",
      "exit 2",
    ]);

    const run = spawnSync("bun", [CLI, "helper", "review-packet", "create", "--task", "T1", "--output", packet], {
      cwd: root,
      encoding: "utf-8",
      env: {
        ...admittedEnv(),
        LOOM_STATE_PATH: state,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      },
    });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("forced-ls-files-failure");
    expect(existsSync(packet)).toBe(false);
  });

  it("rejects git diff status 1 when stdout is not a patch", () => {
    const root = canonicalTempDir("loom-review-packet-no-index-failure-");
    cleanup.push(root);
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["config", "user.email", "loom@example.invalid"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Loom Test"], { cwd: root });
    writeFileSync(join(root, "README.md"), "baseline\n");
    execFileSync("git", ["add", "README.md"], { cwd: root });
    execFileSync("git", ["commit", "--quiet", "-m", "baseline"], { cwd: root });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    execFileSync("git", ["update-ref", "refs/remotes/origin/main", head], { cwd: root });
    execFileSync("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], { cwd: root });
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "untracked.ts"), "export const value = 1;\n");

    const state = join(root, "state.json");
    const packet = join(root, ".claude", "reviews", "packet.json");
    writeReviewPacketTaskGraph(state, {
      start_sha: head,
      file_list: ["src/untracked.ts"],
      files_modified: ["src/untracked.ts"],
    });
    const fakeBin = join(root, "bin");
    mkdirSync(fakeBin);
    writeFakeGit(join(fakeBin, "git"), "diff", [
      "for arg in \"$@\"; do",
      "  if [ \"$arg\" = \"--no-index\" ]; then",
      "    echo forced-no-index-access-failure >&2",
      "    exit 1",
      "  fi",
      "done",
    ]);

    const run = spawnSync("bun", [
      CLI, "helper", "review-packet", "create", "--task", "T1", "--output", ".claude/reviews/packet.json",
    ], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...admittedEnv(),
        LOOM_STATE_PATH: state,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      },
    });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("returned status 1 without a valid patch");
    expect(run.stderr).toContain("forced-no-index-access-failure");
    expect(existsSync(packet)).toBe(false);
  });

  it("rejects external task paths instead of reading them into a review packet", () => {
    const root = reviewPacketRepository();
    const dir = mkdtempSync(join(root, ".tmp-review-packet-outside-test-"));
    const outside = canonicalTempDir("loom-review-packet-outside-");
    cleanup.push(dir, outside);
    const state = join(dir, "state.json");
    const packet = join(dir, "packet.json");
    const external = join(outside, "secret.ts");
    writeFileSync(external, "secret\n");
    writeReviewPacketTaskGraph(state, {
      start_sha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf-8" }).trim(),
      file_list: ["engine/src/types.ts"],
      files_modified: [external],
    });

    const run = spawnSync("bun", [CLI, "helper", "review-packet", "create", "--task", "T1", "--output", packet], {
      cwd: root, encoding: "utf-8", env: { ...admittedEnv(), LOOM_STATE_PATH: state },
    });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("must identify a file inside the repository");
    expect(existsSync(packet)).toBe(false);
  });

  it("rejects a review-packet output path with a symlinked parent", () => {
    const root = reviewPacketRepository();
    const dir = mkdtempSync(join(root, ".tmp-review-packet-symlink-test-"));
    const outside = canonicalTempDir("loom-review-packet-output-");
    cleanup.push(dir, outside);
    const state = join(dir, "state.json");
    const linked = join(dir, "linked-output");
    symlinkSync(outside, linked);
    writeReviewPacketTaskGraph(state, {
      start_sha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf-8" }).trim(),
      file_list: ["engine/src/types.ts"],
      files_modified: ["engine/src/types.ts"],
    });

    const run = spawnSync("bun", [CLI, "helper", "review-packet", "create", "--task", "T1", "--output", join(linked, "packet.json")], {
      cwd: root, encoding: "utf-8", env: { ...admittedEnv(), LOOM_STATE_PATH: state },
    });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("must not traverse a symlink");
    expect(existsSync(join(outside, "packet.json"))).toBe(false);
  });
});
