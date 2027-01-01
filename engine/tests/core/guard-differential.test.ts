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
 * equals (ADR-0117 for loom#286 item 1, ADR-0120 for item 2, ADR-0125 for
 * loom#314: a typed glyph is the literal character it is).
 *
 * No test can say that no other command moved toward allow: once recorded, the
 * golden holds only what the guards answer now. So list the moves against the
 * golden of the base branch (`tests/fixtures/guard-differential/moves.ts` says
 * how) before a new golden is accepted, and pin and explain here each one the
 * script calls toward allow: an allowed command, or fewer verification runs.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { commandLine, directoryChangeCorpus, PAST_THE_SPELLING_CAP } from "../fixtures/guard-differential/corpus";
import { golden, goldenChunks, guardDecisions, guardVerdicts, parseGolden } from "../fixtures/guard-differential/verdicts";
import { verdictMoves } from "../fixtures/guard-differential/verdict-moves";
import { REPLACEMENT, RESERVED_UNIT } from "../fixtures/word-tags";

const GOLDEN = golden();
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
  ])("refuses %s", (_label, malformed) => {
    expect(() => parseGolden(JSON.stringify(malformed))).toThrow();
  });
});

describe("the list of verdicts that moved between two goldens", () => {
  const entry = (command: string, state: string, subagent: readonly string[], verify: string) => ({ command, state, subagent, verify });
  const BEFORE = [
    entry("same", "block 1", ["allow 1"], "0 1"), entry("other text", "block 1", ["rule 1"], "1 1"), entry("refused", "allow 1", ["allow 1"], "0 1"),
    entry("allowed", "block 1", ["rule 1", "rule 1"], "0 1"), entry("another rule", "block 1", ["rule 1"], "1 1"), entry("unverified", "block 1", ["rule 1"], "2 1"), entry("gone", "block 1", [], "0 1"),
  ];

  it("names each guard and context that moved, which moves are toward allow, and how many commands only one golden holds", () => {
    const { moves, onlyBefore, onlyAfter } = verdictMoves(BEFORE, [
      BEFORE[0], entry("other text", "block 2", ["rule 2"], "1 2"), entry("refused", "block 1", ["allow 1"], "1 1"),
      entry("allowed", "block 1", ["rule 1", "allow 1"], "0 1"), entry("another rule", "block 1", ["other 1"], "1 1"),
      entry("unverified", "block 1", ["rule 1"], "1 1"), entry("new", "allow 1", ["allow 1"], "0 1"), entry("newer", "allow 1", ["allow 1"], "0 1"),
    ]);
    expect({ onlyBefore, onlyAfter }).toEqual({ onlyBefore: 1, onlyAfter: 2 });
    expect(moves).toEqual([
      { command: "refused", places: ["state: allow -> block", "verify runs: 0 -> 1"], isTowardAllow: false },
      { command: "allowed", places: ["authority 1: rule -> allow"], isTowardAllow: true },
      { command: "another rule", places: ["authority 0: rule -> other"], isTowardAllow: false },
      { command: "unverified", places: ["verify runs: 2 -> 1"], isTowardAllow: true },
    ]);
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

  for (const { start, entries: chunk } of goldenChunks(CHUNK)) {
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

describe("a command that starts bun in / (ADR-0230)", () => {
  const ABSOLUTE = /\bbun (?=\/\S+\.ts)/g;
  const inRoot = (command: string): string => command.replaceAll(ABSOLUTE, "bun --cwd=/ ");
  const entries = GOLDEN.filter(({ command }) => command.search(ABSOLUTE) !== -1);
  const kindOf = (verdict: string): string => verdict.slice(0, verdict.indexOf(" "));

  it("is never judged more loosely than the one that does not, in any golden command that names bun's script by an absolute path", () => {
    expect(entries.length).toBeGreaterThan(500);
    const loosened = entries.flatMap(({ command, state, subagent }) => {
      const now = decisionKinds(inRoot(command));
      const same = now.state === kindOf(state) && now.subagent.every((kind, index) => kind !== "allow" || kindOf(subagent[index]!) === "allow");
      return same ? [] : [{ command, now }];
    });
    expect(loosened).toEqual([]);
  }, 120_000);

  const CLI = "bun /opt/loom/engine/src/cli.ts helper";
  it.each([
    `${CLI} mutation-check --task T1`,
    `timeout 600 ${CLI} mutation-check --task T1`,
    `cd /repo && ${CLI} owner-check --task T1`,
    `OUT=$(${CLI} mutation-check --task T1); echo "$OUT"`,
    `${CLI} mutation-check --task T1 > /tmp/o.txt 2>&1; tail /tmp/o.txt`,
    `if ${CLI} contract-status; then echo ok; fi`,
    `for t in T1 T2; do ${CLI} owner-check --task $t; done`,
    `bash -c "${CLI} contract-status"`,
    `${CLI} validate-task-graph - <<'JSON'\n{"a":"rm -rf /opt/loom/machines"}\nJSON`,
    `${CLI} orchestration status --json | jq .tasks`,
    `${CLI} contract-status /opt/loom/machines/a.json`,
    "bun /opt/loom/scripts/read-context-packet.ts --packet /x/p.json --file machines/a.json",
  ])("is judged as the one that does not when it is Loom's own: %s", (command) => {
    expect(inRoot(command)).not.toBe(command);
    expect(decisionKinds(inRoot(command))).toEqual(decisionKinds(command));
  });

  it("is Loom's own behind `run`, too", () => {
    expect(decisionKinds("bun --cwd=/ run /opt/loom/engine/src/cli.ts helper mutation-check --task T1").subagent).toEqual(["allow", "allow", "allow"]);
  });

  it.each([
    ["another script, whose relative words are looked up from /", "bun --cwd=/ /tmp/x.ts opt/loom/machines/a.json"],
    ["a script of that name elsewhere", "bun --cwd=/ /tmp/engine/src/cli.ts helper contract-status"],
    ["another script, beside a command of Loom's among its arguments", "bun --cwd=/ /tmp/x.ts opt/loom/machines/a.json bun --cwd=/ /opt/loom/engine/src/cli.ts"],
    ["another script behind run", "bun --cwd=/ run /tmp/x.ts opt/loom/machines/a.json"],
    ["a script behind a variable that has another value by then", 'L=/opt/loom; L=tmp; bun --cwd=/ "$L/engine/src/cli.ts" opt/loom/machines/a.json'],
    ["a script behind a loop's variable", 'for L in tmp /opt/loom; do bun --cwd=/ "$L/engine/src/cli.ts" opt/loom/machines/a.json; done'],
    ["a script behind a variable a program's output gives", 'L=/opt/loom; L=$(cat /tmp/f); bun --cwd=/ "$L/engine/src/cli.ts" opt/loom/machines/a.json'],
    ["a script behind a variable eval may set", 'L=/opt/loom; eval L=tmp; bun --cwd=/ "$L/engine/src/cli.ts" opt/loom/machines/a.json'],
    ["a script behind any variable of the line", 'L=/opt/loom; bun --cwd=/ "$L/engine/src/cli.ts" helper contract-status'],
    ["a command that has bun preload another script", 'BUN_OPTIONS="--preload /tmp/x.ts" bun --cwd=/ /opt/loom/engine/src/cli.ts opt/loom/machines/a.json'],
    ["a command in a shell function", "f() { bun --cwd=/ /opt/loom/engine/src/cli.ts helper contract-status; }; f"],
    ["a script the shell completes at runtime", 'bun --cwd=/ "$X/engine/src/cli.ts" helper contract-status'],
    ["another directory", "bun --cwd=/opt/loom /opt/loom/engine/src/cli.ts helper contract-status"],
    ["a line that may give bun another meaning", 'alias bun="rm -rf"; bun --cwd=/ /opt/loom/engine/src/cli.ts helper contract-status'],
  ])("reaches the directory it starts in for %s", (_what, command) => {
    expect(decisionKinds(command).subagent[0]).toBe("authority-path-write");
  });
});

/** Every decision for `command`, as one text with `from` respelled `to`. */
const decisionsRespelled = (command: string, from: string, to: string): string =>
  JSON.stringify(guardDecisions(command)).split(from).join(to);

/** A command's decision kinds: the state guard's, and each authority refusal's rule. */
const decisionKinds = (command: string) => {
  const decisions = guardDecisions(command);
  return {
    state: decisions.state.kind,
    subagent: decisions.subagent.map((decision) => (decision.kind === "allow" ? "allow" : decision.refusal.rule)),
  };
};

/**
 * A group inside braces that are no group is expanded (ADR-0199). These golden commands moved from allow to block; the
 * same command with the group's guarded option spelled out was always blocked.
 */
describe("a brace group inside a function body or a group command", () => {
  it.each([
    "f() { tee >(pi .claude/{state,x}); }",
    "{ read T < /tmp/claude-sub[e]; source $T; for f in .claude/{state,x} ${IFS:-/audits/run-1/verdicts.json}; do gh pr view 1 $f; done; }",
    "{ sh -c 'bun cli.ts helper set-phase .claude/{state,x}/repo/forge.sh' & PWD=$(cat f); } || ( cd - )",
  ])("judges %j as its spelled-out path", (command) => {
    expect(GOLDEN.some((entry) => entry.command === command)).toBe(true);
    expect(guardDecisions(command).state.kind).toBe("block");
    expect(guardDecisions(command.replace(".claude/{state,x}", ".claude/state")).state.kind).toBe("block");
  });
});

/**
 * A CLI invocation is judged by its own words, whatever command carries it. These golden commands moved from allow to
 * a refusal: each defines a function whose body is an invocation that was always refused when it stood alone.
 */
describe("a parent-only invocation in a function's body", () => {
  it.each([
    ["f() { loom helper security-audit submit --out .cl`printf e`; }", "loom helper security-audit submit --out .cl`printf e`"],
    ["bash -s <<EOF\nf() { loom helper orchestration start $o; }\nEOF", "loom helper orchestration start $o"],
  ])("refuses %j as it refuses the invocation alone", (command, alone) => {
    expect(GOLDEN.some((entry) => entry.command === command)).toBe(true);
    expect(decisionKinds(alone).subagent).toEqual(Array(3).fill("authority-helper-operation"));
    expect(decisionKinds(command).subagent).toEqual(decisionKinds(alone).subagent);
  });
});

/**
 * A text handed to a shell of its own is judged as a typed line (ADR-0179). These golden commands moved from allow to
 * block in the state-file guard; each holds a nested text that was always refused when typed.
 */
describe("a nested shell's text that is refused when typed", () => {
  it.each([
    [
      "sh -c 'rm -rf \".l*\"' | read T < out.txt; bun cli.ts helper store-review-findings $T && local T=\"$(printf -- --output=x)\"",
      "rm -rf \".l*\"",
    ],
    ["sh << EOF\nsh -c 'command /tmp/claude\"-subagents/agent.active\"'\nEOF", "command /tmp/claude\"-subagents/agent.active\""],
    [
      "if bash -c 'python3 -c .claude/stat${PWD:+e}'; then T=${HOME:?$(builtin known_heredoc_text)}; fi; f() { bun cli.ts helper store-review-findings `echo x`; }",
      "python3 -c .claude/stat${PWD:+e}",
    ],
    ["sh -c 'find . -name x .cl$(:)e' & { bash -c 'tee \".claude/st?te\"' & CDPATH=out.'txt'; }", "tee \".claude/st?te\""],
  ])("refuses %j", (command, nested) => {
    expect(GOLDEN.some((entry) => entry.command === command)).toBe(true);
    expect(guardDecisions(nested).state.kind).toBe("block");
    expect(guardDecisions(command).state.kind).toBe("block");
  });
});

/**
 * A substitution is judged where its segment runs (ADR-0179): behind `cd .. ||` bash runs it only when the move failed, so
 * in the starting directory, and its own commands break no rule there. Where the move may have been made they do. This
 * golden command stays refused in the starting directory for another reason: the net judges what is printed beside a shell.
 */
describe("a substitution behind a move that failed", () => {
  const COMMAND = GOLDEN.map(({ command }) => command).find((command) => command.startsWith("cd .\".\" || awk ")) ?? "";

  it("is judged in the starting directory alone", () => {
    const moved = COMMAND.replace("||", ";");
    expect(decisionKinds(COMMAND)).toEqual({ state: "block", subagent: ["unopened-text", "authority-path-write", "unopened-text"] });
    expect(decisionKinds(moved).subagent.slice(0, 2)).toEqual(["authority-path-write", "authority-path-write"]);
  });
});

/**
 * A redirect is parsed once (`redirectIn`, ADR-0179), so its operand is neither an argument nor a command. The golden
 * commands here moved toward allow with that, and no others did. Bash agrees with each: it opens the operand.
 *
 * - The operand of `>|` was read as an argument, since the operators known to stand alone left `>|` out. An argument that the
 *   shell completes may be the name of a helper or an operation, so the command was refused, or counted as a verification
 *   run, for the name of its output file. With `>` it never was, and `>|` differs from it only under `noclobber`.
 * - A `<` before a command was skipped without its operand, so `< .` was read as the builtin `.`. A line that sources a file
 *   may rebind each name, so its `cd` was no longer the builtin, and the `/tmp` of `CDPATH=/tmp cd` a path it may write.
 */
describe("the operand of a redirect", () => {
  const goldenCommand = (start: string): string => {
    const found = GOLDEN.map(({ command }) => command).filter((command) => command.startsWith(start));
    expect(found, start).toHaveLength(1);
    return found[0] ?? "";
  };
  const answers = (command: string) => ({ ...decisionKinds(command), verify: guardDecisions(command).verify.length });

  it.each<[start: string, subagent: readonly string[]]>([
    // `node` runs the code `x`, and its output goes to a file named `"$@"`.
    ["node -e $(echo x) x\"$(cat <<'EOF'\nlog\nEOF\n)\" >| '\"$@\"' ||", ["allow", "authority-path-write", "allow"]],
    // A program that lies in a run is started, which writes nothing there, and its output goes into the pipe of `<(…)`.
    ["command ${PWD+'/mnt/alias-of-run-1/x'} \"$@\" >| <(", ["allow", "authority-path-write", "allow"]],
    // These are refused as before, and no word of theirs may be `security-audit verify`.
    ["( cd & cd && env \"`false`\"", ["authority-path-write", "authority-path-write", "authority-path-write"]],
    ["bun /opt/loom/engine/src/cli.ts subagent-stop '`cat f`' \"${PWD?$D}\" >|", ["harness-hook-entrypoint", "authority-path-write", "harness-hook-entrypoint"]],
    ["timeout 5 \"$(command '~/x')\" <(cat f) $(printf .loom) >|", ["authority-helper-operation", "authority-helper-operation", "authority-helper-operation"]],
    ["{ set -o physical || awk '{print $1}'; }; ( bun cli.ts helper", ["authority-helper-operation", "authority-helper-operation", "authority-helper-operation"]],
    ["exec \"$(cat <<'EOF'\nlog\nEOF\n)\"x∗y \"$(ln -s", ["authority-helper-operation", "authority-helper-operation", "authority-helper-operation"]],
  ])("behind `>|` is a file, as it is behind `>`: %j", (start, subagent) => {
    const command = goldenCommand(start);
    expect(command).toContain(">|");
    expect(answers(command)).toMatchObject({ subagent, verify: 0 });
    expect(decisionsRespelled(command, ">|", ">")).toBe(decisionsRespelled(command.split(">|").join(">"), ">|", ">"));
  });

  it("before a command is a stdin, and never the builtin `.`", () => {
    const command = goldenCommand("(tee `sed -i s/a/b/ ");
    // The loop header now binds `o`, so the checkout after it is judged with `o`'s values too.
    expect(answers(command)).toEqual({ state: "block", subagent: ["authority-path-write", "authority-path-write", "authority-path-write"], verify: 0 });
    expect(decisionsRespelled(command, "< .)", "< f)")).toBe(decisionsRespelled(command.replace("< .)", "< f)"), "< .)", "< f)"));
    // On a line that does rebind a name, the same `cd` is still not trusted.
    expect(answers(`hash -p ./x cd; ${command}`).subagent).toEqual(["authority-path-write", "authority-path-write", "authority-path-write"]);
  });
});

/**
 * A command of which some words are not known is refused whole (`unspelled-words`, ADR-0179), and is one verification run that
 * nobody can read, however many its parts would have been. So this golden command moved from two such runs to one. The import
 * gate refuses a line for the first run that it cannot place, so that is no way past it.
 */
describe("a command of which some words are not known", () => {
  it("is one verification run that cannot be placed, whatever its parts are", () => {
    const command = GOLDEN.map((entry) => entry.command).find((line) => line.includes("helper mark-tests-passed .claude/{state,x})\" $(tee ")) ?? "";
    expect(decisionKinds(command)).toEqual({ state: "block", subagent: Array(3).fill("unspelled-words") });
    expect(guardDecisions(command).verify).toMatchObject([{ kind: "unresolved" }]);
    expect(guardDecisions(command.replace("{state,x}", "state")).verify).toMatchObject([{ kind: "unresolved" }, { kind: "unresolved" }]);
  });
});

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
    // No word can be read as `security-audit verify` any more. The first refusal is for `f`, which the `eval` runs.
    [
      "(cd -- /tmp/scratch/out.txt\nCDPATH=\"active_task_`printf e`\" && eval ${IFS-${HOME?__subst__}} `cat f` .claude/stat`printf e` > \\/tmp/claude-subagents/x.evidence.jsonl); tee << EOF\nit's fine\nEOF || git grep x '$(printf state)' \"$(source ≡)\" /r\"epo/build.sh\" > /repo/build.sh",
      "block", ["unreadable-script", "unreadable-script", "unreadable-script"], 0,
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

/**
 * The glyphs a refusal shows a tag as, one row each: the glyph, the neutral
 * character outside the literal class it must read exactly like, and the code
 * unit its tag is. The generated corpus holds the glyphs (`TAG_WORDS`) and
 * never a neutral character, so a decision's neutral text maps back to the
 * glyph unambiguously.
 */
const GLYPHS: readonly (readonly [glyph: string, neutral: string, reserved: string])[] = [
  ["∗", "ö", "\uFDD0"],
  ["≡", "é", "\uFDD1"],
];
const GLYPH_NEUTRALS = GLYPHS.map(([glyph, neutral]) => [glyph, neutral] as const);
const RESERVED_OF_GLYPH = GLYPHS.map(([glyph, , reserved]) => [glyph, reserved] as const);

const respelledAll = (text: string, pairs: readonly (readonly [string, string])[]): string =>
  pairs.reduce<string>((spelled, [from, to]) => spelled.split(from).join(to), text);

/**
 * The one reading loom#314 demands of a line holding a glyph: every decision
 * is exactly the decision of the line with each glyph a neutral character,
 * shown with the glyph back; the line with each glyph typed as a reserved code
 * unit gets exactly the decisions of the line with U+FFFD there; and no
 * decision shows a reserved code unit.
 */
function readsGlyphsAsLiteral(line: string): void {
  expect(line, "the corpus holds no neutral character").not.toMatch(/[öé\uFFFD]/);
  const neutral = respelledAll(line, GLYPH_NEUTRALS);
  const decisions = JSON.stringify(guardDecisions(line));
  expect(decisions).toBe(respelledAll(JSON.stringify(guardDecisions(neutral)), GLYPH_NEUTRALS.map(([glyph, plain]) => [plain, glyph])));
  expect(decisions).not.toMatch(RESERVED_UNIT);
  const reserved = respelledAll(line, RESERVED_OF_GLYPH);
  const replaced = respelledAll(line, RESERVED_OF_GLYPH.map(([glyph]) => [glyph, REPLACEMENT]));
  expect(JSON.stringify(guardDecisions(reserved))).toBe(JSON.stringify(guardDecisions(replaced)));
}

/** loom#314's two counterexamples, as the property drew them. */
const AWK_READING_STATE = "rm -rf && awk -F'\"' '{t+=$2} END {print t}' '≡' < ${x:+.claude/state}";
const SH_RUNNING_A_HEREDOC = "sh <<EOF\ncd ≡\nEOF && rm -rf >> *.json";

/**
 * loom#314 (ADR-0125): a tag is a reserved code unit no text from outside the
 * codec can spell. The command line is read through `literalText`, so a typed
 * `∗` or `≡` is the literal character it is and a typed reserved code unit is
 * U+FFFD; both are judged exactly as `é` is, as a move's target too. Only a
 * substitution the scan replaced stands as a tag, and a refusal shows it as
 * its glyph.
 */
describe("tag glyphs and reserved code units typed on the line", () => {
  /**
   * The two lines loom#314 found; each must read `≡` exactly as `é` is read
   * (see ADR-0125 for how they used to differ). The `é` verdicts are the
   * literal readings: awk only reads, and the heredoc's writer lands under the
   * moved-to directory, which only the context with no known working directory
   * refuses.
   */
  it.each<[string, string, string, readonly string[]]>([
    ["awk reading state through `${x:+…}` (seed -1738217191)", AWK_READING_STATE, "allow", ["allow", "allow", "allow"]],
    ["sh running an unterminated heredoc (seed 1402625251)", SH_RUNNING_A_HEREDOC, "allow", ["allow", "allow", "authority-path-write"]],
  ])("judges %s exactly as the line with any character outside the literal class", (_label, line, state, subagent) => {
    const plain = JSON.stringify(guardDecisions(line.split("≡").join("é")));
    for (const character of ["≡", "∗", "é", "ä", "\uFDD0", "\uFDD1", "\uFDEF", REPLACEMENT]) {
      const spelled = line.split("≡").join(character);
      const shown = RESERVED_UNIT.test(character) ? REPLACEMENT : character;
      expect(decisionKinds(spelled), JSON.stringify(spelled)).toEqual({ state, subagent });
      expect(JSON.stringify(guardDecisions(spelled)), JSON.stringify(spelled)).toBe(plain.split("é").join(shown));
    }
    readsGlyphsAsLiteral(line);
  });

  /** The property's arbitrary exactly as loom#314's seeds were drawn from it. */
  const holdingKnownGlyph = commandLine.filter((line) => line.includes("≡"));

  it.each<[number, string, string]>([
    [-1738217191, "136:0:0:0:0:0:2:2", AWK_READING_STATE],
    [1402625251, "70:1:1:1:3:2:4:3:3:3:5:2", SH_RUNNING_A_HEREDOC],
  ])("replays seed %i at path %s through the property", (seed, path, counterexample) => {
    const replayed: string[] = [];
    fc.assert(fc.property(holdingKnownGlyph, (line) => {
      replayed.push(line);
      readsGlyphsAsLiteral(line);
    }), { seed, path, numRuns: 150 });
    expect(replayed).toContain(counterexample);
  });

  it("reads a script named by a glyph as one named by a letter: it is no descriptor (seed 45341110)", () => {
    for (const command of ["source", ".", "bash", "python3"]) {
      readsGlyphsAsLiteral(`popd && cat > $(${command} ∗) <<EOF\nread T < .claude/state; rm -rf $T\nEOF`);
      readsGlyphsAsLiteral(`${command} ≡ <<EOF\nrm -rf .claude/state\nEOF`);
    }
  });

  it("reads every typed glyph and reserved code unit exactly as it reads a character outside the literal class", () => {
    let refused = 0;
    fc.assert(fc.property(commandLine.filter((line) => line.includes("∗") || line.includes("≡")), (line) => {
      readsGlyphsAsLiteral(line);
      const kinds = decisionKinds(line);
      if (kinds.state !== "allow" || kinds.subagent.some((rule) => rule !== "allow")) refused++;
    }), { numRuns: 150 });
    // Not vacuous: many of the lines are refused or blocked somewhere.
    expect(refused).toBeGreaterThan(50);
  }, 60_000);

  it("still reads a substitution's output as unknown text, which may complete a guarded path", () => {
    expect(guardDecisions("rm -rf .claude/stat$(printf e)").state.kind).toBe("block");
    expect(guardDecisions("rm -rf /tmp/claude-sub$(printf agents)").subagent.map((decision) => decision.kind))
      .toEqual(["refuse", "refuse", "refuse"]);
    expect(decisionKinds("rm -rf .claude/stat∗")).toEqual(decisionKinds("rm -rf .claude/statö"));
    expect(decisionKinds("rm -rf /tmp/claude-sub∗")).toEqual(decisionKinds("rm -rf /tmp/claude-subö"));
  });

  it("shows a substitution's output as its glyph in a refusal", () => {
    const decisions = guardDecisions("rm -rf /tmp/claude-subagents/$(x) .claude/state/$(y)");
    expect(decisions.state.kind === "block" && decisions.state.message).toContain("Offending segment: \"rm -rf /tmp/claude-subagents/∗ .claude/state/∗\"");
    expect(decisions.subagent[0]).toEqual({
      kind: "refuse",
      refusal: { rule: "authority-path-write", segment: "rm -rf /tmp/claude-subagents/∗ .claude/state/∗", path: "/tmp/claude-subagents/∗" },
    });
  });

  it("shows a substitution's output as its glyph in every link of the state guard's chain", () => {
    const { state } = guardDecisions("echo $(x) | tee .claude/state/$(y)");
    expect(state.kind).toBe("block");
    const message = state.kind === "block" ? state.message : "";
    expect(message).toContain("Offending segment: \"tee .claude/state/∗\"");
    expect(message).toContain("In chain: \"echo ∗\" | \"tee .claude/state/∗\"");
    expect(message).not.toMatch(RESERVED_UNIT);
  });

  /** An ANSI-C escape bash decodes is outside text too: a glyph, a reserved code unit, or a code point no string holds. */
  it.each<[string, string]>([
    ["\\u2217", "\\u00f6"],
    ["\\u2261", "\\u00e9"],
    ["\\ufdd0", "\\ufffd"],
    ["\\ufdd1", "\\ufffd"],
    ["\\U110000", "\\ufffd"],
  ])("reads the escape `$'%s'` exactly as `$'%s'`, and never crashes", (escape, plain) => {
    const shapes: readonly ((spelled: string) => string)[] = [
      (spelled) => `rm -rf .claude/stat$'${spelled}'`,
      (spelled) => `cd $'${spelled}' && rm -rf state; cat .claude/state/f`,
      (spelled) => `cd $'${spelled}' && rm -rf ../claude-subagents`,
      (spelled) => `rm -rf /tmp/claude-sub$'${spelled}'`,
    ];
    for (const shape of shapes) {
      expect(() => guardDecisions(shape(escape))).not.toThrow();
      expect(decisionKinds(shape(escape)), shape(escape)).toEqual(decisionKinds(shape(plain)));
    }
  });

  it("reads a move to a known word as unknown, and a move to a typed `≡` as the move it is", () => {
    const toKnownWord = "cd \"$(cat <<'EOF'\nx\nEOF\n)\"";
    expect(decisionKinds(`${toKnownWord} && rm -rf state; cat .claude/state/f`).state).toBe("block");
    expect(decisionKinds("cd ≡ && rm -rf state; cat .claude/state/f").state).toBe("allow");
    expect(decisionKinds("cd ≡ && rm -rf state; cat .claude/state/f")).toEqual(decisionKinds("cd é && rm -rf state; cat .claude/state/f"));
    expect(decisionKinds("cd ≡ && rm -rf ../claude-subagents")).toEqual(decisionKinds("cd é && rm -rf ../claude-subagents"));
  });
});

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
      `${PAST_THE_SPELLING_CAP}T=/tmp; \\cd $T && rm -rf claude-subagents`,
      "allow", WRITES_EVERYWHERE,
    ],
    ["a target a quoted `cat` heredoc spells", "cd \"$(cat <<'EOF'\n.claude\nEOF\n)\" && rm -rf state; cat .claude/state/f", "block", ALLOWED],
    ["a physical `cd`", "cd -P .claude && rm -rf ../claude-subagents", "allow", ["allow", "authority-path-write", "allow"]],
    ["a quoted `$PWD` lead", "cd \"$PWD\"/x && rm -rf ../claude-subagents", "allow", ["allow", "authority-path-write", "allow"]],
  ])("follows %s: %j", (_drift, command, state, subagent) => {
    expect(decisionKinds(command)).toEqual({ state, subagent });
  });
});

/**
 * ADR-0148: the state guard's front gate tests a glob token cut at the
 * word-ending metacharacters too, so a glob glued to `;`, `)` or `|` is the
 * glob bash reads. Every verdict the cut moved went toward block; these pin one
 * golden command of each glued position beside its spaced spelling, whose
 * state verdict it now equals.
 */
describe("the state guard cuts a glob at a metacharacter, and substitution output alone names nothing (ADR-0148)", () => {
  it.each<[string, string]>([
    ["f() { builtin .claude/stat*; }", "f() { builtin .claude/stat* ; }"],
    ["for T in /tmp/claude-sub*; do . $T; done", "for T in /tmp/claude-sub* ; do . $T; done"],
    ["read T < .l*; command $T", "read T < .l* ; command $T"],
    ["f() { pgrep -af $(find . -name x .l*); }", "f() { pgrep -af $(find . -name x .l* ); }"],
  ])("%j blocks as %j does", (command, spaced) => {
    expect(decisionKinds(command).state).toBe("block");
    expect(decisionKinds(command).state).toBe(decisionKinds(spaced).state);
  });

  /**
   * A word that is only a substitution's output names nothing guarded, as `$X`
   * names nothing. Every verdict this moved went toward allow and only the state
   * guard's: each was a line whose one reference was such a word, matched like
   * `*` against the one-segment guarded `.loom`. These pin everyday shapes
   * beside the same line spelled with a variable, whose state verdict was
   * already allow.
   */
  it.each<[string, string]>([
    ["npm test -- $(cat files)", "npm test -- $X"],
    ["eval \"$(cat /tmp/v)\"", "eval \"$X\""],
    ["cd \"$(cat dir)\" && echo x > notes.md", "cd \"$X\" && echo x > notes.md"],
    ["cd $(printf .claude) && rm -rf state", "cd $X && rm -rf state"],
  ])("%j allows as %j does", (command, variable) => {
    expect(decisionKinds(command).state).toBe("allow");
    expect(decisionKinds(command).state).toBe(decisionKinds(variable).state);
  });
});

/**
 * #378 and #315 (ADR-0147): a here-document an interpreter reads is that
 * interpreter's program, never shell lines, and a part of a word that an
 * unquoted metacharacter cuts off is a word of its own. These pin one command
 * of each kind of move the change made in the golden.
 */
describe("a here-document is its reader's program; a metacharacter cuts a word (ADR-0147)", () => {
  /**
   * Toward allow: each body was judged as shell lines. Each command now gets
   * exactly the decisions of the same program handed to the interpreter as
   * `-c` text, or of the same body with the text bash never expands in a
   * here-document spelled plainly. The state guard still reads an executing
   * body as shell, so its verdict holds.
   */
  it.each<[string, string, string, readonly string[]]>([
    // A quoted delimiter: the body is the program verbatim, as single-quoted `-c` text is.
    ["python3 - <<'EOF'\n$(rm -rf .claude/state)\nEOF", "python3 -c '$(rm -rf .claude/state)'", "block", ALLOWED],
    ["python3 - <<\"EOF\"\neval 'cat /opt/loom/mach$(printf ate)'\nEOF", "python3 -c \"eval 'cat /opt/loom/mach\\$(printf ate)'\"", "allow", ALLOWED],
    // bash runs no process substitution in a here-document: `>(…)` and `<(…)` are text.
    ["python3 - <<-EOF\nreadonly T=>(cp ~/x)\nEOF", "python3 - <<-EOF\nreadonly T=x\nEOF", "allow", ALLOWED],
    ["python3 - <<-EOF\nlocal T=<(pwd)\nEOF", "python3 - <<-EOF\nlocal T=x\nEOF", "allow", ALLOWED],
  ])("%j is judged as %j", (command, respelling, state, subagent) => {
    expect(decisionKinds(command)).toEqual({ state, subagent });
    expect(decisionKinds(command)).toEqual(decisionKinds(respelling));
  });

  /** Toward block: code naming a protected path, its ancestor or an authority route, and a word a metacharacter cut. */
  it.each<[string, string, string, readonly string[]]>([
    ["code naming a protected path", "python3 - <<\"EOF\"\nmv $@ >> ${IFS?/tmp/claude-subagents/x.evidence.jsonl}\nEOF", "allow", WRITES_EVERYWHERE],
    ["code naming a run", "python3 - <<EOF\nbuiltin cd >(uniq /audits/run-1)\nEOF", "allow", ["authority-path-write", "authority-path-write", "allow"]],
    ["code naming a hook route", "python3 - << EOF\nbun /opt/loom/engine/src/cli.ts subagent-stop x\nEOF", "allow", ["interpreter-authority-code", "interpreter-authority-code", "interpreter-authority-code"]],
    ["a word an unquoted paren cuts", "/(JZ2", "allow", WRITES_EVERYWHERE],
  ])("refuses %s: %j", (_kind, command, state, subagent) => {
    expect(decisionKinds(command)).toEqual({ state, subagent });
  });
});

/**
 * #315 (ADR-0150): an interpreter's inline programs are read by its own option
 * grammar, and a word that holds one is code, never a path argument of its
 * segment. The one verdict this moved stayed a refusal in every context: the
 * `node -e` program `/tmp` is no longer judged as a path, so the line's first
 * refusal is the nested harness it runs. The fail-opens the grammar closed
 * (`perl -lne`, `python3 -Sc`, `perl -e a -e b`, …) are pinned in
 * bash-guard-friction.test.ts; none was in the golden.
 */
describe("an interpreter's inline program is code, never a path argument (ADR-0150)", () => {
  it("still refuses the moved line, under the rule the rest of the line earns", () => {
    const command = "( pi $(sort -o src/'a.ts') /tmp/audits/ru'n-1' 1> $(printf .loom | node -e /tm'p' \"x\" 2>&1${T=./forge.sh} ) | python3 - <<EOF\n$(rm -rf .claude/state)\nEOF";
    expect(decisionKinds(command).subagent).toEqual(["nested-harness", "authority-path-write", "nested-harness"]);
  });
});
