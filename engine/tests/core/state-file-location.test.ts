/**
 * The one State File location rule the engine and the engine launcher share
 * (ADR-0115 review follow-up): candidates under the working directory, then
 * at its repository's root, over injected probes. A root probe's failure is
 * the location's failure (ADR-0116), returned, never thrown.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { canonicalTaskGraphPath } from "../../src/core/engine-owned-paths";
import { failure, success } from "../../src/core/orchestration-contract/identity";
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
  const noAttempt = () => success(null);
  const places = [`${CWD}/${PI}`, `${CWD}/${CLAUDE}`, `/repo/packages/${CLAUDE}`, `${ROOT}/${PI}`, `${ROOT}/${CLAUDE}`];

  it("property: the first candidate present under the working directory, else at the root, else none; the root is asked only when needed", () => {
    fc.assert(fc.property(
      fc.subarray(places), fc.boolean(), fc.constantFrom("claude" as const, "pi" as const),
      (present, inRepository, harness) => {
        const candidates = stateFileCandidates({}, harness);
        let rootAsked = 0;
        const located = locateStateFile(CWD, {}, harness, {
          isPresent: (path) => present.includes(path),
          attemptStateFileOf: noAttempt,
          repositoryRootOf: () => { rootAsked += 1; return success(inRepository ? ROOT : null); },
        });
        const here = candidates.map((candidate) => `${CWD}/${candidate}`).find((path) => present.includes(path));
        const atRoot = candidates.map((candidate) => `${ROOT}/${candidate}`).find((path) => present.includes(path));
        expect(located).toEqual(success(here ?? (inRepository ? atRoot ?? null : null)));
        expect(rootAsked).toBe(here === undefined ? 1 : 0);
        expect(located).not.toEqual(success(`/repo/packages/${CLAUDE}`));
      },
    ));
  });

  it("property: an unobservable root is the location's failure exactly when no candidate is under the working directory", () => {
    fc.assert(fc.property(fc.subarray(places), (present) => {
      const located = locateStateFile(CWD, {}, "pi", {
        isPresent: (path) => present.includes(path),
        attemptStateFileOf: noAttempt,
        repositoryRootOf: () => failure("git cannot be observed"),
      });
      const here = [PI, CLAUDE].map((candidate) => `${CWD}/${candidate}`).find((path) => present.includes(path));
      // A graph at the root is never read past the failure, and absence is never claimed.
      expect(located).toEqual(here === undefined ? failure("git cannot be observed") : success(here));
    }));
  });

  it("resolves a relative override against the working directory, and an absolute one as written", () => {
    const present = (paths: readonly string[]) => ({ isPresent: (path: string) => paths.includes(path), attemptStateFileOf: () => failure("never asked"), repositoryRootOf: () => success(null) });
    expect(locateStateFile(CWD, { LOOM_STATE_PATH: "graph.json" }, "claude", present([`${CWD}/graph.json`]))).toEqual(success(`${CWD}/graph.json`));
    expect(locateStateFile(CWD, { LOOM_STATE_PATH: "/elsewhere/graph.json" }, "claude", present(["/elsewhere/graph.json"]))).toEqual(success("/elsewhere/graph.json"));
  });

  it("is the project's graph in the worktree Claude Code made for its agent, before any record names it", () => {
    const at = (directory: string, present: readonly string[]) => locateStateFile(directory, {}, "claude", {
      isPresent: (path) => present.includes(path), attemptStateFileOf: noAttempt, repositoryRootOf: () => success(null),
    });
    const AGENT = `${ROOT}/.claude/worktrees/agent-a1b2`;
    const PROJECT_GRAPH = `${ROOT}/${CLAUDE}`;
    for (const directory of [AGENT, `${AGENT}/packages/app`]) {
      expect(at(directory, [PROJECT_GRAPH, `${directory}/${CLAUDE}`])).toEqual(success(PROJECT_GRAPH));
      expect(at(directory, [])).toEqual(success(null));
    }
    // A worktree a person works in, or one elsewhere, is a tree of its own.
    for (const directory of [`${ROOT}/.claude/worktrees/mine`, "/elsewhere/worktrees/agent-a1b2"]) {
      expect(at(directory, [PROJECT_GRAPH])).toEqual(success(null));
    }
  });

  it("is the one a relative override names in the project, for an agent that inherited it in its worktree", () => {
    const AGENT = `${ROOT}/.pi/worktrees/agent-a1b2`;
    const at = (present: readonly string[]) => locateStateFile(AGENT, { LOOM_STATE_PATH: "state/graph.json" }, "pi", {
      isPresent: (path) => present.includes(path), attemptStateFileOf: () => failure("never asked"), repositoryRootOf: () => success(null),
    });
    expect(at([`${ROOT}/state/graph.json`, `${AGENT}/state/graph.json`])).toEqual(success(`${ROOT}/state/graph.json`));
  });

  it("is the attempt's own graph in its worktree, whatever State File is written there", () => {
    fc.assert(fc.property(fc.subarray(places), fc.constantFrom("claude" as const, "pi" as const), (present, harness) => {
      const probes = { isPresent: (path: string) => present.includes(path), repositoryRootOf: () => success(ROOT) };
      expect(locateStateFile(CWD, {}, harness, { ...probes, attemptStateFileOf: () => success("/main/graph.json") })).toEqual(success("/main/graph.json"));
      expect(locateStateFile(CWD, {}, harness, { ...probes, attemptStateFileOf: () => failure("no such graph") })).toEqual(failure("no such graph"));
    }));
  });
});
