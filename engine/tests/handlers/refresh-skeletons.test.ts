/**
 * `helper orchestration refresh-skeletons` (ADR-0138) through a real
 * repository: skeletons an older engine wrote in double quotes, under a
 * contract whose acceptance tests import the types file with single quotes,
 * are rewritten in the running engine's bytes and their records re-stamped;
 * an edited skeleton is never touched; a second run changes nothing; a live
 * Wave Gate run or an active subagent refuses it before any byte is written.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { createRefreshSkeletonsOperation } from "../../src/handlers/helpers/refresh-skeletons";
import { ORCHESTRATION_OPERATIONS } from "../../src/handlers/helpers/orchestration-operations";
import { piRuntimeHandshakeRequired, routeConsumesStdin } from "../../src/handler-routes";
import {
  canonicalSkeletonOf,
  cleanupSkeletonRepos,
  PATHS,
  recordedSkeletons,
  seededRecord,
  sha256,
  skeletonRepo,
  TS_CONTRACT,
  TS_TYPES_TEXT,
  type SkeletonRepo,
} from "../fixtures/skeleton-repo";
import { heldActivity, quiescentActivity } from "../fixtures/subagent-activity";

afterEach(() => {
  vi.restoreAllMocks();
  cleanupSkeletonRepos();
});

const IMPLEMENTED_QUOTES = `import type { PriceOrderFn } from "./order-contract";

export const quote: PriceOrderFn = (order, quantity) => ({ cents: order.lines.length * quantity });
`;

/** The bytes the running engine writes once the acceptance tests import the types file with single quotes. */
const singleQuoted = (text: string): string => text.replaceAll("\"", "'");

/**
 * A Wave whose skeletons an older engine wrote in double quotes (their
 * records name those bytes), after the CT-1 acceptance file moved to single
 * quotes: `untouched` hold the old engine bytes, `edited` hold other bytes.
 */
function olderEngineRepo(untouched: readonly string[], edited: Readonly<Record<string, string>> = {}): SkeletonRepo {
  const paths = [...untouched, ...Object.keys(edited)];
  const repo = skeletonRepo({ skeletons: paths.map((path) => seededRecord(path, canonicalSkeletonOf(path), "contract-stub")) });
  for (const path of untouched) repo.write(path, canonicalSkeletonOf(path));
  for (const [path, text] of Object.entries(edited)) repo.write(path, text);
  const acceptance = repo.read(TS_CONTRACT.acceptance);
  if (acceptance === null) throw new Error("fixture: the CT-1 acceptance file is missing");
  repo.write(TS_CONTRACT.acceptance, singleQuoted(acceptance));
  repo.commit("Wave 2 so far");
  return repo;
}

async function refresh(probe = quiescentActivity): Promise<{ kind: string; message: string; stdout: string }> {
  const written: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    written.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  });
  const result = await createRefreshSkeletonsOperation(probe)([]);
  vi.restoreAllMocks();
  return { kind: result.kind, message: result.kind === "error" ? result.message : "", stdout: written.join("") };
}

