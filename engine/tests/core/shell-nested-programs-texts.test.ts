/**
 * The texts that core/shell-nested-programs says a line hands to a program, and
 * what it costs to find them.
 *
 * Quick, so that the Change Gate can ask it about a mutant of that module. How
 * the guards judge those texts is `shell-nested-programs.test.ts`'s.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { guardStateFileDecision } from "../../src/core/guard-state-file";
import { argumentCommands } from "../../src/core/shell-argument-commands";
import { splitHeredocs } from "../../src/core/shell-heredoc";
import { readingBudget } from "../../src/core/shell-match-views";
import { lineTexts as textsWithin, nestedShellTexts, trapActions, wordPrograms, type HandedText } from "../../src/core/shell-nested-programs";
import { quoteShellArgument as single } from "../../src/core/shell-quoting";
import { scanSubstitutions } from "../../src/core/shell-substitution";
import { OPAQUE_PART, renderWordParts } from "../../src/core/shell-word-parts";
import { decideSubagentAuthority, readAuthorityLine } from "../../src/core/subagent-authority";
import { PROTECTED_DIR_CONTEXT } from "../fixtures/authority-context";
import { finished } from "../fixtures/finished-bash";
import { GNU_XARGS_AND_SED } from "../fixtures/gnu-tools";
import { defaultGuardedLocations, GUARDED, guardDecision } from "../fixtures/guard-decision";

/** The texts of `line`, on a budget of its own. */
const lineTexts = (line: Parameters<typeof textsWithin>[0]) => textsWithin(line, readingBudget());
/** What a word holds in the place of a substitution. */
const output = renderWordParts([OPAQUE_PART]);
/** A segment with the substitutions that stand in it. */
const holding = (text: string, ...bodies: readonly string[]) => ({ text, bodies, documents: [] });
/** A pipe-chain of `segments`, none of which holds a substitution. */
const chainOf = (...segments: readonly string[]) => segments.map((text) => holding(text));
/** What `lineTexts` spends on `line`. */
const spentOnTexts = (line: Parameters<typeof textsWithin>[0]): number => {
  const budget = readingBudget(), whole = budget.charactersLeft;
  textsWithin(line, budget);
  return whole - budget.charactersLeft;
};

