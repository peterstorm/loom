/**
 * A Contract Revision of a lifecycle's types end to end (ADR-0222): the
 * revision and status print a start input, that input starts a review whose
 * packet holds the new types beside the plan's table, and its record settles
 * the revision until the types change again.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { taskGraphPath } from "../../../../src/config";
import type { AcceptanceContract } from "../../../../src/core/acceptance-contract";
import { LIFECYCLE_TEXT_BUDGET_UNITS } from "../../../../src/core/contract-lifecycles";
import { CONTRACT_REVIEW_LENS_SECTION, CONTRACT_REVIEWERS } from "../../../../src/core/contract-review";
import { STANDALONE_FROZEN_SOURCE_SECTION } from "../../../../src/core/standalone-frozen-source";
import { unifiedDiff } from "../../../../src/core/unified-diff";
import { observeOwedContractReviews, prepareContractReviewStart, startPreparedContractReview } from "../../../../src/handlers/helpers/programs";
import { parseRegistration, parseStandaloneStartInput, type ContractReviewStartInput, type FixReviewStartInput } from "../../../../src/handlers/helpers/programs/registration";
import type { FreshReview } from "../../../../src/handlers/helpers/programs/standalone";
import { currentOrchestrationStatus } from "../../../../src/handlers/helpers/orchestration";
import { createReviseContractHandler } from "../../../../src/handlers/helpers/revise-contract";
import { createRunDirectory } from "../../../../src/orchestration/run-directory-handle";
import { StateManager } from "../../../../src/state-manager";
import type { TaskGraph } from "../../../../src/types";
import { spawnGit, type GitSpawn } from "../../../../src/utils/git-execution-policy";
import { contentDigest, digest } from "../../../fixtures/acceptance-fixtures";
import { canonicalTempDir } from "../../../fixtures/canonical-temp-dir";
import { reviewContractTo, rolesStartedBy } from "../../../fixtures/contract-review-run";
import { contract, contractRevision, frozenPaths, stateFileJson, surface } from "../../../fixtures/contract-status-fixtures";
import { DELIVERY_BLOCK, DELIVERY_PLAN, DELIVERY_TYPES, LOSSY_DELIVERY_TYPES } from "../../../fixtures/delivery-lifecycle";
import { committedRepository, gitResult, write } from "../../../fixtures/git-repository";
import { value } from "../../../fixtures/parse-result";
import { disposeFixturePiSessions, withFixturePiSession as inDirectory } from "../../../fixtures/pi-session";
import { completedWaveGateFixture, satisfiedProof, taskFixture } from "../../../fixtures/task-lifecycle";

const DELIVERY = surface("delivery");
const FILES = [DELIVERY.types, DELIVERY.acceptance] as const;
const PLAN = "docs/plan.md";
const TESTS = "it('AS-001: a failed send is retried', () => {});\n";
const REVISED_TESTS = "it('AS-001: a failed send is retried', () => { expect(1).toBe(1); });\n";
const INPUT = JSON.stringify({ kind: "contract", files: FILES, dryRun: false });

const FROZEN: AcceptanceContract = contract({
  id: "CT-1", surface: DELIVERY, anchors: ["AS-001"],
  freeze: {
    state: "frozen", wave: 1, roster: [{ file: DELIVERY.acceptance, name: "AS-001: a failed send is retried", anchors: ["AS-001"] }],
    paths: [{ path: DELIVERY.types, sha256: contentDigest(DELIVERY_TYPES) }, { path: DELIVERY.acceptance, sha256: contentDigest(TESTS) }],
  },
});

const roots: string[] = [];
const ledgerBefore = process.env.LOOM_BRANCH_REVIEW_DIR;
beforeEach(() => { vi.restoreAllMocks(); });
afterEach(() => {
  vi.restoreAllMocks();
  if (ledgerBefore === undefined) delete process.env.LOOM_BRANCH_REVIEW_DIR;
  else process.env.LOOM_BRANCH_REVIEW_DIR = ledgerBefore;
  disposeFixturePiSessions();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const REFERENCE: FixReviewStartInput["since"][number] = { locator: "/runs/earlier", runId: "earlier", resultDigest: digest("d") };

const statePathOf = (root: string) => inDirectory(root, async () => resolve(root, taskGraphPath()));

/** Wave 1 froze CT-1 and is complete; Wave 2's claimant is pending. The plan is `plan`, or not recorded when null. */
async function project(plan: string | null = DELIVERY_PLAN, fields: Partial<TaskGraph> = {}): Promise<string> {
  const root = canonicalTempDir("loom-revised-review-");
  roots.push(root);
  process.env.LOOM_BRANCH_REVIEW_DIR = join(root, "ledger");
  mkdirSync(join(root, "runs"), { recursive: true });
  committedRepository(root, { [DELIVERY.types]: DELIVERY_TYPES, [DELIVERY.acceptance]: TESTS, ...(plan === null ? {} : { [PLAN]: plan }) });
  const writer = taskFixture({
    id: "T1", description: "T1", agent: "code-implementer-agent", wave: 1, depends_on: [], file_list: [...FILES], spec_anchors: [], spec_contributions: ["AS-001"],
    status: "completed", proof: satisfiedProof(FILES), review_status: "passed",
  });
  const claimant = taskFixture({
    id: "T2", description: "T2", agent: "code-implementer-agent", wave: 2, depends_on: ["T1"], file_list: ["src/delivery.ts"], spec_anchors: ["AS-001"], spec_contributions: [],
  });
  const graph: Record<string, unknown> = JSON.parse(stateFileJson([writer, claimant], [FROZEN]));
  const path = await statePathOf(root);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({
    ...graph, current_wave: 2, wave_gate_history: [completedWaveGateFixture({ runId: "run.wave-1", wave: 1 })], ...(plan === null ? {} : { plan_file: PLAN }), ...fields,
  }));
  return root;
}

