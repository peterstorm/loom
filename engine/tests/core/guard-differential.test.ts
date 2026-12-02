/**
 * The guard differential golden (loom#286): every command line the Bash
 * guards' own suites feed them, plus a generated corpus of the shell fragments
 * their fail-open history is made of (`tests/fixtures/guard-differential/
 * corpus.ts`), each with the verdicts the implementation gave when the golden
 * was recorded. A refactor of the shared shell grammar — the substitution
 * scanner, the matching views, the word classifiers — must reproduce every
 * verdict byte for byte: the state-file guard's decision and both outputs of
 * the subagent authority guard, under fixed inputs.
 *
 * A failure lists each command whose verdict moved, with the decision it now
 * gets. An intended change is accepted only by re-recording
 * (`bun tests/fixtures/guard-differential/record.ts`) and reviewing the
 * golden's diff; a change from block to allow is a fail-open until proved
 * otherwise.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { renderWordParts, KNOWN_WORD_PART, OPAQUE_PART } from "../../src/core/shell-word-parts";
import { commandLine } from "../fixtures/guard-differential/corpus";
import { guardDecisions, guardVerdicts, type GoldenEntry } from "../fixtures/guard-differential/verdicts";

const GOLDEN_PATH = join(__dirname, "../fixtures/guard-differential/golden.json");

const isGoldenEntry = (value: unknown): value is GoldenEntry => {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.command === "string" && typeof entry.state === "string" && typeof entry.verify === "string" &&
    Array.isArray(entry.subagent) && entry.subagent.every((verdict: unknown) => typeof verdict === "string");
};

const parseGolden = (text: string): readonly GoldenEntry[] => {
  const raw: unknown = JSON.parse(text);
  if (!Array.isArray(raw)) throw new Error("golden.json is not an array");
  return raw.map((entry: unknown, index) => {
    if (!isGoldenEntry(entry)) throw new Error(`golden entry ${index} is malformed`);
    return entry;
  });
};

const GOLDEN = parseGolden(readFileSync(GOLDEN_PATH, "utf8"));
const CHUNK = 1000;

describe("guard differential golden", () => {
  it("holds both halves of the corpus", () => {
    expect(GOLDEN.length).toBeGreaterThan(10_000);
    expect(new Set(GOLDEN.map((entry) => entry.command)).size).toBe(GOLDEN.length);
    // Both outcomes of both guards are well represented.
    expect(GOLDEN.filter((entry) => entry.state.startsWith("block ")).length).toBeGreaterThan(2_000);
    expect(GOLDEN.filter((entry) => entry.state.startsWith("allow ")).length).toBeGreaterThan(2_000);
    expect(GOLDEN.filter((entry) => entry.subagent.some((verdict) => !verdict.startsWith("allow "))).length).toBeGreaterThan(2_000);
  });

  for (let start = 0; start < GOLDEN.length; start += CHUNK) {
    const chunk = GOLDEN.slice(start, start + CHUNK);
    it(`reproduces every verdict of entries ${start}–${start + chunk.length - 1}`, () => {
      const moved = chunk.flatMap((entry) => {
        const { command, ...recorded } = entry;
        const now = guardVerdicts(command);
        return JSON.stringify(now) === JSON.stringify(recorded)
          ? []
          : [{ command, recorded, now, decisions: guardDecisions(command) }];
      });
      expect(moved).toEqual([]);
    }, 120_000);
  }
});

/** Every decision for `command`, as one text with `from` respelled `to`. */
const decisionsRespelled = (command: string, from: string, to: string): string =>
  JSON.stringify(guardDecisions(command)).split(from).join(to);

/**
 * loom#286 item 1: a substitution's output is a tagged word part, so the words
 * its placeholders were once spelled with (`__subst__`, `known_heredoc_text`)
 * are literal text like any other. These four golden commands are the only
 * ones whose decision kind moved when the tags replaced those spellings; each
 * now gets exactly the decision the earlier guard gave the same command with
 * the word respelled `__sbust__` (ADR-0117).
 */
