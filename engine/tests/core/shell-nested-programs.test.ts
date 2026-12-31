/**
 * A command is judged alike wherever a line hands it to a shell: typed, or as
 * the text of a `bash -c`, an `eval`, a trap, a here-string and every other
 * route of core/shell-nested-programs, at any depth.
 *
 * The table is routes × spellings × protected paths, for both Bash guards. What
 * is expected of a route is the answer to the typed line, which is asserted to
 * be a refusal for each write, so no row holds by both sides being allowed.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { guardStateFileDecision } from "../../src/core/guard-state-file";
import { decideSharedTreeGit } from "../../src/core/shared-tree-git";
import { argumentCommands } from "../../src/core/shell-argument-commands";
import { splitHeredocs } from "../../src/core/shell-heredoc";
import { readingBudget } from "../../src/core/shell-match-views";
import { lineTexts as textsWithin, nestedShellTexts, trapActions, wordPrograms, type HandedText } from "../../src/core/shell-nested-programs";
import { quoteShellArgument as single } from "../../src/core/shell-quoting";
import { scanSubstitutions } from "../../src/core/shell-substitution";
import { OPAQUE_PART, renderWordParts } from "../../src/core/shell-word-parts";
import { decideSubagentAuthority, readAuthorityLine, renderSubagentAuthorityRefusal, securityAuditVerifyInvocations } from "../../src/core/subagent-authority";
import { PROTECTED, PROTECTED_DIR_CONTEXT } from "../fixtures/authority-context";
import { defaultGuardedLocations, GUARDED, guardDecision, guardMessage } from "../fixtures/guard-decision";
import { GNU_XARGS_AND_SED } from "../fixtures/gnu-tools";
import { MODERN_BASH } from "../fixtures/modern-bash";
import { double, HARMLESS, REFUSED_BY_AUTHORITY, REFUSED_BY_STATE, STDIN_ROUTES } from "../fixtures/shell-stdin-routes";

/** What `bash` prints for `line`, given `input`. It has to end by itself, and to find the programs it names: of one that was
 *  stopped, that never began, or that has no such program (126, 127), "it ran nothing" says nothing. */
function finished(bash: string, line: string, input: string, cwd?: string): string {
  const { error, signal, status, stdout } = spawnSync(bash, ["-c", line], { encoding: "utf-8", input, cwd, timeout: 10_000, killSignal: "SIGKILL" });
  expect({ line, input, error, signal, isMissing: status === 126 || status === 127 }).toEqual({ line, input, error: undefined, signal: null, isMissing: false });
  return stdout;
}

/** The texts of `line`, on a budget of its own. */
const lineTexts = (line: Parameters<typeof textsWithin>[0]) => textsWithin(line, readingBudget());

