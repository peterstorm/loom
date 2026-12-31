/**
 * A text that reaches a shell's stdin is judged as the typed line, whoever
 * prints it, however it gets there and whatever stands round the shell: the
 * whole product of `tests/fixtures/shell-stdin-routes.ts`.
 *
 * It is asked of the guards as they run, and with each of the two readings that
 * answer for one another taken away: the detailed one (core/shell-nested-programs,
 * core/shell-heredoc) and the net under it (core/shell-loose-texts). Without that,
 * a route that one of them no longer follows would show nowhere.
 *
 * Slow, so it holds nothing else: `shell-loose-texts.test.ts` and
 * `shell-detailed-reading.test.ts` ask the same of each pair of factors, in time
 * for the Change Gate to ask them about a mutant.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { SubagentAuthorityContext } from "../../src/core/subagent-authority";
import { PROTECTED_DIR_CONTEXT } from "../fixtures/authority-context";
import { finished } from "../fixtures/finished-bash";
import { MODERN_BASH } from "../fixtures/modern-bash";
import { HARMLESS, REFUSED_BY_AUTHORITY, REFUSED_BY_STATE, STDIN_ROUTE_PAIRS, STDIN_ROUTES, wrongOn } from "../fixtures/shell-stdin-routes";

const HEREDOC = "../../src/core/shell-heredoc";
const LOOSE_TEXTS = "../../src/core/shell-loose-texts";

/** Nobody is known to run its stdin. */
const withoutDetailedReading = (): void => {
  vi.doMock(HEREDOC, async (original) => ({
    ...await original<typeof import("../../src/core/shell-heredoc")>(),
    stdinUse: () => ({ run: { kind: "data" }, reads: false, executes: false }),
    functionsRun: () => ({ kind: "data" }),
  }));
};
/** No text is taken for one that a program on the line may run. */
const withoutNet = (): void => {
  vi.doMock(LOOSE_TEXTS, async (original) => ({ ...await original<typeof import("../../src/core/shell-loose-texts")>(), looseTexts: () => [] }));
};

/** The guards, loaded anew with what `takeAway` replaces. */
async function guardsAfter(takeAway: () => void) {
  vi.resetModules();
  takeAway();
  try {
    const { guardDecision } = await import("../fixtures/guard-decision");
    const { decideSubagentAuthority } = await import("../../src/core/subagent-authority");
    const { decideSharedTreeGit } = await import("../../src/core/shared-tree-git");
    return {
      state: guardDecision,
      authority: (command: string, context: SubagentAuthorityContext): string => {
        const decision = decideSubagentAuthority(command, context);
        return decision.kind === "allow" ? "allow" : decision.refusal.rule;
      },
      git: (command: string): string => (decideSharedTreeGit(command, PROTECTED_DIR_CONTEXT, () => ({ kind: "project" })) === null ? "allow" : "refuse"),
    };
  } finally {
    vi.doUnmock(HEREDOC);
    vi.doUnmock(LOOSE_TEXTS);
  }
}

describe("the product of the routes", () => {
  it("holds every way that a review found, and each once", () => {
    const names = STDIN_ROUTES.map(([name]) => name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of [
      "echo, a pipe, to bash", "cat of a here-document, a here-string, to bash", "printf, its format, a pipe through cat, to a function in a group",
      "echo, a redirect glued to what stands before it, to { true; bash; }", "echo, a here-string, to while read -r l; do eval \"$l\"; done",
      "echo, the stdin of the whole line, to a function that evaluates what it reads", "echo, a pipe, to eval bash", "echo, one opened to read and write, to bash -c 'bash'",
    ]) expect(names).toContain(name);
    expect(names).toHaveLength(1_710);
  });

  it("has a part in which each two of its factors still meet", () => {
    const pairsOf = (routes: typeof STDIN_ROUTES): readonly string[] => [...new Set(routes.flatMap(([name]) => {
      const [from = "", reader = ""] = name.split(/, to (.*)/s);
      const comma = from.lastIndexOf(", ");
      const [producer, joint] = [from.slice(0, comma), from.slice(comma)];
      return [[producer, joint, ""], [producer, "", reader], ["", joint, reader]].map((pair) => JSON.stringify(pair));
    }))].sort();
    expect(pairsOf(STDIN_ROUTE_PAIRS)).toEqual(pairsOf(STDIN_ROUTES));
    expect(STDIN_ROUTE_PAIRS).toHaveLength(190);
    const names = new Set(STDIN_ROUTES.map(([name]) => name));
    expect(STDIN_ROUTE_PAIRS.filter(([name]) => !names.has(name))).toEqual([]);
  });

  it.skipIf(MODERN_BASH === null)("is run by bash on every route of it", () => {
    // The text ends its shell, since a pipe opened to read and write never does: a loop starts another, and `.` reads to the end first.
    const endless = (name: string): boolean => name.includes("while true") || /read and write, to (?:\. \/dev\/stdin|.*\$\(cat\)|.*evaluates)/.test(name);
    const lines = STDIN_ROUTES.filter(([name]) => !endless(name)).map(([, line]) => line("echo RAN\nexit\n"));
    expect(lines.filter((line) => !finished(MODERN_BASH ?? "bash", line, "").includes("RAN"))).toEqual([]);
  }, 120_000);
});