describe("what xargs reads is a program, unless its command can run nothing", () => {
  /** Does the detailed reading take the stdin of `reader` for a program? The answer is one for a pipe, a here-string and a here-document. */
  const isProgram = (reader: string): boolean => {
    const { bodies } = scanSubstitutions(reader, () => [OPAQUE_PART]);
    const [, piped] = lineTexts([[{ text: "echo a", bodies: [], documents: [] }, { text: reader, bodies, documents: [] }]]).chains[0];
    const [given] = lineTexts([[{ text: `${reader} <<<a`, bodies, documents: [] }]]).chains[0];
    const answers = [piped.stdin !== null, given.stdin !== null, splitHeredocs(`${reader} <<'E'\na\nE`).bodies.length > 0];
    expect(new Set(answers).size, `${reader}: ${answers}`).toBe(1);
    return answers[0];
  };

  /** Forms of `xargs` whose command may run a word it is given, and those whose command runs none. */
  const RUNNING = [
    "xargs bash", "xargs -n1 bash", "xargs -d '\\n' sh", "xargs -0 bash -c", "xargs -d '\\n' -n1 bash -c", "xargs -I{} sh -c '{}'", "xargs -I{} sh -c 'wc -l {}'",
    "xargs -I% sh -c 'wc -l %'", "xargs -i sh -c 'wc -l {}'", "xargs -d '\\n' sh -c 'eval \"$@\"' _", "xargs sh -c '\"$@\"' _", "xargs sh -c '$0 $1'",
    "xargs -d '\\n' sh -c 'sh -c \"$1\"' _", "xargs env", "xargs env cat", "xargs -d '\\n' env bash", "xargs nohup", "xargs timeout 5", "xargs nice", "xargs find", "xargs xargs",
    "xargs -d '\\n' xargs", "xargs -d '\\n' sed -n", "xargs -d '\\n' sed -n x", "xargs -I{} {}", "xargs -I% %", "xargs -Ia cat", "xargs -I cat cat", "xargs --replace=cat cat", "xargs -0Jt cat",
    "xargs ./cat", "xargs $x", "sudo xargs bash", "xargs grep -l x $(bash)",
  ];
  const READING = [
    "xargs", "xargs -0", "xargs grep -l x", "xargs -d '\\n' grep -n x", "xargs -r grep x", "xargs cat", "xargs c\\at", "xargs ls -la", "xargs wc -l", "xargs head -5", "xargs tail -n 2",
    "xargs -I{} grep x {}", "xargs -I {} cat {}", "xargs -I% cat %", "xargs -n1 dirname", "sudo xargs grep x",
  ];

  it.each(RUNNING)("a program: %s", (reader) => {
    expect(isProgram(reader)).toBe(true);
    expect(guardDecision(`echo ${single(`rm -rf ".claude"/state`)} | ${reader}`)).toBe("block");
  });

  it.each(READING)("arguments: %s", (reader) => {
    expect(isProgram(reader)).toBe(false);
    const line = `git ls-files | grep -vE "^(docs/|\\.claude/(plans|state)/)" | ${reader} | head -5`;
    expect(decideSubagentAuthority(line, PROTECTED_DIR_CONTEXT).kind).toBe("allow");
  });

  /** Texts that touch `mark` when a shell, or a command that starts one, gets them as a program, an option or a name. */
  const payloads = (mark: string): readonly string[] => [
    `touch ${mark}`, `-c\ntouch ${mark}\n`, `-c 'touch ${mark}'`, `$(touch ${mark})`, `x; touch ${mark}`, `"; touch ${mark}; "`, `'; touch ${mark}; '`, `bash\n-c\ntouch ${mark}\n`,
    `-S\ntouch ${mark}\n`, `. -exec touch ${mark} ;`, `-e\n1e touch ${mark}\nx\n`, `--pre=touch ${mark}`, `touch\n${mark}\n`,
  ];

  it.skipIf(!GNU_XARGS_AND_SED)("GNU xargs runs none of what those get that count as reading, and some of what others get", () => {
    const directory = mkdtempSync(join(tmpdir(), "loom-xargs-"));
    const mark = join(directory, "ran");
    const isRun = (reader: string): boolean => payloads(mark).some((input) => {
      rmSync(mark, { force: true });
      finished("bash", reader, input, directory);
      return existsSync(mark);
    });
    try {
      writeFileSync(join(directory, "x"), "x\n");
      expect(READING.filter((reader) => !reader.startsWith("sudo")).filter(isRun)).toEqual([]);
      expect(["xargs bash", "xargs -I{} sh -c 'wc -l {}'", "xargs env", "xargs find", "xargs -d '\\n' sed -n"].filter((reader) => !isRun(reader))).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("the texts one command hands to a shell", () => {
  const shown = (one: HandedText): string => (one.kind === "literal" ? one.text : one.kind === "file" ? `file ${one.word}` : `unread ${one.source}: ${one.reason}`);
  const shellTexts = (line: Parameters<typeof nestedShellTexts>[0]): readonly string[] => nestedShellTexts(line, readingBudget()).map(shown);
  /** What reaches a shell from the pipe that `segment` writes into. */
  const printed = (segment: string): readonly string[] => (lineTexts([chainOf(segment, "bash")]).chains[0][1].stdin?.texts ?? []).map(shown);

  it("reads the words of a command as the shell that gets them does", () => {
    expect(wordPrograms(`bash -c "rm \\"a\\"/b"`)).toEqual([`rm "a"/b`]);
    expect(wordPrograms(`eval rm '"a"/b'`)).toEqual([`rm "a"/b`]);
    expect(wordPrograms(`xargs -n 1 sh -c 'rm "a"/b'`)).toEqual([`sh -c 'rm "a"/b'`]);
    expect(wordPrograms("rm a")).toEqual([]);
  });

  it("tells what runs later from what runs where the segment stands", () => {
    const later = (...segments: readonly string[]) => lineTexts([chainOf(...segments)]).later;
    const action = { kind: "literal", text: "rm a", source: "the action of a trap" };
    expect(later("trap 'rm a' EXIT")).toEqual([action]);
    expect(later("then trap 'rm a' EXIT")).toEqual([action]);
    expect(later("do g() { trap 'rm a' EXIT")).toEqual([action]);
    expect(later("bash -c 'rm a'")).toEqual([]);
    expect(later("echo 'rm a'", "bash")).toEqual([]);
    expect(shellTexts([chainOf("do bash -c 'rm a'"), chainOf("f() { echo 'rm b'", "sh")])).toEqual(["rm a", "rm b"]);
  });

  it("says what each segment's stdin gives the program that reads it, a file by the word that names it", () => {
    const stdin = (...segments: readonly string[]) => lineTexts([chainOf(...segments)]).chains[0].map((texts) => texts.stdin);
    expect(stdin("cat a.sh 'b c.sh'", "bash")).toEqual([null, { reader: "shell", texts: [{ kind: "file", word: "a.sh" }, { kind: "file", word: "b c.sh" }] }]);
    expect(stdin("echo 'rm a'", "tee b", "python3")).toEqual([null, null, { reader: "code", texts: [
      { kind: "literal", text: "rm a", source: `the output of "echo 'rm a'"` }, { kind: "literal", text: "b", source: `the output of "tee b"` },
    ] }]);
    expect(stdin("sh <<<'rm a' <b")).toEqual([{ reader: "shell", texts: [{ kind: "literal", text: "rm a", source: "a here-string" }, { kind: "file", word: "b" }] }]);
    expect(stdin("echo 'rm a'", "bash x.sh")).toEqual([null, null]);
    const many = Array.from({ length: 9 }, (_, index) => `f${index}`);
    expect(stdin(`cat ${many.slice(1).join(" ")}`, "sh")[1]?.texts).toHaveLength(8);
    expect(stdin(`cat ${many.join(" ")}`, "sh")[1]?.texts).toMatchObject([{ kind: "unread" }]);
    expect(printed("cat < a.sh")).toContain("file a.sh");
    expect(printed("wc < a.sh")).toEqual([]);
  });

  it("gives each program of a pipe what was written since the last of its kind read from it", () => {
    const stdin = (...segments: readonly string[]) => lineTexts([chainOf(...segments)]).chains[0].map((texts) => texts.stdin?.texts.map(shown) ?? null);
    expect(stdin("echo a", "bash", "echo b", "sh")).toEqual([null, ["a"], null, ["b"]]);
    expect(stdin("echo a", "python3", "sh")).toEqual([null, ["a"], ["a"]]);
  });

  it("gives a pipe what a substitution prints where its output stands in the command that writes", () => {
    const given = (...bodies: readonly string[]) => (text: string) =>
      lineTexts([[holding(text, ...bodies), holding("bash")]]).chains[0][1].stdin?.texts.map(shown);
    expect(given("echo 'rm a'")(`echo "x ${output}"`)).toEqual([`x ${output}`, "rm a"]);
    expect(given("echo 'rm a'")("echo x")).toEqual(["x"]);
  });

  it("takes what a loop reads for a program only where a command of it runs what one of it read", () => {
    const later = (...line: readonly (readonly string[])[]) => shellTexts(line.map((chain) => chainOf(...chain)));
    const loop = (first: string, second: string) => later(["echo 'rm a'", `while ${first}`], [`do ${second}`], ["done"]);
    expect(loop("read -r x", `eval "$x"`)).toContain("rm a");
    expect(loop("read -r x", "ls")).not.toContain("rm a");
    // `xargs ls` keeps nothing of what it reads, and runs none of what another command read.
    expect(loop("xargs ls", `eval "$x"`)).not.toContain("rm a");
    expect(loop("read -r x", "xargs ls")).not.toContain("rm a");
  });

  it("reads every form of a redirect to stdin, and none to another descriptor", () => {
    const given = (redirect: string) => lineTexts([[holding(`bash ${redirect}`, "echo 'rm a'")]]).chains[0][0].stdin?.texts.map(shown);
    expect(given(`<<< "x ${output}"`)).toEqual([`x ${output}`, "rm a"]);
    expect(given(`< ${output}`)).toEqual([`file ${output}`, "rm a"]);
    expect(given(`<> ${output}`)).toEqual([`file ${output}`, "rm a"]);
    expect(given("0<b")).toEqual(["file b"]);
    expect(given("<&3")).toEqual(["unread its stdin: it is a copy of the descriptor 3"]);
    for (const none of ["", "3<b", "4<&3", "<&-", "0<&0", "> b", "2>&1"]) expect(given(none), none).toEqual([]);
  });

  it("follows a call of the line's own functions where a shell of the line reads its stdin, or the call names one", () => {
    const later = (...line: readonly (readonly string[])[]) => shellTexts(line.map((chain) => chainOf(...chain)));
    expect(later(["f() { bash"], ["}"], ["echo 'rm a'", "f"])).toEqual(["rm a"]);
    expect(later(["f() { bash"], ["}"], ["f <<<'rm a'"])).toEqual(["rm a"]);
    expect(later([`f() { "$@"`], ["}"], ["echo 'rm a'", "f sh"])).toEqual(["rm a"]);
    expect(later([`f() { "$@"`], ["}"], ["echo 'rm a'", "f wc"])).toEqual([]);
    expect(later(["f() { bash x.sh"], ["}"], ["echo 'rm a'", "f"])).toEqual([]);
    expect(later(["f() { bash"], ["}"], ["echo 'rm a'", "g"])).toEqual([]);
  });

  it("follows what an exec gives every command after it", () => {
    const later = (...line: readonly (readonly string[])[]) => shellTexts(line.map((chain) => chainOf(...chain)));
    expect(later(["exec <<<'rm a'"], ["bash"])).toEqual(["rm a"]);
    expect(later(["bash"], ["exec <<<'rm a'"])).toEqual([]);
    expect(later(["exec 3>b"], ["bash"])).toEqual([]);
  });

  it("hands what a line prints through a compound to each shell of it, and a line without one nothing", () => {
    const words = (line: readonly (readonly string[])[]) => lineTexts(line.map((chain) => chainOf(...chain))).later.map(shown);
    // The words of a program that is no printer count here as they do in a pipe of their own.
    expect(words([["{ echo 'rm a'"], ["cat b.sh"], ["cat <<<'rm c'"], ["node 'rm d'"], ["}", "bash"]])).toEqual(["rm a", "file b.sh", "rm c", "rm d"]);
    expect(words([["echo 'rm a'"], ["{ ls"], ["}", "wc"], ["bash"]])).toEqual(["rm a"]);
    expect(words([["{ echo 'rm a'"], ["}", "wc"]])).toEqual([]);
    expect(words([["{ echo 'rm a'"], ["}"], ["ls", "bash"]])).toEqual([]);
    expect(words([["while true"], ["do bash"], ["done <<<'rm a' <b"]])).toEqual(["rm a", "file b"]);
    expect(words([["fixture 'rm a'", "sh"]])).toEqual([]);
  });

  it("takes for a compound's stdin only the redirect behind its end, and for its output no file a command only reads", () => {
    const words = (line: readonly (readonly string[])[]) => lineTexts(line.map((chain) => chainOf(...chain))).later.map(shown);
    expect(words([["if read T < a"], ["then ls"], ["fi"], ["bash"]])).toEqual([]);
    expect(words([["{ read T < a"], ["}"], ["bash"]])).toEqual([]);
    for (const end of ["fi", "done", "esac", "}", "} }", "true)", "(true)"]) expect(words([["bash"], [`${end} < a`]]), end).toEqual(["file a"]);
    expect(words([["bash"], ["donee < a"], ["echo ${x} < a"]])).toEqual([]);
    expect(words([["{ touch b < a"], ["tee c <<<'rm d'"], ["}", "bash"]])).toEqual(["b", "c", "rm d"]);
  });

  it("feeds through a compound only a shell that the pipe or the redirect reaches", () => {
    const later = (...line: readonly (readonly string[])[]) => lineTexts(line.map((chain) => chainOf(...chain))).later;
    // The pipe ends within the subshell, enters none, leaves the opening of a function, or stands behind the shell.
    expect(later(["(bash"], ["echo 'rm a')"], ["(ls", "sed b)"])).toEqual([]);
    expect(later(["r() { sed a", "bash"], ["echo 'rm b'"], ["}"])).toEqual([]);
    expect(later(["bash"], ["{ echo 'rm a'"], ["}", "wc"])).toEqual([]);
    // No shell stands on the line at all.
    expect(later(["{ cat"], ["} < a"])).toEqual([]);
    // The shell runs after the loop that is given the file.
    expect(later(["while read f"], ["do ls"], ["done < a"], ["bash"])).toEqual([]);
    for (const open of ["{ ls", "(ls", "while ls", "until ls", "if ls", "for a in b", "select a in b", "case a in b) ls", "! { ls"]) {
      expect(later(["echo 'rm a'", open], ["bash"])[0], open).toMatchObject({ text: "rm a" });
    }
    for (const word of ["format ls", "ls while", "do ls"]) expect(later(["echo 'rm a'", word], ["bash"]), word).toEqual([]);
  });

  it("takes the braces of a parameter for no group", () => {
    const later = (...line: readonly (readonly string[])[]) => lineTexts(line.map((chain) => chainOf(...chain))).later;
    expect(later(["echo 'rm a'", "ls ${x}"], ["bash"])).toEqual([]);
    expect(later(["echo 'rm a'", "{ ls ${x}"], ["bash"])[0]).toMatchObject({ text: "rm a" });
  });

  it("reads the command line env splits, and no option of the command env runs", () => {
    expect(wordPrograms(`env -S 'rm "a"/b' c`)).toEqual([`rm "a"/b c`]);
    expect(wordPrograms(`env -C d --unset=A -u B X=1 -iS'rm a'`)).toEqual(["rm a"]);
    expect(wordPrograms(`env --split-string 'rm a'`)).toEqual(["rm a"]);
    expect(wordPrograms("env A=1 ls -S a")).toEqual([]);
    expect(wordPrograms("env -- ls -S a")).toEqual([]);
    expect(wordPrograms("sudo -S ls a")).toEqual([]);
    expect(wordPrograms(`env -i --spl 'rm "a"' b`)).toEqual([`rm "a" b`]);
    expect(wordPrograms(`env --split="rm a=b"`)).toEqual(["rm a=b"]);
    expect(wordPrograms("env --unset=S ls a")).toEqual([]);
    expect(wordPrograms(`env -S 'env -S "rm a"'`)).toEqual([`env -S "rm a"`]);
  });

  it("runs what follows the -- of eval, and a -- that is a word of its text", () => {
    expect(wordPrograms(`eval -- 'rm "a"'`)).toEqual([`rm "a"`]);
    expect(wordPrograms("eval rm -- a")).toEqual(["rm -- a"]);
    expect(wordPrograms("eval --")).toEqual([""]);
    // What it binds counts too: after an alias no name on the line is trusted as a read.
    for (const evaluated of [`eval -- 'alias cat=rm'`, `eval alias cat=rm`, `eval -- "$x"`]) expect(guardDecision(`${evaluated}; cat ${GUARDED}`), evaluated).toBe("block");
    for (const evaluated of ["eval -- 'ls a'", "eval --", "eval"]) expect(guardDecision(`${evaluated}; cat ${GUARDED}`), evaluated).toBe("allow");
  });

  it("takes a trap's action, and nothing from another command", () => {
    expect(trapActions(`trap -- 'rm "a"' EXIT`)).toEqual([`rm "a"`]);
    expect(trapActions("trap")).toEqual([]);
    expect(trapActions("echo 'rm a' EXIT")).toEqual([]);
  });

  it("prints what echo and printf make of their words, and the words of another command in both readings of its quotes", () => {
    expect(printed(`echo "rm \\"a\\""`)).toEqual([`rm "a"`]);
    expect(printed(`node "rm \\"a\\""`)).toEqual([`rm \\"a\\"`, `rm "a"`]);
    expect(printed("cat <<<'rm a'")).toContain("rm a");
    for (const nothing of ["echo", "echo -n", "printf %s", "printf"]) expect(printed(nothing), nothing).toEqual([]);
    expect(printed("tee -- %s a")).toEqual(["-- %s a"]);
    // printf's format is used again for each word, so each is a line of its own.
    expect(printed("printf '%s\\n' true 'rm a'")).toEqual(["true\nrm a\n"]);
    expect(printed("printf 'rm %s' a")).toEqual(["rm a"]);
    expect(printed("printf %f 1")).toEqual([expect.stringMatching(/^unread the output of "printf %f 1"/)]);
  });

  it("gives a shell what is piped or handed to it, and a program with its own words none of it", () => {
    const from = (chain: readonly string[]) => shellTexts([chainOf(...chain)]);
    expect(from(["echo 'rm a'", "bash"])).toEqual(["rm a"]);
    expect(from(["echo 'rm a'", "bash x.sh"])).toEqual([]);
    expect(from(["echo 'rm a'", "wc -l"])).toEqual([]);
    expect(from(["bash <<<'rm a'"])).toEqual(["rm a"]);
    expect(from(["cat notes.txt", "bash"])).toEqual([]);
    expect(from(["echo 'rm a'", "python3"])).toEqual([]);
  });

  it("launches from its own launchers only", () => {
    expect(argumentCommands("find", [".", "-exec", "rm", "a", ";"])).toEqual([["rm", "a"]]);
    expect(argumentCommands("grep",[".", "-exec", "rm", "a", ";"])).toEqual([]);
  });

  it("takes what a substitution prints where its output is in a program or is the script", () => {
    const from = (text: string) => shellTexts([[holding(text, "echo 'rm a'", "ls b")]]);
    for (const segment of [`bash -c "${output}"`, `bash -c "cd c; ${output}"`, `eval ${output}`, `bash ${output}`, `. ${output}`, `bash < ${output}`, `bash <<<${output}`]) {
      expect(from(segment), segment).toContain("rm a");
      expect(from(segment), segment).not.toContain("b");
    }
    for (const segment of [`bash x.sh ${output}`, `bash x${output}`, `cat ${output}`, `cat < ${output}`]) expect(from(segment), segment).not.toContain("rm a");
    // Past the depth that is read, what one prints is not told, and that is said.
    const nested = Array.from({ length: 12 }).reduce<string>((inner) => `echo "$(${inner})"`, "echo 'rm a'");
    expect(shellTexts([[holding(`eval ${output}`, nested)]])).toContain("unread the output of a substitution: it is nested too deeply");
    // Each shell runs what its own substitutions print.
    expect(shellTexts([[holding(`eval ${output}`, "ls b")], [holding(`echo ${output}`, "echo 'rm a'")]])).not.toContain("rm a");
  });
});

describe("what reading the nested texts costs", () => {
  it("is paid for each character that is printed, however short the line that prints it, and ends with the budget", () => {
    const lines = (count: number) => Array.from({ length: count }, () => chainOf("printf '%60000d' 1", "bash"));
    expect(spentOnTexts(lines(1))).toBeGreaterThanOrEqual(60_000);
    expect(spentOnTexts(lines(10))).toBeGreaterThanOrEqual(600_000);
    const budget = { charactersLeft: 100_000 };
    textsWithin(lines(1_000), budget);
    // The one that finds too little left is the last that is printed.
    expect(budget.charactersLeft).toBeGreaterThan(-200_000);
  });

  it("is paid for a substitution at each depth it is read at", () => {
    // No command in it is a printer, so nothing is paid for being printed.
    const nested = (levels: number): string => Array.from({ length: levels }).reduce<string>((inner) => `ls "$(${inner})"`, `ls ${"a".repeat(5_000)}`);
    const line = (levels: number) => [[holding(`eval ${output}`, nested(levels))]];
    expect(spentOnTexts(line(5)) - spentOnTexts(line(1))).toBeGreaterThanOrEqual(4 * 5_000);
    const printed = (left: number): readonly HandedText[] => nestedShellTexts([[holding(`eval ${output}`, "echo a; echo b")]], { charactersLeft: left });
    expect(printed(100).map(({ kind }) => kind)).not.toContain("unread");
    expect(printed(0)).toContainEqual({ kind: "unread", source: "the rest of this command", reason: "it is too much to read" });
  });

  it("does not grow with the square of a line of many shells, each with a substitution", () => {
    // Reading what every substitution prints once for each shell would make eight times the shells sixty-four times the work.
    const line = (shells: number): string => Array.from({ length: shells }, (_, index) => `eval "$(echo 'ls ${index + 100}')"`).join("; ");
    const spentBy = (decide: (command: string, budget: ReturnType<typeof readingBudget>) => string) => (shells: number): number => {
      const budget = readingBudget();
      const before = budget.charactersLeft;
      expect(decide(line(shells), budget)).toBe("allow");
      return before - budget.charactersLeft;
    };
    const state = spentBy((command, budget) => guardStateFileDecision(command, defaultGuardedLocations(), budget).kind);
    const authority = spentBy((command, budget) => readAuthorityLine(command, PROTECTED_DIR_CONTEXT, budget).decision().kind);
    for (const spent of [state, authority]) expect(spent(80) / spent(10)).toBeLessThan(12);
  }, 60_000);

  it("does not open a text that names nothing and hides nothing, however deeply it nests", () => {
    // Past its reading budget the state-file guard refuses, so needless work is a false refusal.
    const nested = (levels: number, inner: string): string => `${"echo $((".repeat(levels)}${inner}${"))".repeat(levels)}`;
    for (const levels of [8, 198, 400]) expect(guardDecision(nested(levels, "1")), String(levels)).toBe("allow");
    expect(guardDecision(nested(400, `rm ${GUARDED}`))).toBe("block");
    // Where the line may run a text, what is not read may be one (core/shell-loose-texts).
    expect(guardDecision(`${"eval ".repeat(5)}ls`)).toBe("allow");
    for (const command of ["ls", `rm ${GUARDED}`]) expect(guardDecision(`${"eval ".repeat(8)}${command}`), command).toBe("block");
  }, 60_000);

  it("reads one text once, however many ways the line reaches it", () => {
    // Each level hands its text on as a substitution's body, as what it prints and from both spellings of its line.
    const level = (text: string): string => `eval "$(echo ${single(text)})"`;
    const deep = Array.from({ length: 5 }).reduce<string>(level, `ls 'a' ${"b ".repeat(2_000)}`);
    expect(guardDecision(deep)).toBe("allow");
  }, 60_000);
});