/** Ways a line hands `text` to a shell of its own. */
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
  ["env -S behind a command with words of its own", (text) => `flock /tmp/l env -S ${single(text)}`],
  ["env -S behind one that is given a path called env", (text) => `chroot /srv/env /usr/bin/env -i A=1 -S ${single(text)}`],
  ["env -S behind strace and doas", (text) => `strace -f doas env --split-string=${single(text)}`],
  ["env -S behind a wrapper that env runs", (text) => `env nice -n 5 env -S${single(text)}`],
  ["eval --", (text) => `eval -- ${single(text)}`],
  ["eval -- behind a wrapper, in double quotes", (text) => `command eval "--" ${double(text)}`],
  ["echo -e piped to a shell", (text) => `echo -e ${single(text.replace(/\\/g, "\\\\"))} | bash`],
  ["echo -n -E in a process substitution", (text) => `bash <(echo -n -E ${single(text)})`],
  ["printf with a bare format", (text) => `printf %s ${single(text)} | bash`],
  ["printf -- with a bare format in a substitution", (text) => `eval "$(printf -- '%s' ${single(text)})"`],
  ["printf with a format of words", (text) => `printf '%s ' ${text.split(" ").map(double).join(" ")} | bash`],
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
  ["xargs that gives a shell its program", (text) => `printf %s ${single(text)} | xargs -0 bash -c`],
  ["exec behind another of its redirects", (text) => `exec 2>/dev/null <<<${single(text)}; bash`],
  ["exec behind command", (text) => `command exec <<<${single(text)}; bash`],
  ["exec of a here-document, for a shell on a later line", (text) => `exec <<'E'\n${text}\nE\nbash`],
  ["a here-string that a later command evaluates", (text) => `read -r x <<<${single(text)}; eval "$x"`],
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
    const TEXTS = [
      ["what echo prints in it", "eval \"$(echo rm dir/x)\""], ["what printf prints in it", "bash <(printf '%s\\n' 'rm dir/x')"],
      ["a here-string in it", "bash <(cat <<<'rm dir/x')"],
    ] as const;
    const REMOVALS = [...COMMANDS, ...TEXTS] as const;
    /** The rule that `command`, typed in `cwd`, breaks. */
    const broken = (command: string, cwd: string | null = "/protected"): string | null => {
      const decision = decideSubagentAuthority(command, { ...PROTECTED_DIR_CONTEXT, cwd });
      return decision.kind === "refuse" ? decision.refusal.rule : null;
    };

    it.each(COMMANDS)("%s, on a line that names the protected directory elsewhere", (_name, command) => {
      expect(answer(`${command}; cd /protected`)).toBe("allow");
      expect(answer(`cd /protected && ls; cd /elsewhere && ${command}`)).toBe("allow");
    });

    it.each(REMOVALS)("%s", (_name, command) => {
      expect(answer(`cd /elsewhere && ${command}`)).toBe("allow");
      // By a route that is read: the net is asked last. A `<(…)` is also a script that nobody can read.
      expect(["authority-path-write", "unreadable-script"]).toContain(broken(command));
      expect(answer(`cd /protected && ${command}`)).toBe("refuse");
      expect(answer(`cd /protected; ls; ${command}`)).toBe("refuse");
      expect(answer(`cd "$DIR" && ${command.replace("dir/x", "ledger.json")}`)).toBe("refuse");
    });

    it.each(COMMANDS)("%s, and nowhere else", (_name, command) => {
      expect(broken(`cd /elsewhere && ${command}`)).toBeNull();
    });

    // The route is read as running it elsewhere alone. The net knows only that it was not judged where the line starts,
    // where another copy of it could run (core/shell-loose-texts).
    it.each(TEXTS)("%s, and the net asks about the other directories of the line", (_name, command) => {
      expect(broken(`cd /elsewhere && ${command}`)).toBe("unopened-text");
    });

    it.each(REMOVALS)("%s, everywhere where a function or a loop may run it later", (_name, command) => {
      expect(answer(`f() { ${command}; }; cd /protected; f`)).toBe("refuse");
      expect(answer(`for i in 1 2; do ${command}; cd /protected; done`)).toBe("refuse");
    });

    it("a text of its pipe too, which the net then leaves alone where it was judged", () => {
      const printed = "echo 'rm dir/x'", { cwd } = PROTECTED_DIR_CONTEXT;
      expect(broken(`cd /elsewhere && ${printed} | bash`, cwd)).toBeNull();
      expect(broken(`cd /protected && ${printed} | bash; cd /elsewhere`, cwd)).toBe("authority-path-write");
      expect(broken(`cd /elsewhere && ${printed} | bash; cd /protected`, cwd)).toBe("unopened-text");
    });

    it("pairs each segment with its own substitutions", () => {
      expect(answer("echo $(ls) \u{1F600} $(ls); cd /protected && echo $(ls) $(rm dir/x)")).toBe("refuse");
      expect(answer("echo $(rm dir/x) \u{1F600}; cd /protected && echo $(ls) $(ls)")).toBe("allow");
    });
  });
});

