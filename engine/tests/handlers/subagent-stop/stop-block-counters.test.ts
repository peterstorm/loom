/** The block counters' file adapter: what each file content counts as, and what a write or a clear leaves. */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { STOP_CHECK_NAMES } from "../../../src/core/affected-stop-check-types";
import {
  clearAgentBlocks,
  FILE_BLOCK_COUNTERS,
  FILE_PHASE_END_BLOCK_COUNTER,
  NO_BLOCKS_ISSUED,
  selfHeldBlockCounters,
} from "../../../src/handlers/subagent-stop/stop-block-counters";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";

const AGENT = "session.agent-1";
const savedDirectory = process.env.LOOM_SUBAGENT_DIR;
let root: string;

beforeEach(() => {
  root = canonicalTempDir("loom-block-counters-");
  // Not created yet: the first record makes it, parents included.
  process.env.LOOM_SUBAGENT_DIR = join(root, "runtime", "subagents");
});
afterEach(() => {
  if (savedDirectory === undefined) delete process.env.LOOM_SUBAGENT_DIR;
  else process.env.LOOM_SUBAGENT_DIR = savedDirectory;
  rmSync(root, { recursive: true, force: true });
});

const counterFile = (name = `${AGENT}.phase-end-stop-check.json`): string => join(root, "runtime", "subagents", name);

function plant(content: string): void {
  mkdirSync(dirname(counterFile()), { recursive: true });
  writeFileSync(counterFile(), content);
}

describe("the count a phase-end counter file holds", () => {
  it("is none issued while no file was written", () => {
    expect(FILE_PHASE_END_BLOCK_COUNTER.issued(AGENT)).toEqual(NO_BLOCKS_ISSUED);
  });

  it.each([0, 2])("is the %d it was written with", (blocks) => {
    plant(JSON.stringify({ blocks }));
    expect(FILE_PHASE_END_BLOCK_COUNTER.issued(AGENT)).toEqual({ kind: "count", blocks });
  });

  // A count read as fewer than were issued would hold an agent open without end.
  it.each(["null", "7", "[]", "{}", '{"blocks":-1}', '{"blocks":1.5}', '{"blocks":"3"}', '{"blocks":null}'])(
    "is unreadable for %s, never a number",
    (content) => {
      plant(content);
      expect(FILE_PHASE_END_BLOCK_COUNTER.issued(AGENT)).toEqual({
        kind: "unreadable", reason: `${counterFile()} carries no non-negative integer "blocks"`,
      });
    },
  );

  it("is unreadable, naming the parse error, for a file that is not JSON", () => {
    plant("{broken");
    expect(FILE_PHASE_END_BLOCK_COUNTER.issued(AGENT)).toEqual({
      kind: "unreadable", reason: expect.stringContaining(`${counterFile()} is not JSON: `),
    });
  });

  it("is unreadable, naming the read error, when something other than a file is there", () => {
    mkdirSync(counterFile(), { recursive: true });
    expect(FILE_PHASE_END_BLOCK_COUNTER.issued(AGENT)).toEqual({
      kind: "unreadable", reason: expect.stringMatching(/phase-end-stop-check\.json: EISDIR/u),
    });
  });
});