it("each build of the guards lacks the reading that it says is away, and no other", async () => {
  // The detailed reading follows the one text to its shell, and only the net finds the other, in a variable.
  const answers = async (takeAway: () => void) => {
    const { authority } = await guardsAfter(takeAway);
    return ["echo 'claude -p hi' | bash", "x='claude -p hi'; eval \"$x\""].map((command) => authority(command, PROTECTED_DIR_CONTEXT));
  };
  expect(await answers(() => {})).toEqual(["nested-harness", "unopened-text"]);
  expect(await answers(withoutDetailedReading)).toEqual(["unopened-text", "unopened-text"]);
  expect(await answers(withoutNet)).toEqual(["nested-harness", "allow"]);
});

describe.each([["as they run", () => {}], ["with the net alone", withoutDetailedReading]])("the guards %s", (_name, takeAway) => {
  const inside: SubagentAuthorityContext = { ...PROTECTED_DIR_CONTEXT, cwd: "/protected" };
  let guards: Awaited<ReturnType<typeof guardsAfter>>;
  beforeAll(async () => { guards = await guardsAfter(takeAway); });

  it("the state-file guard refuses each write on every route", () => {
    expect(wrongOn(STDIN_ROUTES, REFUSED_BY_STATE, (command) => guards.state(command) === "block")).toEqual([]);
  }, 120_000);

  it("the authority guard refuses each write on every route", () => {
    expect(wrongOn(STDIN_ROUTES, REFUSED_BY_AUTHORITY, (command) => guards.authority(command, inside) !== "allow")).toEqual([]);
  }, 120_000);

  it("both allow what is harmless on every route", () => {
    expect(wrongOn(STDIN_ROUTES, HARMLESS, (command) => guards.state(command) === "allow")).toEqual([]);
    expect(wrongOn(STDIN_ROUTES, HARMLESS, (command) => guards.authority(command, PROTECTED_DIR_CONTEXT) === "allow")).toEqual([]);
  }, 120_000);
});

describe("the guards with the detailed reading alone", () => {
  /** Every script can be read and is harmless, so `. /dev/stdin` is not refused as one that nobody could read. */
  const outside: SubagentAuthorityContext = {
    ...PROTECTED_DIR_CONTEXT, filesystem: { ...PROTECTED_DIR_CONTEXT.filesystem, readScript: () => ({ kind: "text", text: "ls\n" }) },
  };
  let guards: Awaited<ReturnType<typeof guardsAfter>>;
  beforeAll(async () => { guards = await guardsAfter(withoutNet); });

  it("the state-file guard refuses each write on every route", () => {
    expect(wrongOn(STDIN_ROUTES, REFUSED_BY_STATE, (command) => guards.state(command) === "block")).toEqual([]);
  }, 120_000);

  it("the authority guard refuses each write on every route", () => {
    expect(wrongOn(STDIN_ROUTES, REFUSED_BY_AUTHORITY, (command) => guards.authority(command, { ...outside, cwd: "/protected" }) !== "allow")).toEqual([]);
    // On a line that concerns authority, a file that nobody can read (`<(…)`) is refused first, whoever gets the text. This text
    // concerns none, so only who follows it to its shell refuses it.
    expect(wrongOn(STDIN_ROUTES, ["claude -p hi"], (command) => guards.authority(command, outside) === "nested-harness")).toEqual([]);
  }, 120_000);

  it("the Git rule, which has no net, refuses what no other may run, and allows the rest", () => {
    expect(wrongOn(STDIN_ROUTES, ["git st\"as\"h", "cd src && git -C . add -A"], (command) => guards.git(command) === "refuse")).toEqual([]);
    expect(wrongOn(STDIN_ROUTES, [...HARMLESS, "git status --short"], (command) => guards.git(command) === "allow")).toEqual([]);
  }, 120_000);
});
