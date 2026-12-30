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
import { readingBudget } from "../../src/core/shell-match-views";
import { argumentCommands, lineTexts, literalOutputs, nestedShellTexts, trapActions, wordPrograms } from "../../src/core/shell-nested-programs";
import { hereStrings, inputRedirectFiles } from "../../src/core/shell-redirects";
import { OPAQUE_PART, renderWordParts } from "../../src/core/shell-word-parts";
import { decideSubagentAuthority, readAuthorityLine } from "../../src/core/subagent-authority";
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
  ["env --split, abbreviated", (text) => `env --split ${single(text)}`],
  ["env --s=, abbreviated and fused", (text) => `env -i --s=${single(text)}`],
  ["env -S behind another env", (text) => `env A=1 env -u B -S ${single(text)}`],
  ["env -S behind a wrapper that env runs", (text) => `env nice -n 5 env -S${single(text)}`],
  ["eval --", (text) => `eval -- ${single(text)}`],
  ["eval -- behind a wrapper, in double quotes", (text) => `command eval "--" ${double(text)}`],
  ["echo -e piped to a shell", (text) => `echo -e ${single(text)} | bash`],
  ["echo -n -E in a process substitution", (text) => `bash <(echo -n -E ${single(text)})`],
  ["printf with a bare format", (text) => `printf %s ${single(text)} | bash`],
  ["printf -- with a bare format in a substitution", (text) => `eval "$(printf -- '%s' ${single(text)})"`],
  ["printf with a format of words", (text) => `printf '%s %s' ${text.split(" ").map(double).join(" ")} | bash`],
  ["a group piped to a shell", (text) => `{ true; echo ${single(text)}; } | bash`],
  ["a subshell piped to a shell", (text) => `(echo ${single(text)}; true) | cat | bash`],
  ["a loop piped to a shell", (text) => `for i in 1; do echo ${single(text)}; done | bash`],
  ["a branch piped to a shell", (text) => `if true; then echo ${single(text)}; fi | sh`],
  ["a here-string in a group piped to a shell", (text) => `{ cat <<<${single(text)}; true; } | bash`],
  ["a pipe into a group", (text) => `echo ${single(text)} | { true; bash; }`],
  ["a pipe into a subshell", (text) => `echo ${single(text)} | (true; bash)`],
  ["a pipe into a loop", (text) => `echo ${single(text)} | while true; do bash; done`],
  ["a here-string of a group", (text) => `{ true; bash; } <<<${single(text)}`],
  ["a here-string of a subshell", (text) => `(bash; true) <<<${single(text)}`],
  ["a here-string of a loop", (text) => `while true; do bash; done <<<${single(text)}`],
  ["a here-string of a case", (text) => `case a in a) bash;; esac <<<${single(text)}`],
  ["a process substitution on the stdin of a group", (text) => `{ true; bash; } < <(echo ${single(text)})`],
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
    // A move the guard cannot place may lead there.
    expect(decideSubagentAuthority(`trap 'rm d"i"r/x' EXIT; cd "$DIR"`, inside).kind).toBe("refuse");
    expect(decideSubagentAuthority(`trap 'rm ledger.json' EXIT; cd "$DIR"`, PROTECTED_DIR_CONTEXT).kind).toBe("refuse");
    expect(decideSubagentAuthority(`trap 'rm notes.json' EXIT; cd "$DIR"`, PROTECTED_DIR_CONTEXT).kind).toBe("allow");
  });

  describe("judges a substitution, and what it prints for a shell, where its segment runs", () => {
    const answer = (command: string, cwd = PROTECTED_DIR_CONTEXT.cwd): string =>
      decideSubagentAuthority(command, { ...PROTECTED_DIR_CONTEXT, cwd }).kind;
    /** The removal of `dir/x`, which is protected in /protected and nowhere else. */
    const COMMANDS = [
      ["its commands", "echo $(rm dir/x)"], ["the commands in one of its own", "echo \"$(echo $(rm dir/x))\""],
      ["its commands, between backticks", "echo `rm dir/x`"],
    ] as const;
    const REMOVALS = [
      ...COMMANDS,
      ["what echo prints in it", "eval \"$(echo rm dir/x)\""], ["what printf prints in it", "bash <(printf '%s\\n' 'rm dir/x')"],
      ["a here-string in it", "bash <(cat <<<'rm dir/x')"],
    ] as const;

    it.each(COMMANDS)("%s, on a line that names the protected directory elsewhere", (_name, command) => {
      expect(answer(`${command}; cd /protected`)).toBe("allow");
      expect(answer(`cd /protected && ls; cd /elsewhere && ${command}`)).toBe("allow");
    });

    it.each(REMOVALS)("%s", (_name, command) => {
      expect(answer(`cd /elsewhere && ${command}`)).toBe("allow");
      expect(answer(`cd /elsewhere && ${command}`, "/protected")).toBe("allow");
      expect(answer(command, "/protected")).toBe("refuse");
      expect(answer(`cd /protected && ${command}`)).toBe("refuse");
      expect(answer(`cd /protected; ls; ${command}`)).toBe("refuse");
      expect(answer(`cd "$DIR" && ${command.replace("dir/x", "ledger.json")}`)).toBe("refuse");
    });

    it.each(REMOVALS)("%s, everywhere where a function or a loop may run it later", (_name, command) => {
      expect(answer(`f() { ${command}; }; cd /protected; f`)).toBe("refuse");
      expect(answer(`for i in 1 2; do ${command}; cd /protected; done`)).toBe("refuse");
    });

    it("pairs each segment with its own substitutions", () => {
      expect(answer("echo $(ls) \u{1F600} $(ls); cd /protected && echo $(ls) $(rm dir/x)")).toBe("refuse");
      expect(answer("echo $(rm dir/x) \u{1F600}; cd /protected && echo $(ls) $(ls)")).toBe("allow");
    });
  });
});