describe("the counters of a process that holds its own agent (ADR-0216)", () => {
  const counters = () => selfHeldBlockCounters();

  it("count in the files of the stop, for each check and the phase end apart", () => {
    const { checks, phaseEnd } = counters();
    expect(checks.issued("affected", AGENT)).toEqual(NO_BLOCKS_ISSUED);
    checks.record("affected", AGENT, 1);
    phaseEnd.record(AGENT, 2);
    expect(checks.issued("affected", AGENT)).toEqual({ kind: "count", blocks: 1 });
    expect(checks.issued("lint", AGENT)).toEqual(NO_BLOCKS_ISSUED);
    expect(phaseEnd.issued(AGENT)).toEqual({ kind: "count", blocks: 2 });
    expect(FILE_BLOCK_COUNTERS.issued("affected", AGENT)).toEqual({ kind: "count", blocks: 1 });
    expect(FILE_PHASE_END_BLOCK_COUNTER.issued(AGENT)).toEqual({ kind: "count", blocks: 2 });
  });

  it.each<[string, (path: string) => void]>([
    ["gone", (path) => rmSync(path)],
    ["set back", (path) => writeFileSync(path, JSON.stringify({ blocks: 1 }))],
  ])("read a count that is %s as unreadable, never as fewer blocks", (_label, lose) => {
    const { checks, phaseEnd } = counters();
    checks.record("affected", AGENT, 2);
    phaseEnd.record(AGENT, 2);
    lose(counterFile(`${AGENT}.affected-stop-check.json`));
    lose(counterFile());
    const lost = { kind: "unreadable", reason: expect.stringMatching(/^the count was lost: it reads [01] and this process counted 2$/) };
    expect(checks.issued("affected", AGENT)).toEqual(lost);
    expect(phaseEnd.issued(AGENT)).toEqual(lost);
  });

  it("never forget: a stop that proceeds clears nothing", () => {
    const { checks, phaseEnd } = counters();
    checks.record("affected", AGENT, 1);
    phaseEnd.record(AGENT, 1);
    checks.clear("affected", AGENT);
    phaseEnd.clear(AGENT);
    expect(checks.issued("affected", AGENT)).toEqual({ kind: "count", blocks: 1 });
    expect(phaseEnd.issued(AGENT)).toEqual({ kind: "count", blocks: 1 });
  });

  it("are cleared for the ended agent by whoever settles it, each fault named", () => {
    for (const check of STOP_CHECK_NAMES) FILE_BLOCK_COUNTERS.record(check, AGENT, 1);
    FILE_PHASE_END_BLOCK_COUNTER.record(AGENT, 1);
    FILE_PHASE_END_BLOCK_COUNTER.record("other", 1);
    expect(clearAgentBlocks(AGENT)).toEqual([]);
    expect(STOP_CHECK_NAMES.map((check) => FILE_BLOCK_COUNTERS.issued(check, AGENT))).toEqual(STOP_CHECK_NAMES.map(() => NO_BLOCKS_ISSUED));
    expect(FILE_PHASE_END_BLOCK_COUNTER.issued(AGENT)).toEqual(NO_BLOCKS_ISSUED);
    expect(FILE_PHASE_END_BLOCK_COUNTER.issued("other")).toEqual({ kind: "count", blocks: 1 });
    mkdirSync(counterFile(), { recursive: true });
    expect(clearAgentBlocks(AGENT)).toEqual([expect.stringContaining("phase-end-stop-check.json")]);
  });
});

describe("recording and clearing a count", () => {
  it("creates the runtime directory, and the latest record is what is read back", () => {
    FILE_PHASE_END_BLOCK_COUNTER.record(AGENT, 1);
    FILE_PHASE_END_BLOCK_COUNTER.record(AGENT, 2);
    expect(JSON.parse(readFileSync(counterFile(), "utf8"))).toEqual({ blocks: 2 });
    expect(FILE_PHASE_END_BLOCK_COUNTER.issued(AGENT)).toEqual({ kind: "count", blocks: 2 });
  });

  it("clears a count, and an agent that was never blocked has nothing to clear", () => {
    FILE_PHASE_END_BLOCK_COUNTER.record(AGENT, 1);
    FILE_PHASE_END_BLOCK_COUNTER.clear(AGENT);
    expect(existsSync(counterFile())).toBe(false);
    expect(() => FILE_PHASE_END_BLOCK_COUNTER.clear(AGENT)).not.toThrow();
  });

  it("keeps each counter of one agent apart, in a file name no agent key can leave the directory by", () => {
    FILE_BLOCK_COUNTERS.record("acceptance", "../s/a", 1);
    FILE_PHASE_END_BLOCK_COUNTER.record("../s/a", 3);
    expect(existsSync(counterFile(".._s_a.acceptance-stop-check.json"))).toBe(true);
    expect(FILE_BLOCK_COUNTERS.issued("acceptance", "../s/a")).toEqual({ kind: "count", blocks: 1 });
    expect(FILE_PHASE_END_BLOCK_COUNTER.issued("../s/a")).toEqual({ kind: "count", blocks: 3 });
    FILE_BLOCK_COUNTERS.clear("acceptance", "../s/a");
    expect(FILE_PHASE_END_BLOCK_COUNTER.issued("../s/a")).toEqual({ kind: "count", blocks: 3 });
  });
});