describe("words that once spelled a placeholder are literal text", () => {
  const OLD_MARK = "__subst__";
  const NEUTRAL = "__sbust__";

  it.each<[string, string, readonly string[], number]>([
    // `find` with an unknown primary reads nothing guarded and writes nothing.
    ["T=`find -active_task_graph__subst__`", "allow", ["allow", "allow", "allow"], 0],
    // `set-phase` is no authority helper; the word after it was read as a runtime helper name.
    [
      "read T < $T; bun cli.ts helper set-phase $T & if cd -- /tmp/claude-sub${PWD:+e}; then bun cli.ts helper set-phase active_task_graph__subst__ >| >(echo x); fi",
      "block", ["allow", "authority-path-write", "allow"], 0,
    ],
    // The redirect target is the file `__subst__`, judged by where the segment runs.
    [
      "env `mv '/repo/build.sh'` >(echo submit) >| __subst__\nsource \".loom\" /tmp/scratc'h/out.txt' .\nxargs rm <<< /repo/bu'ild.sh'",
      "block", ["allow", "authority-path-write", "allow"], 0,
    ],
    // No word can be read as `security-audit verify` any more.
    [
      "(cd -- /tmp/scratch/out.txt\nCDPATH=\"active_task_`printf e`\" && eval ${IFS-${HOME?__subst__}} `cat f` .claude/stat`printf e` > \\/tmp/claude-subagents/x.evidence.jsonl); tee << EOF\nit's fine\nEOF || git grep x '$(printf state)' \"$(source ≡)\" /r\"epo/build.sh\" > /repo/build.sh",
      "block", ["authority-helper-operation", "authority-helper-operation", "authority-helper-operation"], 0,
    ],
  ])("judges %j by its literal words", (command, state, subagent, verifyInvocations) => {
    const decisions = guardDecisions(command);
    expect(decisions.state.kind).toBe(state);
    expect(decisions.subagent.map((decision) => (decision.kind === "allow" ? "allow" : decision.refusal.rule))).toEqual(subagent);
    expect(decisions.verify).toHaveLength(verifyInvocations);
    expect(decisionsRespelled(command, OLD_MARK, NEUTRAL)).toBe(decisionsRespelled(command.split(OLD_MARK).join(NEUTRAL), OLD_MARK, NEUTRAL));
  });

  it("judges any command holding them as it judges the same command with a neutral word", () => {
    const holdsOldSpelling = (line: string) => line.includes(OLD_MARK) || line.includes("known_heredoc_text");
    fc.assert(fc.property(commandLine.filter(holdsOldSpelling), (line) => {
      const neutral = line.split(OLD_MARK).join(NEUTRAL).split("known_heredoc_text").join("known_heredoc_txet");
      expect(decisionsRespelled(line, OLD_MARK, NEUTRAL).split("known_heredoc_text").join("known_heredoc_txet"))
        .toBe(JSON.stringify(guardDecisions(neutral)));
    }), { numRuns: 150 });
  }, 60_000);
});

/** A tag character the command line itself holds reads as its tag (core/shell-word-parts). */
describe("tag characters in the command line", () => {
  const OPAQUE = renderWordParts([OPAQUE_PART]);
  const KNOWN = renderWordParts([KNOWN_WORD_PART]);

  it("reads the opaque tag as unknown text, which may complete a guarded path", () => {
    expect(guardDecisions(`rm -rf .claude/stat${OPAQUE}`).state.kind).toBe("block");
    expect(guardDecisions(`rm -rf /tmp/claude-sub${OPAQUE}`).subagent.map((decision) => decision.kind))
      .toEqual(["refuse", "refuse", "refuse"]);
  });

  it("reads the known-word tag exactly as it reads any character outside the literal class", () => {
    fc.assert(fc.property(commandLine.filter((line) => line.includes(KNOWN)), (line) => {
      const respelled = line.split(KNOWN).join("é");
      expect(decisionsRespelled(respelled, "é", KNOWN)).toBe(JSON.stringify(guardDecisions(line)));
    }), { numRuns: 150 });
  }, 60_000);
});
