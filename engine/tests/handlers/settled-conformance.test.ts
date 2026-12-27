/**
 * The files completed Waves settled, judged from a real repository against a
 * contract revised since (ADR-0197): the observation, and what
 * `revise-contract` says of it.
 */

import { chmodSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import reviseContract from "../../src/handlers/helpers/revise-contract";
import { settledConformanceProblem } from "../../src/core/settled-claimants";
import { observeSettledConformance } from "../../src/orchestration/settled-conformance-observation";
import type { TaskGraph } from "../../src/types";
import {
  canonicalSkeletonOf, cleanupSkeletonRepos, graphOf, PATHS, recordedSkeletons, seededRecord, sha256, skeletonRepo, TS_CONTRACT, TS_TYPES_TEXT,
  type SkeletonRepo,
} from "../fixtures/skeleton-repo";
import { completedWaveGateFixture, protectedGraphFixture, satisfiedProof, taskFixture } from "../fixtures/task-lifecycle";

afterEach(() => {
  vi.restoreAllMocks();
  cleanupSkeletonRepos();
});

const CONFORMING: Readonly<Record<string, string>> = {
  [PATHS.tsPricing]: `import type { ParseOrderFn, PriceOrderFn } from "./order-contract";

export const priceOrder: PriceOrderFn = (order, quantity) => ({ cents: order.lines.length * quantity });

export const parseOrder: ParseOrderFn = (raw) => ({ id: raw, lines: [] });
`,
  [PATHS.tsQuotes]: 'import type { PriceOrderFn } from "./order-contract";\n\nexport const quote: PriceOrderFn = (_order, quantity) => ({ cents: quantity });\n',
  [PATHS.tsLegacy]: 'import type { PriceOrderFn } from "./order-contract";\n\nexport const quoteOrder: PriceOrderFn = (_order, quantity) => ({ cents: quantity });\n',
  [PATHS.tsHelpers]: 'export type Currency = Readonly<{ code: "EUR" }> | Readonly<{ code: "USD" }>;\n',
  [PATHS.stateView]: 'export const viewed = true;\n',
  [PATHS.orderView]: 'import type { OrderId } from "./order-contract";\n\nexport const viewOf = (id: OrderId): string => id;\n',
};

/** Freezes the `Currency` union that the settled helpers file declares too. */
const TYPES_WITH_CURRENCY = `${TS_TYPES_TEXT}export type Currency = Readonly<{ code: "EUR" }> | Readonly<{ code: "USD" }> | Readonly<{ code: "DKK" }>;\n`;

/** The skeleton fixture with Wave 2 completed over files that conform to CT-1 as it was frozen, but for the skeletons left `untouched`, and Wave 3 current. */
function settledRepo(untouched: readonly string[] = []): SkeletonRepo {
  const repo = skeletonRepo({ skeletons: untouched.map((path) => seededRecord(path, canonicalSkeletonOf(path))) });
  for (const [path, text] of Object.entries(CONFORMING)) repo.write(path, untouched.includes(path) ? canonicalSkeletonOf(path) : text);
  repo.rewriteState((raw) => {
    const graph = protectedGraphFixture(raw);
    const settled = graph.tasks.map((task) => task.wave !== 2 ? task : taskFixture({
      id: task.id, description: task.description, agent: task.agent, wave: 2, depends_on: [...task.depends_on], file_list: [...task.file_list ?? []],
      spec_anchors: [...task.spec_anchors ?? []], spec_contributions: [], status: "completed", proof: satisfiedProof(task.file_list ?? []), review_status: "passed",
    }));
    const next = taskFixture({
      id: "T9", description: "T9", agent: "code-implementer-agent", wave: 3, depends_on: [], file_list: ["src/next.ts"], spec_anchors: [], spec_contributions: [],
    });
    return JSON.parse(JSON.stringify({
      ...graph, tasks: [...settled, next], current_wave: 3,
      wave_gate_history: [...graph.wave_gate_history ?? [], completedWaveGateFixture({ runId: "run.skeleton-wave-2", wave: 2 })],
    }));
  });
  repo.commit("Wave 2 settled");
  return repo;
}

const problemIn = (startPath: string, graph: TaskGraph): string | null => settledConformanceProblem(observeSettledConformance(startPath, graph));

async function revise(repo: SkeletonRepo, types: string): Promise<string> {
  repo.write(TS_CONTRACT.types, types);
  const written: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
  const result = await reviseContract("", ["--contract", "CT-1", "--reason", "a type was missing"]);
  vi.restoreAllMocks();
  expect(result.kind, result.kind === "error" ? result.message : "").toBe("passthrough");
  return written.join("");
}

const HELPERS_LINE = `CT-1: ${PATHS.tsHelpers}:\n  - Currency: shadows frozen ADT`;

describe("settled files under a revised contract", () => {
  it("reads nothing while no contract is revised", () => {
    const repo = settledRepo();
    repo.remove(TS_CONTRACT.types);
    expect(problemIn(repo.root, graphOf(repo))).toBeNull();
    expect(problemIn(`${repo.root}/absent`, graphOf(repo))).toBeNull();
  });

  it("revises a contract settled by a completed Wave, and says which files must change before the next gate", async () => {
    const repo = settledRepo();
    const said = await revise(repo, TYPES_WITH_CURRENCY);
    expect(said).toContain("claimed it in completed Waves, which stay closed");
    expect(said).toContain("The next Wave Gate cannot start yet: code of completed Waves breaks a contract revised since");
    expect(said).toContain(HELPERS_LINE);
    expect(said).toContain(`(settled by T4 in Wave 2): helper orchestration add-task --sealed-file '${PATHS.tsHelpers}'`);
    expect(said).not.toContain(PATHS.tsQuotes);
    const graph = graphOf(repo);
    expect(graph.acceptance_contracts?.find(({ id }) => id === "CT-1")?.freeze.state).toBe("revised");
    expect(graph.tasks.filter(({ wave }) => wave === 2).every(({ status }) => status === "completed")).toBe(true);
  });

  it("asks nothing once the file conforms, whoever changed it", async () => {
    const repo = settledRepo();
    await revise(repo, TYPES_WITH_CURRENCY);
    expect(problemIn(repo.root, graphOf(repo))).toContain(HELPERS_LINE);
    repo.write(PATHS.tsHelpers, 'export type { Currency } from "./order-contract";\n');
    expect(problemIn(repo.root, graphOf(repo))).toBeNull();
  });

  it("reads the repository from any directory in it", async () => {
    const repo = settledRepo();
    await revise(repo, TYPES_WITH_CURRENCY);
    expect(problemIn(`${repo.root}/src/order`, graphOf(repo))).toBe(problemIn(repo.root, graphOf(repo)));
  });

  it("refreshes a skeleton a completed Task left untouched, and judges the refreshed bytes", async () => {
    const repo = settledRepo([PATHS.tsQuotes]);
    const said = await revise(repo, TYPES_WITH_CURRENCY);
    expect(said).toContain(`skeleton refreshed ${PATHS.tsQuotes} from the revised types`);
    expect(recordedSkeletons(repo.rawState()).get(PATHS.tsQuotes)).toMatchObject({ origin: "revision", typesSha256: sha256(TYPES_WITH_CURRENCY), stale: null });
    expect(graphOf(repo).tasks.find(({ id }) => id === "T4")?.status).toBe("completed");
    expect(said).toContain(`CT-1: ${PATHS.tsQuotes}:\n  - quote: still unimplemented`);
  });

  it("records nothing and leaves every skeleton alone once the last Wave has completed", async () => {
    const repo = settledRepo([PATHS.tsQuotes]);
    repo.rewriteState((raw) => {
      const graph = protectedGraphFixture(raw);
      return JSON.parse(JSON.stringify({ ...graph, tasks: graph.tasks.filter(({ wave }) => wave !== 3), current_wave: 2 }));
    });
    repo.write(TS_CONTRACT.types, TYPES_WITH_CURRENCY);
    const before = repo.rawState();
    expect(await reviseContract("", ["--contract", "CT-1", "--reason", "a type was missing"])).toEqual({
      kind: "error", message: expect.stringContaining("Wave 2, the last one, has completed"),
    });
    expect(repo.rawState()).toEqual(before);
    expect(repo.read(PATHS.tsQuotes)).toBe(canonicalSkeletonOf(PATHS.tsQuotes));
  });

  it("says nothing more when every settled file still conforms", async () => {
    const said = await revise(settledRepo(), `${TS_TYPES_TEXT}export type Unrelated = Readonly<{ a: 1 }>;\n`);
    expect(said).toContain("which stay closed");
    expect(said).not.toContain("cannot start yet");
  });

  it("finds every export a deleted settled file was bound to missing", async () => {
    const repo = settledRepo();
    await revise(repo, TYPES_WITH_CURRENCY);
    repo.remove(PATHS.tsQuotes);
    expect(problemIn(repo.root, graphOf(repo))).toContain(`CT-1: ${PATHS.tsQuotes}:\n  - quote: deleted`);
  });

  // Root reads through any file mode.
  it.skipIf(process.getuid?.() === 0)("gives no verdict when a settled file is there but cannot be read", async () => {
    const repo = settledRepo();
    await revise(repo, TYPES_WITH_CURRENCY);
    chmodSync(join(repo.root, PATHS.tsQuotes), 0o000);
    expect(problemIn(repo.root, graphOf(repo))).toMatch(new RegExp(`could not be judged against the revised contracts: .*${PATHS.tsQuotes}.*cannot read it`, "u"));
  });

  it("refuses when the types file or the repository cannot be read, never passing", async () => {
    const repo = settledRepo();
    await revise(repo, TYPES_WITH_CURRENCY);
    const graph = graphOf(repo);
    repo.remove(TS_CONTRACT.types);
    expect(problemIn(repo.root, graph)).toContain("could not be judged against the revised contracts");
    expect(problemIn(`${repo.root}/absent`, graph)).toMatch(/could not be judged against the revised contracts: .*absent/);
  });
});
