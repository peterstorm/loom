/**
 * The one State File location rule the engine and the engine launcher share
 * (ADR-0115 review follow-up): candidates under the working directory, then
 * at its repository's root, over injected probes.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { canonicalTaskGraphPath } from "../../src/core/engine-owned-paths";
import { locateStateFile, stateFileCandidates } from "../../src/core/state-file-location";

const CLAUDE = canonicalTaskGraphPath(".claude");
const PI = canonicalTaskGraphPath(".pi");

describe("stateFileCandidates", () => {
  it("is the override alone, else Pi's path then the Claude-compatible one on Pi, else Claude Code's", () => {
    expect(stateFileCandidates({ LOOM_STATE_PATH: "/x/graph.json" }, "pi")).toEqual(["/x/graph.json"]);
    expect(stateFileCandidates({ LOOM_STATE_PATH: "" }, "claude")).toEqual([CLAUDE]);
    expect(stateFileCandidates({}, "pi")).toEqual([PI, CLAUDE]);
    expect(stateFileCandidates({}, "claude")).toEqual([CLAUDE]);
  });
});

describe("locateStateFile", () => {
  const CWD = "/repo/packages/app";
  const ROOT = "/repo";
  const places = [`${CWD}/${PI}`, `${CWD}/${CLAUDE}`, `/repo/packages/${CLAUDE}`, `${ROOT}/${PI}`, `${ROOT}/${CLAUDE}`];

  it("property: the first candidate present under the working directory, else at the root, else none; the root is asked only when needed", () => {
    fc.assert(fc.property(
      fc.subarray(places), fc.boolean(), fc.constantFrom<readonly [string, ...string[]]>([CLAUDE], [PI, CLAUDE]),
      (present, inRepository, candidates) => {
        let rootAsked = 0;
        const located = locateStateFile(CWD, candidates, {
          isPresent: (path) => present.includes(path),
          repositoryRootOf: () => { rootAsked += 1; return inRepository ? ROOT : null; },
        });
        const here = candidates.map((candidate) => `${CWD}/${candidate}`).find((path) => present.includes(path));
        const atRoot = candidates.map((candidate) => `${ROOT}/${candidate}`).find((path) => present.includes(path));
        expect(located).toBe(here ?? (inRepository ? atRoot ?? null : null));
        expect(rootAsked).toBe(here === undefined ? 1 : 0);
        expect(located).not.toBe(`/repo/packages/${CLAUDE}`);
      },
    ));
  });

  it("resolves a relative override against the working directory, and an absolute one as written", () => {
    const present = (paths: readonly string[]) => ({ isPresent: (path: string) => paths.includes(path), repositoryRootOf: () => null });
    expect(locateStateFile(CWD, ["graph.json"], present([`${CWD}/graph.json`]))).toBe(`${CWD}/graph.json`);
    expect(locateStateFile(CWD, ["/elsewhere/graph.json"], present(["/elsewhere/graph.json"]))).toBe("/elsewhere/graph.json");
  });
});