describe("refresh-skeletons", () => {
  it("takes only flags, requires the Pi runtime handshake and is parent-only", () => {
    expect(ORCHESTRATION_OPERATIONS["refresh-skeletons"]).toEqual({ input: "flags", runtimeSkew: "handshake-required", subagent: "parent-only" });
    expect(routeConsumesStdin("helper", "orchestration", ["refresh-skeletons"])).toBe(false);
    expect(piRuntimeHandshakeRequired("helper", "orchestration", ["refresh-skeletons"])).toBe(true);
  });

  it("ADR-0138: rewrites an untouched older-engine skeleton in the running engine's bytes and re-stamps its record, keeping its origin", async () => {
    const repo = olderEngineRepo([PATHS.tsPricing, PATHS.tsQuotes]);

    const done = await refresh();

    expect(done.kind, done.message).toBe("allow");
    for (const path of [PATHS.tsPricing, PATHS.tsQuotes]) {
      const expected = singleQuoted(canonicalSkeletonOf(path));
      expect(repo.read(path)).toBe(expected);
      expect(recordedSkeletons(repo.rawState()).get(path)).toEqual({
        path,
        contract: "CT-1",
        language: "typescript",
        origin: "contract-stub",
        engineSha256: sha256(expected),
        typesSha256: sha256(TS_TYPES_TEXT),
        stale: null,
      });
      expect(done.stdout).toContain(`refreshed ${path} (CT-1): rewritten in the running engine's canonical bytes`);
    }
    expect(done.stdout).toContain("2 refreshed, 0 re-recorded, 0 already current, 0 held.");
  });

  it("ADR-0138: never touches an edited skeleton or its record, and holds it by name", async () => {
    const repo = olderEngineRepo([PATHS.tsPricing], { [PATHS.tsQuotes]: IMPLEMENTED_QUOTES });
    const recordBefore = recordedSkeletons(repo.rawState()).get(PATHS.tsQuotes);

    const done = await refresh();

    expect(done.kind, done.message).toBe("allow");
    expect(repo.read(PATHS.tsQuotes)).toBe(IMPLEMENTED_QUOTES);
    expect(recordedSkeletons(repo.rawState()).get(PATHS.tsQuotes)).toEqual(recordBefore);
    expect(done.stdout).toContain(`held ${PATHS.tsQuotes} (CT-1): it holds edited bytes, which the engine never writes over`);
    expect(repo.read(PATHS.tsPricing)).toBe(singleQuoted(canonicalSkeletonOf(PATHS.tsPricing)));
  });

  it("ADR-0138: is idempotent: a second run finds every skeleton current and changes no byte of the State File", async () => {
    const repo = olderEngineRepo([PATHS.tsPricing]);
    expect((await refresh()).kind).toBe("allow");
    const state = JSON.stringify(repo.rawState());
    const skeleton = repo.read(PATHS.tsPricing);

    const again = await refresh();

    expect(again.kind, again.message).toBe("allow");
    expect(again.stdout).toContain("0 refreshed, 0 re-recorded, 1 already current, 0 held.");
    expect(JSON.stringify(repo.rawState())).toBe(state);
    expect(repo.read(PATHS.tsPricing)).toBe(skeleton);
  });

  it("ADR-0138: holds an untouched skeleton whose types file changed since it was written: that change is a revision's", async () => {
    const repo = olderEngineRepo([PATHS.tsPricing]);
    repo.write(TS_CONTRACT.types, `${TS_TYPES_TEXT}export type RefundFn = (order: Order) => Price;\n`);
    const recordBefore = recordedSkeletons(repo.rawState()).get(PATHS.tsPricing);

    const done = await refresh();

    expect(done.kind, done.message).toBe("allow");
    expect(repo.read(PATHS.tsPricing)).toBe(canonicalSkeletonOf(PATHS.tsPricing));
    expect(recordedSkeletons(repo.rawState()).get(PATHS.tsPricing)).toEqual(recordBefore);
    expect(done.stdout).toContain(`held ${PATHS.tsPricing} (CT-1): its types file changed since it was written`);
  });

  it("ADR-0138: refuses while a Wave Gate run is live, writing nothing", async () => {
    const repo = olderEngineRepo([PATHS.tsPricing]);
    repo.rewriteState((raw) => ({
      ...raw,
      active_wave_gate: {
        schemaVersion: 1, kind: "active-wave-gate", runId: "wave2-20261209a", wave: 2,
        authorityDigest: "b".repeat(64), revision: 0, runsRoot: "/runs", terminalOutcome: null,
      },
    }));
    const state = JSON.stringify(repo.rawState());

    const done = await refresh();

    expect(done.kind).toBe("error");
    expect(done.message).toMatch(/^refresh-skeletons refused without writing: Wave Gate run wave2-20261209a is live/);
    expect(repo.read(PATHS.tsPricing)).toBe(canonicalSkeletonOf(PATHS.tsPricing));
    expect(JSON.stringify(repo.rawState())).toBe(state);
  });

  it("ADR-0138: refuses while a subagent is active for the TaskGraph, writing nothing", async () => {
    const repo = olderEngineRepo([PATHS.tsPricing]);

    const done = await refresh(heldActivity);

    expect(done.kind).toBe("error");
    expect(done.message).toMatch(/^refresh-skeletons: Skeleton refresh refused while a subagent is active/);
    expect(repo.read(PATHS.tsPricing)).toBe(canonicalSkeletonOf(PATHS.tsPricing));
  });

  it("ADR-0138: refuses arguments it does not take", async () => {
    skeletonRepo();
    const result = await createRefreshSkeletonsOperation(quiescentActivity)(["--reason", "x"]);
    expect(result).toEqual({ kind: "error", message: "refresh-skeletons: takes no arguments, got: --reason x" });
  });
});