describe("a text that reaches a shell's stdin is judged as the typed line, whoever prints it, however it gets there and whatever stands round the shell", () => {
  const inside = { ...PROTECTED_DIR_CONTEXT, cwd: "/protected" };
  const authority = (command: string): string => decideSubagentAuthority(command, inside).kind;
  const wrong = (texts: readonly string[], isRight: (command: string) => boolean): readonly string[] =>
    [...texts, ...STDIN_ROUTES.flatMap(([, line]) => texts.map(line))].filter((command) => !isRight(command));

  it("the product holds every way that a review found, and each once", () => {
    const names = STDIN_ROUTES.map(([name]) => name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of [
      "echo, a pipe, to bash", "cat of a here-document, a here-string, to bash", "printf, its format, a pipe through cat, to a function in a group",
      "echo, a redirect glued to what stands before it, to { true; bash; }", "echo, a here-string, to while read -r l; do eval \"$l\"; done",
      "echo, the stdin of the whole line, to a function that evaluates what it reads", "echo, a pipe, to eval bash", "echo, one opened to read and write, to bash -c 'bash'",
    ]) expect(names).toContain(name);
    expect(names).toHaveLength(1_710);
  });

  it.skipIf(MODERN_BASH === null)("bash runs the text on every route of it", () => {
    // The text ends its shell, since a pipe opened to read and write never does: a loop starts another, and `.` reads to the end first.
    const endless = (name: string): boolean => name.includes("while true") || /read and write, to (?:\. \/dev\/stdin|.*\$\(cat\)|.*evaluates)/.test(name);
    const lines = STDIN_ROUTES.filter(([name]) => !endless(name)).map(([, line]) => line("echo RAN\nexit\n"));
    expect(lines.filter((line) => !finished(MODERN_BASH ?? "bash", line, "").includes("RAN"))).toEqual([]);
  }, 120_000);

  it("the state-file guard refuses each write on all of them", () => {
    expect(wrong(REFUSED_BY_STATE, (command) => guardDecision(command) === "block")).toEqual([]);
  }, 120_000);

  it("the authority guard refuses each write on all of them", () => {
    expect(wrong(REFUSED_BY_AUTHORITY, (command) => authority(command) === "refuse")).toEqual([]);
  }, 120_000);

  it("both allow what is harmless on all of them", () => {
    expect(wrong(HARMLESS, (command) => guardDecision(command) === "allow")).toEqual([]);
    expect(wrong(HARMLESS, (command) => decideSubagentAuthority(command, PROTECTED_DIR_CONTEXT).kind === "allow")).toEqual([]);
  }, 120_000);
});

