/**
 * A command is judged alike wherever a line hands it to a shell: typed, or as
 * the text of a `bash -c`, an `eval`, a trap, a here-string and every other
 * route of core/shell-nested-programs, at any depth.
 *
 * The table is routes × spellings × protected paths, for both Bash guards. What
 * is expected of a route is the answer to the typed line, which is asserted to
 * be a refusal for each write, so no row holds by both sides being allowed.
 */
import { describe, expect, it } from "vitest";
import { guardStateFileDecision } from "../../src/core/guard-state-file";
import {
  deferredShellTexts,
  hereStrings,
  inputRedirectFiles,
  launchedCommands,
  literalOutputs,
  nestedShellTexts,
  trapActions,
  wordPrograms,
} from "../../src/core/shell-nested-programs";
import { OPAQUE_PART, renderWordParts } from "../../src/core/shell-word-parts";
import { decideSubagentAuthority } from "../../src/core/subagent-authority";
import { PROTECTED, PROTECTED_DIR_CONTEXT } from "../fixtures/authority-context";
import { defaultGuardedLocations, GUARDED, guardDecision } from "../fixtures/guard-decision";

const single = (text: string): string => `'${text.replace(/'/g, "'\\''")}'`;
const double = (text: string): string => `"${text.replace(/[\\$`"]/g, "\\$&")}"`;

/** Every way a line hands `text` to a shell of its own. */
const ROUTES: readonly (readonly [name: string, line: (text: string) => string])[] = [
  ["bash -c", (text) => `bash -c ${single(text)}`],
  ["bash -c in double quotes", (text) => `bash -c ${double(text)}`],
  ["sh -c", (text) => `sh -c ${single(text)}`],
  ["bash -ec", (text) => `bash -ec ${single(text)}`],
  ["bash -o pipefail -c", (text) => `bash -o pipefail -c ${single(text)}`],
  ["env bash -c", (text) => `env A=1 bash -c ${single(text)}`],
  ["timeout bash -c", (text) => `timeout 5 bash -c ${single(text)}`],
  ["eval", (text) => `eval ${single(text)}`],
  ["eval in double quotes", (text) => `eval ${double(text)}`],
  ["a here-document", (text) => `bash <<'E'\n${text}\nE`],
  ["a here-document through cat", (text) => `cat <<'E' | bash\n${text}\nE`],
  ["a here-string", (text) => `bash <<<${single(text)}`],
  ["a here-string in double quotes", (text) => `bash <<< ${double(text)}`],
  ["a here-string through cat", (text) => `cat <<<${single(text)} | bash`],
  ["a process substitution of a here-string", (text) => `bash <(cat <<<${single(text)})`],
  ["echo piped to a shell",(text) => `echo ${single(text)} | bash`],
  ["echo in double quotes piped to a shell", (text) => `echo ${double(text)} | bash`],
  ["printf piped through cat", (text) => `printf '%s\\n' ${single(text)} | cat | sh`],
  ["a trap", (text) => `trap ${single(text)} EXIT`],
  ["a trap after --", (text) => `trap -- ${double(text)} EXIT INT`],
  ["a process substitution", (text) => `bash <(echo ${single(text)})`],
  ["a sourced process substitution", (text) => `source <(echo ${single(text)})`],
  ["a process substitution on stdin", (text) => `bash < <(echo ${single(text)})`],
  ["eval of what echo prints", (text) => `eval "$(echo ${single(text)})"`],
  ["bash -c that ends in what echo prints", (text) => `bash -c "true; $(echo ${single(text)})"`],
  ["bash -c of a here-document", (text) =>`bash -c "$(cat <<'E'\n${text}\nE\n)"`],
  ["xargs sh -c", (text) => `echo z | xargs -I{} sh -c ${single(text)}`],
  ["find -exec sh -c", (text) => `find . -exec sh -c ${single(text)} \\;`],
  ["env -S", (text) => `env -S ${single(text)}`],
  ["env -S behind options", (text) => `nice -n 5 env -i -u A B=1 -S ${single(text)}`],
  ["env --split-string=", (text) => `env --split-string=${single(text)}`],
  ["env -vS, fused", (text) => `env -vS${single(text)}`],
  ["a function's first command", (text) => `f() { bash -c ${single(text)}; }; f`],
  ["a here-string in a function", (text) => `function f { bash <<<${single(text)}; }; f`],
  ["a pipe in a function", (text) => `f() { echo ${single(text)} | sh; }; f`],
  ["a trap in a function", (text) => `f() { trap ${single(text)} EXIT; }; f`],
  ["a process substitution in a function", (text) => `f() { bash <(echo ${single(text)}); }; f`],
  ["a loop", (text) => `for i in 1; do trap ${single(text)} EXIT; done`],
  ["a case arm", (text) => `case a in a) eval ${single(text)};; esac`],
  ["a then branch", (text) => `if true; then eval ${single(text)}; fi`],
  ["a substitution", (text) => `echo "$(bash -c ${single(text)})"`],
  ["bash -c in bash -c", (text) => `bash -c ${single(`bash -c ${single(text)}`)}`],
  ["eval in a trap in sh -c", (text) => `sh -c ${single(`trap ${single(`eval ${single(text)}`)} EXIT`)}`],
  ["after another command", (text) => `npm test && bash -c ${single(text)}`],
];

/** `path` spelled so that bash still reads `path`, or a path to the same place. */
const SPELLINGS: readonly (readonly [name: string, spell: (path: string) => string])[] = [
  ["plain", (path) => path],
  ["single quotes", (path) => `'${path}'`],
  ["double quotes", (path) => `"${path}"`],
  ["quotes around its start", (path) => `"${path.slice(0, 5)}"${path.slice(5)}`],
  ["quotes around its end", (path) => `${path.slice(0, -3)}'${path.slice(-3)}'`],
  ["empty quotes inside", (path) => `${path.slice(0, 3)}""${path.slice(3)}`],
  ["a backslash", (path) => `${path.slice(0, 3)}\\${path.slice(3)}`],
  ["ANSI-C quotes", (path) => `$'${path}'`],
  ["an ANSI-C escape", (path) => `$'\\x${path.charCodeAt(0).toString(16)}${path.slice(1)}'`],
  ["quoted parts side by side", (path) => `'${path.slice(0, 4)}'"${path.slice(4)}"`],
  ["a split and a . segment", (path) => `${path.slice(0, 3)}''${path.slice(3).replace("/", "/./")}`],
  ["a split and a .. segment", (path) => `${path.slice(0, 3)}''${path.slice(3).replace("/", "/x/../")}`],
];

const WRITES: readonly ((path: string) => string)[] = [
  (path) => `rm -rf ${path}`,
  (path) => `mv ${path} aside`,
  (path) => `echo x > ${path}`,
];

/** The writes to `path` in every spelling, by the spelling's name. */
const writesTo = (path: string) =>
  SPELLINGS.flatMap(([name, spell]) => WRITES.map((write) => [name, write(spell(path))] as const));

/** Each write to `path` that `refuses` turns down when typed and lets through on the route, or lets through typed. */
const letThrough = (path: string, line: (text: string) => string, refuses: (command: string) => boolean): readonly string[] =>
  writesTo(path).flatMap(([, text]) => [text, line(text)].filter((command) => !refuses(command)));

describe("the state-file guard answers a nested shell's text as it answers the typed line", () => {
  const refuses = (command: string): boolean => guardDecision(command) === "block";
  const { subagentDir, machinesDir } = defaultGuardedLocations();
  const PATHS = [
    [".claude/state", "the state directory"], [".claude/state/", "the state directory with a slash after it"],
    [GUARDED, "the task graph"], [".claude/state/review-invocations.json", "the review invocations"],
    [subagentDir, "the subagent directory"], [`${subagentDir}/agent-1.jsonl`, "an evidence ledger"], [`${machinesDir}/impl.json`, "a machine definition"],
  ] as const;

  describe.each(ROUTES)("%s", (_name, line) => {
    it.each(PATHS)("%s", (path) => {
      expect(letThrough(path, line, refuses)).toEqual([]);
    });
  });

  it("names the nested command it refuses", () => {
    const refused = `rm -rf ".claude"/state`;
    expect(guardMessage(`npm test; bash -c '${refused}'`)).toContain(`Offending segment: ${JSON.stringify(refused)}`);
  });

  it("opens a nested text whose guarded name a substitution completes", () => {
    const joined = [".claude/sta$(echo te)", "$(echo .clau)de/state", ".claude/sta`echo te`", "`echo .clau`de/state"];
    for (const path of joined) {
      const typed = `rm -rf ${path}`;
      expect(guardDecision(typed), typed).toBe("block");
      for (const line of [`: $(${typed})`, `: \${x:?$(${typed})}`, `bash -c '${typed}'`, `: $(: $(${typed}))`]) {
        expect(guardDecision(line), line).toBe("block");
      }
    }
    expect(guardDecision("sh <<EOF\nls $(false)\nEOF || for o in `exec /opt/loom/mach$(printf e)`; do tee $o; done")).toBe(
      guardDecision("for o in `exec /opt/loom/mach$(printf e)`; do tee $o; done"),
    );
  });

  it.each([
    ["text before $(", ".claude/sta$(echo te)"],
    ["text after )", "$(echo .clau)de/state"],
    ["text before a backtick", ".claude/sta`echo te `"],
    ["text after a backtick", "`echo .clau `de/state"],
  ])("opens a text that shows no name, for a substitution joined to other text: %s", (_joint, path) => {
    // The text between shows no guarded name and holds no quote: only the joint says that a name may be made in it.
    expect(guardDecision(`: $(echo $(rm -rf ${path}))`)).toBe("block");
    expect(guardDecision(`: $(echo $(ls ${path}))`)).toBe("allow");
  });

  it("refuses a text nested deeper than it reads for a name it holds, or for quotes that may hide one", () => {
    const deep = (inner: string): string => `${"echo $(".repeat(8)}${inner}${")".repeat(8)}`;
    expect(guardDecision(deep("true"))).toBe("allow");
    expect(guardDecision(deep("rm -rf .claude/state"))).toBe("block");
    for (const hidden of [`rm -rf ".claude"/state`, "rm -rf '.claude'/state", "rm -rf .cl\\aude/state", `true "a"`, "true 'a'", "true \\a"]) {
      expect(guardDecision(deep(hidden)), hidden).toBe("block");
    }
  });

  it("judges a nested text on a line that only reads guarded state elsewhere", () => {
    expect(guardDecision(`cat ${GUARDED}; bash -c 'rm -rf ".claude"/state'`)).toBe("block");
    expect(guardDecision(`cat ${GUARDED}; bash -c 'ls ".claude"/state'`)).toBe("allow");
  });
});

describe("the authority guard answers a nested shell's text as it answers the typed line", () => {
  const refuses = (command: string): boolean => decideSubagentAuthority(command, PROTECTED_DIR_CONTEXT).kind === "refuse";

  it.each(ROUTES)("%s", (_name, line) => {
    expect(letThrough(PROTECTED, line, refuses)).toEqual([]);
  });

  it("judges a trap's action wherever the line may have moved by then", () => {
    const inside = { ...PROTECTED_DIR_CONTEXT, cwd: "/protected" };
    expect(decideSubagentAuthority(`trap 'rm d"i"r/x' EXIT`, inside).kind).toBe("refuse");
    expect(decideSubagentAuthority(`trap 'rm d"i"r/x' EXIT; cd /protected`, PROTECTED_DIR_CONTEXT).kind).toBe("refuse");
    expect(decideSubagentAuthority(`trap 'rm d"i"r/x' EXIT; cd /elsewhere`, PROTECTED_DIR_CONTEXT).kind).toBe("allow");
  });
});

describe("what only reads, or names nothing protected, stays allowed on every route", () => {
  const READS = [`ls ".claude"/state`, `cat '.claude'/state/notes.md | head -5`, `grep -c x .cl"aude"/state/notes.md 2>/dev/null`];
  const UNRELATED = [
    `npm test && echo "it's done"`, `rm -rf "$tmp"`, `echo "a b" > out.txt`, `echo '.claude' "/state"`, `git log --format='%h %s' -3`,
  ];
  /** Routes whose whole program is what a substitution prints: naming the state directory there is refused whatever the
   *  program does with it, in its plain spelling too. */
  const PRINTED_PROGRAMS: ReadonlySet<string> = new Set(["eval of what echo prints", "bash -c of a here-document"]);

  it.each(ROUTES)("%s", (name, line) => {
    const allowed = PRINTED_PROGRAMS.has(name) ? UNRELATED : [...READS, ...UNRELATED];
    expect(allowed.filter((text) => guardDecision(line(text)) !== "allow")).toEqual([]);
    expect([...READS, ...UNRELATED].filter((text) => decideSubagentAuthority(line(text), PROTECTED_DIR_CONTEXT).kind !== "allow")).toEqual([]);
  });

  it.each(ROUTES.filter(([name]) => PRINTED_PROGRAMS.has(name)))("%s refuses a program that names the state directory", (_name, line) => {
    expect(guardDecision(line("ls .claude/state"))).toBe("block");
    expect(guardDecision(line(READS[0]))).toBe("block");
  });

  it.each([
    "trap - EXIT", "trap '' INT", "trap -p", "trap", `trap 'rm -rf "$dir"' EXIT; dir=$(mktemp -d)`, `eval "$(ssh-agent -s)"`, `bash -c "$CMD"`,
    `bash -c "$(cat script.sh)"`, "source <(kubectl completion bash)", "env -S", "env -i", "eval", "bash -c", `echo "it's" | xargs -n1`, "f() { :; }; f",
  ])("%s", (command) => {
    expect(guardDecision(command)).toBe("allow");
    expect(decideSubagentAuthority(command, PROTECTED_DIR_CONTEXT).kind).toBe("allow");
  });
});

describe("the texts one command hands to a shell", () => {
  const output = renderWordParts([OPAQUE_PART]);

  it("reads the words of a command as the shell that gets them does", () => {
    expect(wordPrograms(`bash -c "rm \\"a\\"/b"`)).toEqual([`rm "a"/b`]);
    expect(wordPrograms(`eval rm '"a"/b'`)).toEqual([`rm "a"/b`]);
    expect(wordPrograms(`xargs -n 1 sh -c 'rm "a"/b'`)).toEqual([`sh -c 'rm "a"/b'`]);
    expect(wordPrograms("rm a")).toEqual([]);
  });

  it("tells what runs later from what runs where the segment stands", () => {
    const later = (...chain: readonly string[]) => deferredShellTexts({ chains: [chain], bodies: [] });
    expect(later("trap 'rm a' EXIT")).toEqual(["rm a"]);
    expect(later("then trap 'rm a' EXIT")).toEqual(["rm a"]);
    expect(later("g() { bash -c 'rm a'")).toEqual(["rm a"]);
    expect(later("do g() { trap 'rm a' EXIT")).toEqual(["rm a"]);
    expect(later("bash -c 'rm a'")).toEqual([]);
    expect(later("echo 'rm a'", "bash")).toEqual([]);
    expect(later("f() { echo 'rm a'", "bash")).toEqual([]);
    expect(nestedShellTexts({ chains: [["do bash -c 'rm a'"], ["f() { echo 'rm b'", "sh"]], bodies: [] })).toEqual(["rm a", "rm b"]);
    expect(deferredShellTexts({ chains: [[`eval ${output}`], [`bash ${output}`]], bodies: ["echo 'rm a'"] })).toEqual(["rm a"]);
  });

  it("reads the command line env splits, and no option of the command env runs", () => {
    expect(wordPrograms(`env -S 'rm "a"/b' c`)).toEqual([`rm "a"/b c`]);
    expect(wordPrograms(`env -C d --unset=A -u B X=1 -iS'rm a'`)).toEqual(["rm a"]);
    expect(wordPrograms(`env --split-string 'rm a'`)).toEqual(["rm a"]);
    expect(wordPrograms("env A=1 ls -S a")).toEqual([]);
    expect(wordPrograms("env -- ls -S a")).toEqual([]);
    expect(wordPrograms("sudo -S ls a")).toEqual([]);
  });

  it("takes a trap's action, and nothing from another command", () => {
    expect(trapActions(`trap -- 'rm "a"' EXIT`)).toEqual([`rm "a"`]);
    expect(trapActions("trap")).toEqual([]);
    expect(trapActions("echo 'rm a' EXIT")).toEqual([]);
  });

  it("prints what echo and printf are given, in both readings of its quotes", () => {
    expect(literalOutputs(`echo "rm \\"a\\""`)).toEqual([`rm \\"a\\"`, `rm "a"`]);
    expect(literalOutputs(`printf 'rm a\\nrm b'`)).toEqual(["rm a\nrm b"]);
    expect(literalOutputs("cat <<<'rm a'")).toContain("rm a");
    expect(literalOutputs("echo")).toEqual([]);
  });

  it("gives a shell what is piped or handed to it, and a program with its own words none of it", () => {
    const from = (chain: readonly string[]) => nestedShellTexts({ chains: [chain], bodies: [] });
    expect(from(["echo 'rm a'", "bash"])).toEqual(["rm a"]);
    expect(from(["echo 'rm a'", "bash x.sh"])).toEqual([]);
    expect(from(["echo 'rm a'", "wc -l"])).toEqual([]);
    expect(from(["bash <<<'rm a'"])).toEqual(["rm a"]);
    expect(from(["cat notes.txt", "bash"])).toEqual([]);
  });

  it("reads the operand of its own redirect only, and launches from its own launchers only", () => {
    expect(hereStrings("bash <<<'rm a' > b < c")).toEqual(["rm a"]);
    expect(inputRedirectFiles("bash <<<'rm a' > b < c 0<d 3<e")).toEqual(["c", "d"]);
    expect(launchedCommands("find", [".", "-exec", "rm", "a", ";"])).toEqual([["rm", "a"]]);
    expect(launchedCommands("grep", [".", "-exec", "rm", "a", ";"])).toEqual([]);
  });

  it("takes what a substitution prints where its output is in a program or is the script", () => {
    const from = (segment: string) => nestedShellTexts({ chains: [[segment]], bodies: ["echo 'rm a'", "ls b"] });
    for (const segment of [`bash -c "${output}"`, `bash -c "cd c; ${output}"`, `eval ${output}`, `bash ${output}`, `. ${output}`, `bash < ${output}`, `bash <<<${output}`]) {
      expect(from(segment), segment).toContain("rm a");
      expect(from(segment), segment).not.toContain("b");
    }
    for (const segment of [`bash x.sh ${output}`, `bash x${output}`, `cat ${output}`, `cat < ${output}`]) expect(from(segment), segment).not.toContain("rm a");
  });
});

describe("what reading the nested texts costs", () => {
  it("does not grow with the square of a line of many shells, each with a substitution", () => {
    // Reading what every substitution prints once for each shell took the authority guard 20 seconds here. A hook that
    // runs into its timeout refuses nothing.
    const wide = (text: string): string => Array.from({ length: 6 }, (_, index) => `eval "$(echo ${single(`${text}${index}`)})"`).join("; ");
    const line = wide(wide(wide("ls ")));
    const start = performance.now();
    expect(guardDecision(line)).toBe("allow");
    expect(decideSubagentAuthority(line, PROTECTED_DIR_CONTEXT).kind).toBe("allow");
    expect(performance.now() - start).toBeLessThan(8_000);
  }, 60_000);

  it("does not open a text that names nothing and hides nothing, however deeply it nests", () => {
    // Past its reading budget the state-file guard refuses, so needless work is a false refusal.
    const nested = (levels: number, inner: string): string => `${"echo $((".repeat(levels)}${inner}${"))".repeat(levels)}`;
    for (const levels of [8, 198, 400]) expect(guardDecision(nested(levels, "1")), String(levels)).toBe("allow");
    expect(guardDecision(nested(400, `rm ${GUARDED}`))).toBe("block");
    expect(guardDecision(`${"eval ".repeat(8)}ls`)).toBe("allow");
    expect(guardDecision(`${"eval ".repeat(8)}rm ${GUARDED}`)).toBe("block");
  }, 60_000);

  it("reads one text once, however many ways the line reaches it", () => {
    // Each level hands its text on as a substitution's body, as what it prints and from both spellings of its line.
    const level = (text: string): string => `eval "$(echo ${single(text)})"`;
    const deep = Array.from({ length: 5 }).reduce<string>(level, `ls 'a' ${"b ".repeat(2_000)}`);
    expect(guardDecision(deep)).toBe("allow");
  }, 60_000);
});

/** The state-file guard's refusal text. */
function guardMessage(command: string): string {
  const decision = guardStateFileDecision(command, defaultGuardedLocations());
  return decision.kind === "block" ? decision.message : "";
}