describe("what only reads, or names nothing protected, stays allowed on every route", () => {
  const READS = [`ls ".claude"/state`, `cat '.claude'/state/notes.md | head -5`, `grep -c x .cl"aude"/state/notes.md 2>/dev/null`];
  const UNRELATED = [
    `npm test && echo "it's done"`, `rm -rf "$tmp"`, `echo "a b" > out.txt`, `echo '.claude' "/state"`, `git log --format='%h %s' -3`,
  ];
  /** Routes whose whole program is what a substitution prints: naming the state directory there is refused whatever the
   *  program does with it, in its plain spelling too. */
  const PRINTED_PROGRAMS: ReadonlySet<string> = new Set([
    "eval of what echo prints", "bash -c of a here-document", "printf -- with a bare format in a substitution",
  ]);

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
  /** A pipe-chain of `segments`, none of which holds a substitution. */
  const chainOf = (...segments: readonly string[]) => segments.map((text) => ({ text, bodies: [] }));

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
    expect(nestedShellTexts([chainOf("do bash -c 'rm a'"), chainOf("f() { echo 'rm b'", "sh")])).toEqual(["rm a", "rm b"]);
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
    expect(stdin(`cat ${many.join(" ")}`, "sh")[1]?.texts).toHaveLength(8);
  });

  it("hands what a line prints through a compound to each shell of it, and a line without one nothing", () => {
    const words = (line: readonly (readonly string[])[]) =>
      lineTexts(line.map((chain) => chainOf(...chain))).later.map((one) => (one.kind === "literal" ? one.text : `file ${one.word}`));
    expect(words([["{ echo 'rm a'"], ["cat b.sh"], ["cat <<<'rm c'"], ["node 'rm d'"], ["}", "bash"]])).toEqual(["rm a", "file b.sh", "rm c"]);
    expect(words([["echo 'rm a'"], ["{ ls"], ["}", "wc"], ["bash"]])).toEqual(["rm a"]);
    expect(words([["{ echo 'rm a'"], ["}", "wc"]])).toEqual([]);
    expect(words([["{ echo 'rm a'"], ["}"], ["ls", "bash"]])).toEqual([]);
    expect(words([["while true"], ["do bash"], ["done <<<'rm a' <b"]])).toEqual(["rm a", "file b"]);
    expect(words([["fixture 'rm a'", "sh"]])).toEqual([]);
  });

  it("takes for a compound's stdin only the redirect behind its end, and for its output no file a command only reads", () => {
    const words = (line: readonly (readonly string[])[]) =>
      lineTexts(line.map((chain) => chainOf(...chain))).later.map((one) => (one.kind === "literal" ? one.text : `file ${one.word}`));
    expect(words([["if read T < a"], ["then ls"], ["fi"], ["bash"]])).toEqual([]);
    expect(words([["{ read T < a"], ["}"], ["bash"]])).toEqual([]);
    for (const end of ["fi", "done", "esac", "}", "} }", "true)", "(true)"]) expect(words([["bash"], [`${end} < a`]]), end).toEqual(["file a"]);
    expect(words([["bash"], ["donee < a"], ["echo ${x} < a"]])).toEqual([]);
    expect(words([["{ touch b < a"], ["tee c <<<'rm d'"], ["}", "bash"]])).toEqual(["rm d"]);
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
      expect(later(["echo 'rm a'", open], ["bash"]), open).toMatchObject([{ text: "rm a" }]);
    }
    for (const word of ["format ls", "ls while", "do ls"]) expect(later(["echo 'rm a'", word], ["bash"]), word).toEqual([]);
  });

  it("takes the braces of a parameter for no group", () => {
    const later = (...line: readonly (readonly string[])[]) => lineTexts(line.map((chain) => chainOf(...chain))).later;
    expect(later(["echo 'rm a'", "ls ${x}"], ["bash"])).toEqual([]);
    expect(later(["echo 'rm a'", "{ ls ${x}"], ["bash"])).toMatchObject([{ text: "rm a" }]);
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

  it("prints what echo and printf are given, in both readings of its quotes", () => {
    expect(literalOutputs(`echo "rm \\"a\\""`)).toEqual([`rm \\"a\\"`, `rm "a"`]);
    expect(literalOutputs(`printf 'rm a\\nrm b'`)).toEqual(["rm a\nrm b"]);
    expect(literalOutputs("cat <<<'rm a'")).toContain("rm a");
    expect(literalOutputs("echo")).toEqual([]);
  });

  it("prints no option of echo, and no format of printf that prints only its words", () => {
    expect(literalOutputs("echo -e -nE 'rm a' -n")).toEqual(["rm a -n"]);
    expect(literalOutputs("echo -n")).toEqual([]);
    expect(literalOutputs("echo -x a")).toEqual(["-x a"]);
    expect(literalOutputs("printf %s 'rm a'")).toEqual(["rm a"]);
    expect(literalOutputs("printf -- %s%b r 'm a'")).toEqual(["rm a"]);
    expect(literalOutputs("printf '%s %s\\n' rm a")).toEqual(["rm a"]);
    expect(literalOutputs("printf 'rm %s' a")).toEqual(["rm %s a"]);
    expect(literalOutputs("printf %s")).toEqual(["%s"]);
    expect(literalOutputs("tee -- %s a")).toEqual(["-- %s a"]);
  });

  it("gives a shell what is piped or handed to it, and a program with its own words none of it", () => {
    const from = (chain: readonly string[]) => nestedShellTexts([chainOf(...chain)]);
    expect(from(["echo 'rm a'", "bash"])).toEqual(["rm a"]);
    expect(from(["echo 'rm a'", "bash x.sh"])).toEqual([]);
    expect(from(["echo 'rm a'", "wc -l"])).toEqual([]);
    expect(from(["bash <<<'rm a'"])).toEqual(["rm a"]);
    expect(from(["cat notes.txt", "bash"])).toEqual([]);
    expect(from(["echo 'rm a'", "python3"])).toEqual([]);
  });

  it("reads the operand of its own redirect only, and launches from its own launchers only", () => {
    expect(hereStrings("bash <<<'rm a' > b < c")).toEqual(["rm a"]);
    expect(inputRedirectFiles("bash <<<'rm a' > b < c 0<d 3<e")).toEqual(["c", "d"]);
    expect(argumentCommands("find", [".", "-exec", "rm", "a", ";"])).toEqual([["rm", "a"]]);
    expect(argumentCommands("grep",[".", "-exec", "rm", "a", ";"])).toEqual([]);
  });

  it("takes what a substitution prints where its output is in a program or is the script", () => {
    const from = (text: string) => nestedShellTexts([[{ text, bodies: ["echo 'rm a'", "ls b"] }]]);
    for (const segment of [`bash -c "${output}"`, `bash -c "cd c; ${output}"`, `eval ${output}`, `bash ${output}`, `. ${output}`, `bash < ${output}`, `bash <<<${output}`]) {
      expect(from(segment), segment).toContain("rm a");
      expect(from(segment), segment).not.toContain("b");
    }
    for (const segment of [`bash x.sh ${output}`, `bash x${output}`, `cat ${output}`, `cat < ${output}`]) expect(from(segment), segment).not.toContain("rm a");
    // Each shell runs what its own substitutions print.
    expect(nestedShellTexts([[{ text: `eval ${output}`, bodies: ["ls b"] }], [{ text: `echo ${output}`, bodies: ["echo 'rm a'"] }]])).not.toContain("rm a");
  });
});

describe("what reading the nested texts costs", () => {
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
