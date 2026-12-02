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
 * otherwise. The verdicts a change moved are pinned below, one named test per
 * kind of move, each toward-allow one beside the neutral respelling it now
 * equals (ADR-0117 for loom#286 item 1, ADR-0120 for item 2).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { stateGuardLineMoves } from "../../src/core/guard-state-file";
import { renderWordParts, KNOWN_WORD_PART, OPAQUE_PART } from "../../src/core/shell-word-parts";
import { authorityLineMoves } from "../../src/core/subagent-authority";
import { commandLine, directoryChangeCorpus } from "../fixtures/guard-differential/corpus";
import { guardDecisions, guardVerdicts, LOCATIONS, parseGolden, SUBAGENT_CONTEXTS } from "../fixtures/guard-differential/verdicts";

const GOLDEN_PATH = join(__dirname, "../fixtures/guard-differential/golden.json");

const GOLDEN = parseGolden(readFileSync(GOLDEN_PATH, "utf8"));
const CHUNK = 1000;

describe("the golden's one parser (shared with the recorder)", () => {
  const ENTRY = { command: "ls", state: "allow 0", subagent: ["allow 0"], verify: "0 0" };

  it("reads well-formed entries", () => {
    expect(parseGolden(JSON.stringify([ENTRY]))).toEqual([ENTRY]);
  });

  it.each<[string, unknown]>([
    ["a golden that is not an array", ENTRY],
    ["an entry without a command", [{ ...ENTRY, command: undefined }]],
    ["an entry whose subagent verdicts are not strings", [{ ...ENTRY, subagent: [1] }]],
    ["an entry with a field no verdict records", [{ ...ENTRY, extra: "x" }]],
  ])("refuses %s", (_label, golden) => {
    expect(() => parseGolden(JSON.stringify(golden))).toThrow();
  });
});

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

  /** Every move each guard reads on `line`, with `from` respelled `to`. */
  const movesRespelled = (line: string, from: string, to: string): string =>
    JSON.stringify([stateGuardLineMoves(line, LOCATIONS), ...SUBAGENT_CONTEXTS.map((context) => authorityLineMoves(line, context))])
      .split(from).join(to);

  /**
   * The known-word tag reads like every other character outside the literal
   * class, except as a move's target (ADR-0120): there the guard cannot tell a typed
   * tag from a heredoc's text it did not read, so the move is unknown — and an
   * unknown move is never judged more leniently than the placed one.
   */
  it("reads the known-word tag exactly as it reads any character outside the literal class", () => {
    let compared = 0;
    fc.assert(fc.property(commandLine.filter((line) => line.includes(KNOWN)), (line) => {
      const respelled = line.split(KNOWN).join("é");
      if (movesRespelled(respelled, "é", KNOWN) === movesRespelled(line, "é", KNOWN)) {
        compared++;
        expect(decisionsRespelled(respelled, "é", KNOWN)).toBe(JSON.stringify(guardDecisions(line)));
        return;
      }
      const tagged = decisionKinds(line);
      const plain = decisionKinds(respelled);
      if (plain.state === "block") expect(tagged.state).toBe("block");
      plain.subagent.forEach((rule, index) => {
        if (rule !== "allow") expect(tagged.subagent[index]).not.toBe("allow");
      });
    }), { numRuns: 150 });
    expect(compared).toBeGreaterThan(75);
  }, 60_000);

  it("reads a move to the known-word tag as unknown, never more leniently than a placed move", () => {
    expect(decisionKinds(`cd ${KNOWN} && rm -rf state; cat .claude/state/f`).state).toBe("block");
    expect(decisionKinds("cd é && rm -rf state; cat .claude/state/f").state).toBe("allow");
    expect(decisionKinds(`cd ${KNOWN} && rm -rf ../claude-subagents`).subagent)
      .toEqual(decisionKinds("cd é && rm -rf ../claude-subagents").subagent);
  });
});

/** A command's decision kinds: the state guard's, and each authority refusal's rule. */
const decisionKinds = (command: string) => {
  const decisions = guardDecisions(command);
  return {
    state: decisions.state.kind,
    subagent: decisions.subagent.map((decision) => (decision.kind === "allow" ? "allow" : decision.refusal.rule)),
  };
};

const ALLOWED = ["allow", "allow", "allow"] as const;
const WRITES_EVERYWHERE = ["authority-path-write", "authority-path-write", "authority-path-write"] as const;

/**
 * loom#286 item 2: both guards read every directory change through one move
 * resolver (core/shell-directory-moves). Every verdict that moved when it
 * replaced the guards' own readings is in the golden; these pin one command of
 * each kind of move.
 */