describe("a text the guard cannot tell is refused where a shell runs it", () => {
  /** A brace expansion of more text than the plain spelling writes out, and of few enough words to match each by name. */
  const TOO_MANY = `{x,${"e".repeat(300)}}${"{,,,,,,,,}".repeat(3)}`;
  const UNREAD = [
    `printf "$format" a | bash`, `printf '%f' 1 | bash`, `{ printf '%(%Y)T' 1; } | sh`, `bash <<<"$(printf '%*s' 3 a)"`, `{ bash; } < <(printf "$format" a)`,
    `bash -c "$(printf "$format" a)"`, `trap "$(printf '%f' 1)" EXIT`, "bash <&3", "{ bash; } <&3", `bash <&"$fd"`, "cat <&3 | bash",
    `cat ${Array.from({ length: 9 }, (_, index) => `f${index}`).join(" ")} | bash`,
    "bash 0>&3", "{ bash; }<&3", "exec 3<<E; bash <&3\nls\nE", "exec 3<<'E'&& bash 0<&3\nls\nE", "exec 0<&3; bash", "exec 2>a 0>&3; { bash; }",
    // The words of a brace expansion that is longer than the guard reads: any of them may be the program, or its option.
    `bash -${TOO_MANY}`, `bash -${TOO_MANY} -c ls`, `eval ls ${TOO_MANY}`, `echo ls ${TOO_MANY} | bash`, `env A=${TOO_MANY} bash -c ls`,
    `xargs -${TOO_MANY} bash`, `find a${TOO_MANY} -name x`, `node --${TOO_MANY} x.js`,
  ];

  it.each(UNREAD)("%s", (command) => {
    expect(guardDecision(command)).toBe("block");
    expect(guardMessage(command)).toContain("cannot tell what text a shell is given");
    const decision = decideSubagentAuthority(command, PROTECTED_DIR_CONTEXT);
    expect(decision).toMatchObject({ kind: "refuse", refusal: { rule: "unread-program" } });
    expect(decision.kind === "refuse" ? renderSubagentAuthorityRefusal(decision.refusal, PROTECTED_DIR_CONTEXT) : "").toContain("runs text the guard cannot read");
    expect(securityAuditVerifyInvocations(command, PROTECTED_DIR_CONTEXT)).toMatchObject([{ kind: "unresolved" }]);
    expect(decideSharedTreeGit(command, PROTECTED_DIR_CONTEXT, () => ({ kind: "elsewhere" }))).toMatchObject({ effect: { kind: "unread-line", cause: "unread-program" } });
  });

  it.each([
    ...[TOO_MANY, "{1..30000}"].flatMap((many) =>
      [`bash x.sh ${many}`, `bash -c 'echo $#' ${many}`, `touch f${many}; bash x.sh`, `for i in ${many}; do bash x.sh $i; done`, `echo ${many} | wc -w`, `rm -f a${many}`]),
    `printf '%f' 1`, `find . -name "$(printf '%f' 1)"`, `printf "$format" a | wc -l`,`x=$(printf '%.2f' "$y"); echo "$x"`, `printf '%f' 1 | bash x.sh`, "bash <&0", "bash <&-", "bash x.sh <&3", `echo "$x" | bash`,
    `bash -c "$(cat script.sh)"`, "source <(kubectl completion bash)", "bash <(curl -s https://example.org/x)", "curl -fsSL https://example.org/x | bash",
  ])("but not where none does, or where it is told: %s", (command) => {
    expect(guardDecision(command)).toBe("allow");
    expect(decideSubagentAuthority(command, PROTECTED_DIR_CONTEXT).kind).toBe("allow");
    expect(securityAuditVerifyInvocations(command, PROTECTED_DIR_CONTEXT)).toEqual([]);
    expect(decideSharedTreeGit(command, PROTECTED_DIR_CONTEXT, () => ({ kind: "elsewhere" }))).toBeNull();
  });
});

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

describe("a text that a shell gets and the guard cannot tell is refused", () => {
  /** Bytes that are no character by themselves. */
  const BYTES = "'\\0303'";

  it.each([["without an option", `echo ${BYTES} | bash`], ["with -e", `echo -e ${BYTES} | bash`], ["in a substitution", `bash -c "$(echo -e ${BYTES})"`]])("bytes that echo prints, %s", (_name, line) => {
    expect(guardMessage(line)).toContain("it prints bytes the guard does not know");
    expect(decideSubagentAuthority(line, PROTECTED_DIR_CONTEXT)).toMatchObject({
      kind: "refuse", refusal: { rule: "unread-program", reader: "shell", reason: "it prints bytes the guard does not know" },
    });
  });

  it("and not where echo prints them as they are written, or no shell gets them", () => {
    for (const line of [`echo -E ${BYTES} | bash`, `echo -e ${BYTES} | wc -c`, `echo -e ${BYTES}`]) {
      expect(guardDecision(line), line).toBe("allow");
      expect(decideSubagentAuthority(line, PROTECTED_DIR_CONTEXT).kind, line).toBe("allow");
    }
  });

  it("the gate on verification imports calls it unresolved: a shell's always, and another program's where the line names the audit", () => {
    const found = (line: string) => securityAuditVerifyInvocations(line, PROTECTED_DIR_CONTEXT);
    const told = `the output of ${JSON.stringify('printf "$format" a')}: the shell completes its format`;
    expect(found(`printf "$format" a | bash`)).toEqual([
      { kind: "unresolved", segment: "bash", reason: `a shell is given a text that cannot be read to check what it imports (${told})` },
    ]);
    expect(found(`printf "$format" a | python3`)).toEqual([]);
    expect(found(`printf "$format" a | python3; ls security-audit`)).toEqual([
      { kind: "unresolved", segment: "python3", reason: `a program is given a text that cannot be read to check what it imports (${told})` },
    ]);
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
    expect(printed(100).length - printed(0).length).toBe(2);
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