const revise = createReviseContractHandler(undefined, async () => ({ collection: { kind: "loads" }, leftover: null }));
const ARGS = ["--contract", "CT-1", "--reason", "a queued delivery has no attempt"];

/** What `revise-contract` prints for `args`. */
async function printedBy(root: string, args: readonly string[]): Promise<string> {
  const spy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    const result = await inDirectory(root, () => revise("", [...args]));
    expect(result.kind, result.kind === "error" ? result.message : "").toBe("passthrough");
    return spy.mock.calls.map(([text]) => String(text)).join("");
  } finally {
    spy.mockRestore();
  }
}

/** Edit the types, and the tests when given, and record the edit. */
async function edited(root: string, types: string, tests?: string): Promise<string> {
  write(root, DELIVERY.types, types);
  if (tests !== undefined) write(root, DELIVERY.acceptance, tests);
  return printedBy(root, ARGS);
}

/** The arguments that apply a patch from the frozen types to the lossy ones, kept outside the repository. */
function applying(from: string, to: string): readonly string[] {
  const scratch = canonicalTempDir("loom-revised-review-patch-");
  roots.push(scratch);
  writeFileSync(join(scratch, "fix.patch"), unifiedDiff(DELIVERY.types, from, to));
  return [...ARGS, "--apply", join(scratch, "fix.patch")];
}

const owed = (root: string, spawn?: GitSpawn) => inDirectory(root, async () => {
  const state = StateManager.fromPath(taskGraphPath());
  if (state === null) throw new Error("fixture State File");
  return observeOwedContractReviews(state.load(), resolve(root, taskGraphPath()), spawn);
});

/** The path of the one record in the ledger. */
const ledgerRecord = (root: string): string => join(root, gitResult(root, ["ls-files", "--others", "ledger"]).stdout.trim());

const statusLines = (root: string) => inDirectory(root, async () => {
  const status: { next: { reasons: { kind: string; message: string; taskId?: string }[] } } =
    JSON.parse(await currentOrchestrationStatus(["--json"], resolve(root, taskGraphPath())));
  return status.next.reasons.filter(({ kind }) => kind === "contract-review-owed");
});

/** The start input a printed line ends in, as an operator copies it. */
function inputIn(text: string): string {
  const line = text.split("\n").find((candidate) => candidate.includes("run a standalone-review with input "));
  return line?.split("with input ")[1] ?? "";
}

const START = value(parseStandaloneStartInput(JSON.parse(INPUT))) as ContractReviewStartInput;

/** Review the revised contract, and give the text of one packet section. */
async function reviewed(root: string, run: string) {
  const { handle, requests } = await reviewContractTo(root, run, START);
  return (label: string): readonly string[] => requests.map(({ authority }) =>
    Buffer.from(value(handle.readContext(authority.contextDigest)).fixedContext.find((section) => section.label === label)?.bytes ?? []).toString("utf8"));
}