describe("one move resolver for both guards", () => {
  it("records every directory-change form in the golden", () => {
    const recorded = new Set(GOLDEN.map((entry) => entry.command));
    expect(directoryChangeCorpus().filter((command) => !recorded.has(command))).toEqual([]);
  });

  /**
   * Toward allow: each command now gets exactly the decisions of a neutral
   * respelling — the same move spelled as the guards already read it, or the
   * same words with no move — which the guards gave before the resolver too
   * (the ADR-0117 standard; ADR-0120).
   */
  it.each<[string, string, string, readonly string[]]>([
    // `builtin`/`command` run the builtin in this shell: the segment moves and writes nothing.
    ["builtin cd claude-subagents", "cd claude-subagents", "allow", ALLOWED],
    ["command cd .claude/state", "cd .claude/state", "allow", ALLOWED],
    // `--` ends the options.
    ["cd -- /audits/run-1; rm -rf state; cat .claude/state/f", "cd /audits/run-1; rm -rf state; cat .claude/state/f", "allow", ALLOWED],
    // An assignment prefix leaves a move the guards cannot place, like a runtime operand.
    ["X=1 cd .claude; ls; cat .claude/state/f", "cd \"$Z\"; ls; cat .claude/state/f", "allow", ALLOWED],
    // An external program cannot move the shell.
    ["sudo cd .claude; ls; cat .claude/state/f", "sudo xd .claude; ls; cat .claude/state/f", "allow", ALLOWED],
    ["env -S 'cd /tmp/x'; cat .claude/state/f", "env -S 'xd /tmp/x'; cat .claude/state/f", "allow", ALLOWED],
    // A loop header binds the name; describing the command runs none.
    ["for cd in /tmp && rm -rf ../claude-subagents", "for xd in /tmp && rm -rf ../claude-subagents", "allow", ALLOWED],
    ["command -v cd; ls; cat .claude/state/f", "command -v xd; ls; cat .claude/state/f", "allow", ALLOWED],
    // A subshell's move writes nothing, like a group's.
    ["( cd .claude/state && ls )", "{ cd .claude/state && ls; }", "allow", ALLOWED],
    // `${T}` is `$T`: one word, one pinned value.
    ["cd ${T}/x && rm verdicts.json", "cd $T/x && rm verdicts.json", "allow", ["authority-path-write", "allow", "authority-path-write"]],
  ])("%j is judged as %j", (command, respelling, state, subagent) => {
    expect(decisionKinds(command)).toEqual({ state, subagent });
    expect(decisionKinds(command)).toEqual(decisionKinds(respelling));
  });

  /** Toward block: a move one guard (or both) did not follow, and that its writes now resolve through. */
  it.each<[string, string, string, readonly string[]]>([
    ["a quoted target", "cd /tmp/'claude-subagents' && rm -rf ledger.jsonl", "block", WRITES_EVERYWHERE],
    ["a quoted target", "cd /audits/'run-1' && rm verdicts.json", "allow", WRITES_EVERYWHERE],
    ["`eval` of one move", "eval 'cd /tmp/x' && rm -rf ../claude-subagents", "allow", WRITES_EVERYWHERE],
    ["`eval` of several moves", "eval 'cd a; cd b' && rm -rf state; cat .claude/state/f", "block", ALLOWED],
    ["the `time` keyword", "time cd /tmp/x && rm -rf ../claude-subagents", "allow", WRITES_EVERYWHERE],
    ["a runner option", "command -p cd /tmp/x && rm -rf ../claude-subagents", "allow", WRITES_EVERYWHERE],
    ["an assignment after a subshell opener", "(X=1 cd .claude && rm -rf state); cat .claude/state/f", "block", ALLOWED],
    ["an assignment after a subshell opener", "(X=1 cd /tmp/x && rm -rf ../claude-subagents)", "allow", WRITES_EVERYWHERE],
    ["a launcher's directory", "env -C .claude rm -rf state; cat .claude/state/f", "block", ALLOWED],
    ["a launcher's directory", "sudo -D /tmp/x rm -rf ../claude-subagents", "allow", WRITES_EVERYWHERE],
    [
      "an escaped builtin past the spelling cap",
      `${Array.from({ length: 17 }, (_, index) => `T=/v${index}; `).join("")}T=/tmp; \\cd $T && rm -rf claude-subagents`,
      "allow", WRITES_EVERYWHERE,
    ],
    ["a target a quoted `cat` heredoc spells", "cd \"$(cat <<'EOF'\n.claude\nEOF\n)\" && rm -rf state; cat .claude/state/f", "block", ALLOWED],
    ["a physical `cd`", "cd -P .claude && rm -rf ../claude-subagents", "allow", ["allow", "authority-path-write", "allow"]],
    ["a quoted `$PWD` lead", "cd \"$PWD\"/x && rm -rf ../claude-subagents", "allow", ["allow", "authority-path-write", "allow"]],
  ])("follows %s: %j", (_drift, command, state, subagent) => {
    expect(decisionKinds(command)).toEqual({ state, subagent });
  });
});
