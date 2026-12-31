/**
 * A command is judged alike wherever a line hands it to a shell: typed, or as
 * the text of a `bash -c`, an `eval`, a trap, a here-string and every other
 * route of core/shell-nested-programs, at any depth.
 *
 * The table is routes × spellings × protected paths, for both Bash guards. What
 * is expected of a route is the answer to the typed line, which is asserted to
 * be a refusal for each write, so no row holds by both sides being allowed.
 *
 * Which texts a line hands on is `shell-nested-programs-texts.test.ts`'s, every
 * route to a stdin `guard-stdin-routes.test.ts`'s, and a text that no guard can
 * tell `guard-unread-texts.test.ts`'s.
 */
import { describe, expect, it } from "vitest";
import { quoteShellArgument as single } from "../../src/core/shell-quoting";
import { decideSubagentAuthority } from "../../src/core/subagent-authority";
import { PROTECTED, PROTECTED_DIR_CONTEXT } from "../fixtures/authority-context";
import { defaultGuardedLocations, GUARDED, guardDecision, guardMessage } from "../fixtures/guard-decision";
import { double, type Route } from "../fixtures/shell-stdin-routes";

/** Ways a line hands `text` to a shell of its own. */
const ROUTES: readonly Route[] = [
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