/** Review the revised contract, and give what its start said on stderr about the lifecycles. */
async function startReports(root: string, run: string): Promise<readonly unknown[]> {
  const spy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    await reviewed(root, run);
    return spy.mock.calls.map(([text]) => String(text)).filter((text) => text.includes("lifecycles-unread")).map((text): unknown => JSON.parse(text));
  } finally {
    spy.mockRestore();
  }
}

describe("a Contract Revision of a lifecycle's types", () => {
  it.each([
    ["edited by the operator", (root: string) => edited(root, LOSSY_DELIVERY_TYPES)],
    ["applied from a patch", (root: string) => printedBy(root, applying(DELIVERY_TYPES, LOSSY_DELIVERY_TYPES))],
  ])("%s prints the input that starts its review", async (_how, change) => {
    const root = await project();
    const printed = await change(root);
    expect(printed).toContain("Contract Revision 1 changed CT-1's types file. The plan declares LC-1, and no contract review has compared the changed types with them.");
    expect(inputIn(printed)).toBe(INPUT);
    expect(await rolesStartedBy(root, "printed", inputIn(printed))).toEqual([...CONTRACT_REVIEWERS]);
  });

  it("prints it again when the recorded patch is repeated, until the review is on record", async () => {
    const root = await project();
    const args = applying(DELIVERY_TYPES, LOSSY_DELIVERY_TYPES);
    await printedBy(root, args);
    const repeated = await printedBy(root, args);
    expect(repeated).toContain("Nothing is written.");
    expect(inputIn(repeated)).toBe(INPUT);
    await reviewed(root, "revised-1");
    expect(inputIn(await printedBy(root, args))).toBe("");
  });

  it("is what status asks for until a review read the types, and again once they change", async () => {
    const root = await project();
    expect(await statusLines(root)).toEqual([]);
    await edited(root, LOSSY_DELIVERY_TYPES);
    const lines = await statusLines(root);
    expect(lines).toMatchObject([{ taskId: "T1" }]);
    expect(inputIn(lines[0]?.message ?? "")).toBe(INPUT);

    await reviewed(root, "revised-1");
    expect(await statusLines(root)).toEqual([]);
    expect(await edited(root, LOSSY_DELIVERY_TYPES, REVISED_TESTS)).not.toContain("standalone-review");
    expect(await statusLines(root)).toEqual([]);

    expect(inputIn(await edited(root, `${LOSSY_DELIVERY_TYPES}// again\n`))).toBe(INPUT);
    expect(await statusLines(root)).toMatchObject([{ message: expect.stringContaining("Contract Revision 3") }]);
    await reviewed(root, "revised-2");
    expect(await statusLines(root)).toEqual([]);
    expect(await edited(root, LOSSY_DELIVERY_TYPES)).not.toContain("standalone-review");
  });

  it("shows both reviewers the types that dropped the attempt beside the table that returns to them", async () => {
    const root = await project();
    await edited(root, LOSSY_DELIVERY_TYPES);
    const section = await reviewed(root, "revised-1");
    for (const lens of section(CONTRACT_REVIEW_LENS_SECTION)) {
      expect(lens).toContain(DELIVERY_BLOCK);
      expect(lens).toContain("| BackoffExpired | Paused | Queued |");
      expect(lens).toContain("Does the target state carry what later transitions need?");
      expect(lens).toContain("a queued delivery has no attempt");
    }
    for (const source of section(STANDALONE_FROZEN_SOURCE_SECTION)) {
      expect(source).toContain(JSON.stringify(LOSSY_DELIVERY_TYPES).slice(1, -1));
    }
  });

  it("owes nothing for the tests alone, for a plan without lifecycles, or without a plan", async () => {
    const root = await project();
    expect(await edited(root, DELIVERY_TYPES, REVISED_TESTS)).not.toContain("standalone-review");
    expect(await owed(root)).toEqual([]);
    for (const plan of ["# Plan\n\n## Contracts\n", null]) {
      const plain = await project(plan);
      expect(await edited(plain, LOSSY_DELIVERY_TYPES)).not.toContain("standalone-review");
      expect(await owed(plain)).toEqual([]);
      for (const lens of (await reviewed(plain, "plain-1"))(CONTRACT_REVIEW_LENS_SECTION)) expect(lens).not.toContain("lifecycle");
    }
  });

  it("reads the plan the architecture phase recorded when no plan_file is", async () => {
    const root = await project(DELIVERY_PLAN, { plan_file: null, phase_artifacts: { architecture: PLAN } });
    await edited(root, LOSSY_DELIVERY_TYPES);
    expect(await owed(root)).toMatchObject([{ standing: { kind: "unreviewed", lifecycles: ["LC-1"] } }]);
  });

  it("records the revision and says it cannot tell when the plan cannot be read, and the review starts all the same", async () => {
    const root = await project();
    rmSync(join(root, PLAN));
    const printed = await edited(root, LOSSY_DELIVERY_TYPES);
    expect(printed).toContain("CT-1 revision 1 recorded");
    expect(printed).toMatch(/Loom cannot tell .*docs\/plan\.md.*ENOENT/);
    expect(await statusLines(root)).toMatchObject([{ message: expect.stringMatching(/Loom cannot tell .*ENOENT/) }]);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    for (const lens of (await reviewed(root, "revised-1"))(CONTRACT_REVIEW_LENS_SECTION)) expect(lens).toMatch(/could not be read \(.*ENOENT/);
  });

  it("is not settled by a review that could not show the lifecycles, whose start says so, but by the next one that does", async () => {
    const root = await project();
    await edited(root, LOSSY_DELIVERY_TYPES);
    write(root, PLAN, DELIVERY_PLAN.replace("## Lifecycles", "## Lifecycle"));
    const unread = /near-miss section heading '## Lifecycle'/;
    expect(await startReports(root, "revised-1")).toEqual([
      { kind: "contract-review-lifecycles-unread", runId: "revised-1", reason: expect.stringMatching(unread), review: expect.stringContaining("start another") },
    ]);
    expect(await owed(root)).toMatchObject([{ standing: { kind: "unknown", reason: expect.stringMatching(unread) } }]);
    write(root, PLAN, DELIVERY_PLAN);
    expect(await owed(root)).toMatchObject([{ standing: { kind: "unreviewed", lifecycles: ["LC-1"] } }]);
    expect(await startReports(root, "revised-2")).toEqual([]);
    expect(await owed(root)).toEqual([]);
  });

  it("is not settled by a review made while the plan declared no lifecycle, or by a record that names no plan", async () => {
    const root = await project("# Plan\n\n## Contracts\n");
    await edited(root, LOSSY_DELIVERY_TYPES);
    expect(await startReports(root, "revised-1")).toEqual([]);
    write(root, PLAN, DELIVERY_PLAN);
    expect(await owed(root)).toMatchObject([{ standing: { kind: "unreviewed" } }]);

    const older = await project();
    await edited(older, LOSSY_DELIVERY_TYPES);
    await reviewed(older, "revised-1");
    const record = ledgerRecord(older);
    const text = readFileSync(record, "utf8");
    writeFileSync(record, text.replace(/,\s*"lifecyclePlan":\s*"[0-9a-f]{64}"/, ""));
    expect(readFileSync(record, "utf8")).not.toBe(text);
    expect(await owed(older)).toMatchObject([{ standing: { kind: "unreviewed" } }]);
  });

  it("says that the lifecycles are unread only of a review that started", async () => {
    const root = await project();
    rmSync(join(root, PLAN));
    await edited(root, LOSSY_DELIVERY_TYPES);
    const handle = value(createRunDirectory(join(root, "runs"), "revised-1"));
    const spy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const start = (input: ContractReviewStartInput) => inDirectory(root, async () => {
      const prepared = value(prepareContractReviewStart(input));
      return { prepared, started: await startPreparedContractReview(handle, prepared) };
    });
    expect((await start(START)).started.ok).toBe(true);
    expect(spy.mock.calls).toHaveLength(1);
    const again = await start({ ...START, dryRun: true });
    expect(again).toMatchObject({ prepared: { unread: expect.stringContaining(PLAN) }, started: { ok: false } });
    expect(spy.mock.calls).toHaveLength(1);
  });

  it("prepares a lens that names the plan it shows, and none when it shows no lifecycle", async () => {
    const root = await project();
    await edited(root, LOSSY_DELIVERY_TYPES);
    const prepared = () => inDirectory(root, async () => value(prepareContractReviewStart(START)));
    expect(await prepared()).toMatchObject({ lens: { lifecyclePlan: contentDigest(DELIVERY_PLAN) }, unread: null });
    write(root, PLAN, "# Plan\n\n## Contracts\n");
    expect(await prepared()).toMatchObject({ unread: null });
    expect((await prepared()).lens).not.toHaveProperty("lifecyclePlan");
    rmSync(join(root, PLAN));
    expect(await prepared()).toMatchObject({ unread: expect.stringContaining("ENOENT") });
    expect((await prepared()).lens).not.toHaveProperty("lifecyclePlan");
  });

  it("has no way to start another review that names a plan, or to name one without the lens that shows it", () => {
    const lifecyclePlan = contentDigest(DELIVERY_PLAN);
    const shown = { label: "a lens", text: "a plan", lifecyclePlan };
    const branch = { kind: "types", files: null, dryRun: false } as const;
    const contractReview: FreshReview = { input: START, lens: shown };
    // @ts-expect-error a branch review has no lens to name a plan in
    const branchReview: FreshReview = { input: branch, lens: shown };
    // @ts-expect-error a Fix Review's lens shows criticals, not a plan
    const fixReview: FreshReview = { input: { ...branch, kind: "fix", since: [REFERENCE] }, lens: shown };
    // @ts-expect-error the digest belongs to the lens
    const beside: FreshReview = { input: START, lens: { label: "a lens", text: "no plan" }, lifecyclePlan };
    expect([contractReview, branchReview, fixReview, beside]).toHaveLength(4);
  });

  it("registers the digest of the plan it showed, which only a contract review may carry", async () => {
    const root = await project();
    await edited(root, LOSSY_DELIVERY_TYPES);
    const { handle } = await reviewContractTo(root, "revised-1", START);
    const stored = value(handle.readProgramRegistration()) as Readonly<Record<string, unknown>>;
    expect(parseRegistration(stored)).toMatchObject({ ok: true, value: { lifecyclePlan: contentDigest(DELIVERY_PLAN) } });
    const { readCoverage, ...uncovered } = stored;
    expect(readCoverage).toBeDefined();
    expect(parseRegistration(uncovered)).toMatchObject({ ok: true, value: { lifecyclePlan: contentDigest(DELIVERY_PLAN) } });
    const message = "a standalone-review registration's lifecyclePlan is the digest of the plan a contract review showed";
    for (const forged of [{ ...stored, lifecyclePlan: PLAN }, { ...stored, lifecyclePlan: null }, { ...stored, input: { ...START, kind: "types" } }]) {
      expect(parseRegistration(forged)).toEqual({ ok: false, message });
    }
  });

  it("records the revision and says it cannot tell when the ledger cannot be read", async () => {
    const root = await project();
    await edited(root, LOSSY_DELIVERY_TYPES);
    await reviewed(root, "revised-1");
    const record = ledgerRecord(root);
    writeFileSync(record, readFileSync(record, "utf8").slice(1));
    expect(await edited(root, `${LOSSY_DELIVERY_TYPES}// again\n`)).toMatch(/CT-1 revision 2 recorded[^]*Loom cannot tell .*is not JSON/);
    expect(await owed(root)).toMatchObject([{ standing: { kind: "unknown", reason: expect.stringContaining("is not JSON") } }]);
  });

  it("freezes the plan it read into the packet, and says that it differs from the one its design review accepted", async () => {
    const accepted = { status: "accepted", planSha256: digest("b"), runId: "run-1", resultDigest: digest("c") } as unknown as TaskGraph["plan_design_review"];
    const root = await project(DELIVERY_PLAN, { plan_design_review: accepted });
    await edited(root, LOSSY_DELIVERY_TYPES);
    const section = await reviewed(root, "revised-1");
    write(root, PLAN, "# Rewritten\n");
    for (const lens of section(CONTRACT_REVIEW_LENS_SECTION)) {
      expect(lens).toContain(`\`${PLAN}\` (sha256:${contentDigest(DELIVERY_PLAN)})`);
      expect(lens).toContain(`changed after its design review accepted sha256:${digest("b")}`);
      expect(lens).toContain(DELIVERY_BLOCK);
    }
  });

  it("still starts when the lifecycles are too long to show, and says where to read them", async () => {
    const root = await project(DELIVERY_PLAN.replace("## Contracts", `${"x".repeat(LIFECYCLE_TEXT_BUDGET_UNITS)}\n\n## Contracts`));
    expect(inputIn(await edited(root, LOSSY_DELIVERY_TYPES))).toBe(INPUT);
    for (const lens of (await reviewed(root, "revised-1"))(CONTRACT_REVIEW_LENS_SECTION)) {
      expect(lens).toContain("are not shown here");
      expect(lens).not.toContain("xxxx");
    }
    expect(await owed(root)).toEqual([]);
  });

  it("asks nothing of Git, the plan or the ledger while no types file is revised", async () => {
    const root = await project();
    let asked = 0;
    expect(await owed(root, (args, run) => { asked += 1; return spawnGit(args, run); })).toEqual([]);
    expect(asked).toBe(0);
  });

  it("reads the plan of the TaskGraph's project, whatever directory asks", async () => {
    const root = await project();
    await edited(root, LOSSY_DELIVERY_TYPES);
    const path = await statePathOf(root);
    expect(observeOwedContractReviews(new StateManager(path).load(), path)).toMatchObject([{ standing: { kind: "unreviewed", lifecycles: ["LC-1"] } }]);
  });

  it("prints the revised contract's own review, and leaves another revised contract's to status", async () => {
    const root = await project();
    const refund = surface("refund");
    const path = await statePathOf(root);
    const stored = new StateManager(path).load();
    const [types, acceptance] = frozenPaths(refund, "a");
    const other = contract({
      id: "CT-2", contractTask: "T3", surface: refund, anchors: ["AS-002"], freeze: { state: "revised", paths: [types, acceptance] }, revisions: [contractRevision(refund, 1)],
    });
    const files = [refund.types, refund.acceptance];
    const writer = taskFixture({
      id: "T3", description: "T3", agent: "code-implementer-agent", wave: 1, depends_on: [], file_list: files, spec_anchors: [], spec_contributions: ["AS-002"],
      status: "completed", proof: satisfiedProof(files), review_status: "passed",
    });
    const claimant = taskFixture({
      id: "T4", description: "T4", agent: "code-implementer-agent", wave: 2, depends_on: ["T3"], file_list: ["src/refund.ts"], spec_anchors: ["AS-002"], spec_contributions: [],
    });
    writeFileSync(path, JSON.stringify({ ...stored, tasks: [...stored.tasks, writer, claimant], acceptance_contracts: [FROZEN, other] }));
    write(root, refund.types, "export type Refund = never;\n");
    write(root, refund.acceptance, "it('AS-002: a refund is paid', () => {});\n");

    const printed = await edited(root, LOSSY_DELIVERY_TYPES);
    expect(printed.match(/standalone-review/g)).toHaveLength(1);
    expect(inputIn(printed)).toBe(INPUT);
    expect((await owed(root)).map((each) => each.contract.id)).toEqual(["CT-1", "CT-2"]);
  });

  it("is told beside a contract still to be frozen, over one reading of the project", async () => {
    const root = await project();
    await edited(root, LOSSY_DELIVERY_TYPES);
    const path = await statePathOf(root);
    const revisedOnly = new StateManager(path).load();
    const refund = surface("refund");
    const writer = taskFixture({
      id: "T3", description: "T3", agent: "code-implementer-agent", wave: 2, depends_on: [], file_list: [refund.types, refund.acceptance], spec_anchors: [], spec_contributions: [],
      status: "implemented",
    });
    const both: TaskGraph = {
      ...revisedOnly, tasks: [...revisedOnly.tasks, writer],
      acceptance_contracts: [...revisedOnly.acceptance_contracts ?? [], contract({ id: "CT-2", contractTask: "T3", surface: refund, anchors: ["AS-002"], freeze: { state: "awaiting-red" } })],
    };
    const observed = (graph: TaskGraph) => {
      const asked: string[] = [];
      const reviews = observeOwedContractReviews(graph, path, (args, run) => { asked.push(args.join(" ")); return spawnGit(args, run); });
      return { reviews: reviews.map(({ kind, contract: { id } }) => [kind, id]), asked };
    };
    expect(observed(both)).toEqual({ reviews: [["written", "CT-2"], ["revised", "CT-1"]], asked: observed(revisedOnly).asked });
  });

  it("says once why it cannot tell when Git cannot name the project", async () => {
    const root = await project();
    await edited(root, LOSSY_DELIVERY_TYPES);
    const [stdout, stderr] = [Buffer.alloc(0), Buffer.alloc(0)];
    const [line] = await owed(root, () => ({ kind: "timed-out", timeoutMs: 5, signal: null, stdout, stderr }));
    expect(line?.standing).toMatchObject({ kind: "unknown", reason: expect.stringMatching(/^the project of the TaskGraph (?!.*the project of the TaskGraph)/) });
  });
});
