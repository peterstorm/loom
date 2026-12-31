/**
 * One table of interpreters, one reading of an invocation (loom#388, ADR-0209):
 * every program it may run, and so whether stdin is a program or data. The
 * here-document layer, the state-file guard behind it and the subagent guard
 * all take their answer from it, so the drift test at the end asks each of them
 * about every head of the table and expects one answer.
 *
 * The verdicts marked "observed" were seen on bash 5.3, Python 3.13, Node 22,
 * bun 1.4, perl, gawk, Lua 5.2, Tcl 8.6 and PowerShell 7.6; php's are read from
 * its option parser (`main/getopt.c`, `sapi/cli/php_cli.c`).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { shellWords } from "../../src/core/shell-command-head";
import { splitHeredocs } from "../../src/core/shell-heredoc";
import { inlinePrograms, INTERPRETER_HEADS, isShell, readInterpreter, runsStdin, type ProgramSource } from "../../src/core/shell-inline-program";
import { decideSubagentAuthority } from "../../src/core/subagent-authority";
import { GUARDED, guardDecision } from "../fixtures/guard-decision";
import { BASE_CONTEXT } from "../fixtures/guard-differential/verdicts";

const readingOf = (command: string) => {
  const [head = "", ...args] = shellWords(command);
  return readInterpreter(head, args);
};

const authority = (command: string): string => {
  const decision = decideSubagentAuthority(command, BASE_CONTEXT);
  return decision.kind === "allow" ? "allow" : decision.refusal.rule;
};

/** Is `command`'s stdin a program to its interpreter? */
const stdinOf = (command: string): "program" | "data" | null => {
  const reading = readingOf(command);
  if (reading === null) return null;
  return runsStdin(reading) ? "program" : "data";
};

const INLINE_A: ProgramSource = { kind: "inline", text: "a", word: "'a'" };

describe("where an interpreter's program comes from", () => {
  it.each<[string, ProgramSource]>([
    ["python3 -c 'a'", INLINE_A],
    ["bash -ec 'a'", INLINE_A],
    ["bash -sc 'a'", INLINE_A],
    ["awk 'a' f", INLINE_A],
    ["php --run 'a'", INLINE_A],
    ["python3 x.py", { kind: "file", word: "x.py" }],
    ["bash -eo pipefail x.sh", { kind: "file", word: "x.sh" }],
    ["bash --rcfile rc x.sh", { kind: "file", word: "x.sh" }],
    ["bash -- x.sh", { kind: "file", word: "x.sh" }],
    ["php -qf x.php", { kind: "file", word: "x.php" }],
    ["php -fx.php", { kind: "file", word: "x.php" }],
    ["awk -f p.awk f", { kind: "file", word: "p.awk" }],
    ["gawk --file=p.awk", { kind: "file", word: "p.awk" }],
    ["awk -fp.awk f", { kind: "file", word: "p.awk" }],
    ["pwsh -File x.ps1 -e a", { kind: "file", word: "x.ps1" }],
    ["R -f x.R", { kind: "file", word: "x.R" }],
    ["bun run x.ts", { kind: "file", word: "x.ts" }],
    // Option words and subcommands match in their own case, except PowerShell's.
    ["Rscript -E x.R", { kind: "file", word: "x.R" }],
    ["deno RUN", { kind: "file", word: "RUN" }],
    ["busybox -x sh x.sh", { kind: "file", word: "x.sh" }],
    // `-C` takes the letters after it, so this `E` is no program option.
    ["perl -CSE x.pl", { kind: "file", word: "x.pl" }],
    ["tclsh -encoding utf-8 x.tcl", { kind: "file", word: "x.tcl" }],
    ["python3 -m json.tool", { kind: "module", name: "json.tool" }],
    ["python3 -Sm json.tool", { kind: "module", name: "json.tool" }],
    ["python3 -mjson.tool", { kind: "module", name: "json.tool" }],
    ["python3", { kind: "stdin" }],
    ["python3 -", { kind: "stdin" }],
    ["bash -es x.sh", { kind: "stdin" }],
    ["bash -", { kind: "stdin" }],
    ["bash --", { kind: "stdin" }],
    ["busybox", { kind: "stdin" }],
    ["busybox -- sh", { kind: "stdin" }],
    ["perl -I lib", { kind: "stdin" }],
    ["python3 -m", { kind: "stdin" }],
    ["php -f", { kind: "stdin" }],
  ])("%s", (command, source) => {
    expect(readingOf(command)?.sources).toEqual([source]);
  });

  it.each(["node -e", "awk", "bash -c", "bash -Oc", "gawk -f"])("%s is a usage error: it runs nothing", (command) => {
    expect(readingOf(command)?.sources).toEqual([]);
  });

  // Each way some shell or version reads the words is kept, in the order of the words and stdin last.
  it.each<[string, readonly ProgramSource[]]>([
    ["bash +s x.sh", [{ kind: "file", word: "x.sh" }, { kind: "stdin" }]],
    ["bash - x.sh", [{ kind: "file", word: "x.sh" }, { kind: "stdin" }]],
    ["bash -- -", [{ kind: "file", word: "-" }, { kind: "stdin" }]],
    ["bash +c 'a'", [{ kind: "file", word: "'a'" }, INLINE_A]],
    ["bash +c", [{ kind: "stdin" }]],
    ["bash -oc pipefail 'a'", [{ kind: "file", word: "pipefail" }, INLINE_A]],
    ["bash -oo errexit pipefail x.sh", [{ kind: "file", word: "errexit" }, { kind: "file", word: "x.sh" }]],
    ["bash -eO extglob x.sh", [{ kind: "file", word: "extglob" }, { kind: "file", word: "x.sh" }]],
    ["bash -O extglob x.sh", [{ kind: "file", word: "extglob" }, { kind: "file", word: "x.sh" }]],
    // With \`c\` in the cluster the word is a program or a name, never a script.
    ["bash -Oc x 'a'", [{ kind: "inline", text: "x", word: "x" }, INLINE_A]],
    ["bash -o - x.sh", [{ kind: "file", word: "x.sh" }, { kind: "stdin" }]],
    // Past two option names in one cluster every later word may be the program.
    ["bash -ooO a -b", [
      { kind: "file", word: "a" }, { kind: "inline", text: "a", word: "a" },
      { kind: "file", word: "-b" }, { kind: "inline", text: "-b", word: "-b" }, { kind: "stdin" },
    ]],
    ["bash /dev/fd/3 x", [{ kind: "stdin" }]],
    ["bash $X", [{ kind: "file", word: "$X" }, { kind: "stdin" }]],
    ["php -- x.php", [{ kind: "file", word: "x.php" }, { kind: "stdin" }]],
    ["lua -e 'a' x.lua", [INLINE_A, { kind: "file", word: "x.lua" }]],
    ["gawk -nf p.awk", [{ kind: "file", word: "p.awk" }, { kind: "inline", text: "p.awk", word: "p.awk" }]],
    ["awk -safe 'a'", [{ kind: "file", word: "e" }, INLINE_A]],
    ["gawk -E p.awk", [{ kind: "file", word: "p.awk" }, { kind: "inline", text: "p.awk", word: "p.awk" }]],
    ["python3 -m code", [{ kind: "module", name: "code" }, { kind: "stdin" }]],
    ["node -p -r x.js", [{ kind: "inline", text: "-r", word: "-r" }, { kind: "stdin" }]],
    ["node -pr ./x.js 'a'", [{ kind: "inline", text: "./x.js", word: "./x.js" }]],
  ])("%s may run more than one program", (command, sources) => {
    expect(readingOf(command)?.sources).toEqual(sources);
  });

  it.each(["jq -e '.a' f", "constructor -e x", "toString", "busybox cat", "busybox toString", "busybox busybox"])("%s runs no interpreter", (command) => {
    expect(readingOf(command)).toBeNull();
  });

  it.each<[string, string, readonly string[]]>([
    ["busybox sh -c 'a'", "shell", ["a"]],
    ["busybox awk '{a}' f", "awk", ["{a}"]],
    ["busybox /bin/sh -c 'a'", "shell", ["a"]],
    ["php --process-begin 'a'", "code", ["a"]],
    ["php --process-code 'a'", "code", ["a"]],
    ["php --process-end 'a'", "code", ["a"]],
    ["gawk -e'a'", "awk", ["a"]],
    ["node --print='a'", "code", ["a"]],
    ["bash -c 'a'", "shell", ["a"]],
    ["python3.12 -c 'a'", "code", ["a"]],
    ["php8.3 -r 'a'", "code", ["a"]],
    ["pwsh -ExecutionPolicy Bypass -Command 'a'", "code", ["a"]],
    ["php --run 'a'", "code", ["a"]],
    ["node --interactive -e 'a'", "code", ["a"]],
    // A value or a program that looks like an option is read as one too.
    ["R -f -e 'a'", "code", ["a"]],
    ["pwsh -WindowStyle -c 'a'", "code", ["a"]],
    ["php --define -R 'a'", "code", ["a"]],
    ["php --run -r 'a'", "code", ["-r", "a"]],
    ["lua -e -e 'a'", "code", ["-e", "a"]],
    // An awk that does not know `-e` takes its first operand for the program.
    ["awk -e'a' 'b'", "awk", ["a", "b"]],
    ["awk -e 'a' f", "awk", ["a"]],
    ["bash --rcfile -c 'a'", "shell", ["a"]],
    ["node --require -e -p 'a'", "code", ["-p", "a"]],
    ["php -d -R 'a'", "code", ["a"]],
    ["perl -I -e -e 'a'", "code", ["-e", "a"]],
    // Observed: a leading `+` names the program as `-` does, and a lone `-` ends the options.
    ["bash +c 'a'", "shell", ["a"]],
    ["bash -c - 'a'", "shell", ["a"]],
  ])("%s is read as %s", (command, family, programs) => {
    const reading = readingOf(command);
    expect(reading?.family).toBe(family);
    expect(reading === null ? null : inlinePrograms(reading).map(({ text }) => text)).toEqual(programs);
  });
});

/** Each row: a command, and `true` when its stdin is a program. */
describe("whether stdin is a program or data", () => {
  it.each<[string, boolean]>([
    // Data: the program is a literal inline text, a named file, or a module known to read data (observed).
    ["python3 -c 'a'", false],
    ["bash -sc 'a'", false],
    ["bash -c - 'a'", false],
    ["bash -co errexit 'a'", false],
    // The word after `-o` is an option's name: no shell opens it.
    ["bash -o /dev/stdin x.sh", false],
    ["bash -fo /dev/stdin x.sh", false],
    ["bash x.sh", false],
    ["bash -- x.sh", false],
    ["python3 \"$D/x.py\"", false],
    ["python3 src/größe.py", false],
    ["php -qf x.php", false],
    ["awk '{a}'", false],
    ["awk -f p.awk", false],
    ["awk", false],
    // awk's field separator is often a dash: no option, and no program.
    ["awk -F - '{a}'", false],
    ["awk -F -- '{a}'", false],
    ["python3 -m json.tool", false],
    ["python3 -Sm json.tool", false],
    ["python3 -m ast", false],
    ["python3 -m dis", false],
    ["python3 -m tokenize", false],
    ["python3 -m base64 -e -", false],
    ["node -r ./pre.js x.js", false],
    ["node -e -", false],
    ["pwsh -Command 'a'", false],
    // What follows a named file or module is its own.
    ["pwsh -File x.ps1 -Command -", false],
    ["python3 -m json.tool -i", false],
    ["perl -Ilib x.pl", false],
    // A program: nothing else names one.
    ["python3", true],
    ["python2", true],
    ["nodejs", true],
    ["python3.12", true],
    ["perl -I lib", true],
    ["python3 -W ignore", true],
    ["python3 --check-hash-based-pycs always", true],
    ["pwsh -ExecutionPolicy Bypass", true],
    ["bash +x", true],
    ["bash +o pipefail", true],
    ["bash -es x.sh", true],
    ["bash +s x.sh", true],
    ["bun run", true],
    ["bun run -", true],
    ["deno run -", true],
    ["ruby -S", true],
    // A module that may run what it reads (observed for `code` and `asyncio`), or that nobody can name.
    ["python3 -m code", true],
    ["python3 -Sm code", true],
    ["python3 -m asyncio", true],
    ["python3 -m $M", true],
    // Both: the interpreter reads stdin once its program is done (observed), or an option's value is stdin.
    ["python3 -i x.py", true],
    ["python3 -ic 'a'", true],
    ["node -i -e 'a'", true],
    ["node --interactive -e 'a'", true],
    ["lua -i x.lua", true],
    ["php -a x.php", true],
    // A value or a file word that looks like an option may be one.
    ["node -C -r x.js", true],
    ["bash -O -s x.sh", true],
    ["php -f -x", true],
    ["bash -s +c 'a'", true],
    ["gawk -i /dev/stdin '{a}'", true],
    ["awk --include=/dev/stdin '{a}'", true],
    ["node -r /dev/stdin x.js", true],
    ["node --require=/dev/stdin x.js", true],
    ["node -r/dev/stdin x.js", true],
    ["bash --rcfile /dev/fd/3 x.sh", true],
    ["python3 -W - x.py", true],
    ["perl -x/dev/stdin x.pl", true],
    ["pwsh -Command -", true],
    // A file that is stdin, or that the guard cannot say is another.
    ["awk -f -", true],
    ["gawk --file=/dev/stdin", true],
    ["php -f /dev/stdin", true],
    ["php -qf /dev/stdin", true],
    ["pwsh -File -", true],
    ["pwsh -File --", true],
    ["bash /dev/fd/3", true],
    ["bash /dev/fd/./3", true],
    ["bash /dev/x/../fd/3", true],
    ["bash /proc/self/fd/0", true],
    ["python3 /dev/std'in'", true],
    ["python3 $X", true],
    ["php -qf $X", true],
    ["python3 *.py", true],
    // php reads its program from stdin although a word follows `--`.
    ["php -- x.php", true],
  ])("%s: %s", (command, program) => {
    expect(stdinOf(command)).toBe(program ? "program" : "data");
  });

  // An option that takes a value leaves the program to come: with only a value after it, stdin is the program.
  it.each([
    ["node", ["-r", "-C", "--require", "--import", "--conditions", "--loader", "--experimental-loader", "--env-file"]],
    ["bun", ["-r", "--preload", "--cwd"]],
    ["php", ["-c", "-d", "-z", "--define", "--php-ini", "--zend-extension"]],
    ["pwsh", [
      "-ExecutionPolicy", "-ex", "-ep", "-WorkingDirectory", "-wd", "-InputFormat", "-OutputFormat", "-WindowStyle", "-w", "-ConfigurationName",
    ]],
    ["bash", ["-o", "+o", "-O", "--rcfile", "--init-file"]],
    ["perl", ["-I", "-M", "-m"]],
    ["python3", ["-W", "-X", "--check-hash-based-pycs"]],
    ["ruby", ["-C", "-E", "-F", "-I", "-r"]],
    ["lua", ["-l", "-j"]],
    ["tclsh", ["-encoding"]],
  ] as const)("%s: a value is no script", (head, options) => {
    for (const option of options) expect([option, stdinOf(`${head} ${option} value`)]).toEqual([option, "program"]);
  });

  it.each(["--cwd=/", "--cwd /"])("bun %s: a directory is no script, and its script leaves stdin to be data", (option) => {
    expect(stdinOf(`bun ${option} x.ts`)).toBe("data");
  });

  it.each(["-F", "-v", "-i", "-l", "--field-separator", "--assign", "--include", "--load"])("awk %s: a value is no program", (option) => {
    expect(readingOf(`gawk ${option} value 'a'`)?.sources).toEqual([INLINE_A]);
  });

  const word = fc.constantFrom("-S", "-Sm", "-m", "json.tool", "code", "-i", "-c", "'a'", "x.py", "-", "--", "/dev/stdin", "-W", "$X", "-qf", "-f", "+x", "-s", "-r");
  const interpreter = fc.constantFrom("python3", "php", "perl", "bash", "node", "gawk", "ruby", "busybox", "pwsh");

  it("words after a named program never change the reading", () => {
    fc.assert(fc.property(interpreter, fc.array(word, { maxLength: 4 }), fc.array(word, { maxLength: 4 }), (head, before, after) => {
      const named = readInterpreter(head, [...before, "plain.src"]);
      const [source, ...others] = named?.sources ?? [];
      fc.pre(source?.kind === "file" && source.word === "plain.src" && others.length === 0 && head !== "gawk");
      expect(readInterpreter(head, [...before, "plain.src", ...after])).toEqual(named);
    }), { numRuns: 500 });
  });

  it("a plus before `-s` or `-c` only ever adds to what may run", () => {
    const options = fc.array(fc.constantFrom(["-e"], ["-x"], ["-o", "pipefail"], ["-s"], ["-c"]), { maxLength: 3 }).map((units) => units.flat());
    const rest = fc.array(fc.constantFrom("-e", "-o", "pipefail", "-O", "x.sh", "-", "--"), { maxLength: 3 });
    fc.assert(fc.property(options, fc.constantFrom("s", "c", "es", "cs"), rest, (before, letters, after) => {
      const sources = (args: readonly string[]) => readInterpreter("sh", args)?.sources ?? [];
      const plus = sources([...before, `+${letters}`, ...after]);
      expect(plus).toEqual(expect.arrayContaining([...sources([...before, `-${letters}`, ...after])]));
      expect(plus).toEqual(expect.arrayContaining([...sources([...before, "+x", ...after])]));
    }), { numRuns: 500 });
  });

  it("a long run of doubtful options is read in linear time", () => {
    const doubtful = Array.from({ length: 3000 }, () => "-I");
    expect(stdinOf(`perl ${doubtful.join(" ")} -e 'a'`)).not.toBeNull();
    expect(stdinOf(`bash +${"cs".repeat(3000)} x.sh`)).toBe("program");
    const clusters = Array.from({ length: 400 }, () => `+${"ocsO".repeat(100)}`);
    expect(readInterpreter("bash", clusters)?.sources).toHaveLength(2 * 399 + 1);
  }, 2_000);
});

/** The verdicts #388 moves toward allow, each beside the spelling it now equals. */
describe("the two option clusters that name their program (toward allow)", () => {
  const WRITES = `rm ${GUARDED}`;
  const SUBMIT = "loom helper security-audit submit x";

  it.each<[string, string, string]>([
    // Observed: Python reads `-S`, then `-m`, and json.tool parses its stdin as JSON; it runs none of it.
    ["python3 -Sm json.tool", "python3 -m json.tool", "python3 -Sm code"],
    ["python3 -mjson.tool", "python3 -m json.tool", "python3 -mcode"],
    // php takes the word after a cluster that ends in `f` as the script and opens stdin only when it has none.
    ["php -qf x.php", "php -f x.php", "php -qf /dev/stdin"],
    ["php -fx.php", "php -f x.php", "php -f/dev/stdin"],
    ["php -Fx.php", "php -F x.php", "php -F/dev/stdin"],
    // php's option table gives `--run` a value, as `-r` has; with none it is a usage error that runs nothing.
    ["php --run", "php -r", "php"],
    ["php --run -", "php -r -", "php -"],
    ["php --run --", "php -r --", "php --"],
  ])("%s reads stdin as `%s` does, and `%s` still runs it", (command, respelling, running) => {
    const verdicts = (invocation: string) => [
      guardDecision(`${invocation} <<'EOF'\n${WRITES}\nEOF`),
      authority(`${invocation} <<'EOF'\n${SUBMIT}\nEOF`),
      authority(`echo '${SUBMIT}' | ${invocation}`),
    ];
    expect(verdicts(command)).toEqual(["allow", "allow", "allow"]);
    expect(verdicts(command)).toEqual(verdicts(respelling));
    expect(verdicts(running)).toEqual(["block", "interpreter-authority-code", "interpreter-authority-code"]);
  });

  it("a shell told to read stdin runs no script file, so the word after it is no script", () => {
    const unread = "echo security-audit | bash -es missing.sh";
    expect(authority(unread)).toBe("allow");
    expect(authority(unread)).toBe(authority("echo security-audit | bash -s missing.sh"));
    expect(authority(`echo '${SUBMIT}' | bash -es missing.sh`)).toBe("authority-helper-operation");
  });

  it("the word a shell's option cluster takes is no script; the script after it is read", () => {
    expect(authority("bash -eo pipefail /repo/build.sh security-audit")).toBe("allow");
    expect(authority("bash -eo pipefail /repo/build.sh security-audit")).toBe(authority("bash -o pipefail /repo/build.sh security-audit"));
    expect(authority("bash -eo pipefail /tmp/forge.sh")).toBe("authority-path-write");
  });
});

describe("no guard keeps an interpreter of its own (drift)", () => {
  const SUBMIT = "loom helper security-audit submit x";
  const INVOCATIONS: readonly (readonly string[])[] = [[], ["-f", "-"], ["-"]];

  it.each([...INTERPRETER_HEADS])("every guard answers alike about %s", (head) => {
    for (const args of INVOCATIONS) {
      const invocation = [head, ...args].join(" ");
      const program = stdinOf(invocation) === "program";
      const kinds = splitHeredocs(`${invocation} <<'EOF'\nx\nEOF`).bodies.map(({ kind }) => kind);
      const shell = readInterpreter(head, args)?.family === "shell";
      const refusal = shell ? "authority-helper-operation" : "interpreter-authority-code";
      const expected = program
        ? { kinds: [shell ? "shell" : "code"], state: "block", heredoc: refusal, pipe: refusal, given: refusal }
        : { kinds: [], state: "allow", heredoc: "allow", pipe: "allow", given: "allow" };
      expect({
        kinds,
        state: guardDecision(`${invocation} <<'EOF'\nrm ${GUARDED}\nEOF`),
        heredoc: authority(`${invocation} <<'EOF'\n${SUBMIT}\nEOF`),
        pipe: authority(`echo '${SUBMIT}' | ${invocation}`),
        given: authority(`${invocation} <<< '${SUBMIT}'`),
      }, invocation).toEqual(expected);
    }
  });

  it("every shell head is a head of the table", () => {
    const shells = INTERPRETER_HEADS.filter((head) => readInterpreter(head, [])?.family === "shell");
    expect(shells).toEqual(["bash", "sh", "zsh", "dash", "ksh", "ash", "fish", "csh", "tcsh", "busybox"]);
    expect(INTERPRETER_HEADS.filter(isShell)).toEqual(shells.filter((head) => head !== "busybox"));
  });

  it.each(["shell-heredoc.ts", "subagent-authority.ts", "guard-state-file.ts"])("%s lists no interpreter", (module) => {
    const source = readFileSync(new URL(`../../src/core/${module}`, import.meta.url), "utf8");
    // Two heads in one run of names are a list; one alone names a package runner or the shell `eval` runs.
    const listed = source.match(/"[\w.-]+"(?:,\s*"[\w.-]+")+/g) ?? [];
    const interpreters = listed.filter((list) => list.split(/,\s*/).filter((name) => INTERPRETER_HEADS.includes(name.slice(1, -1))).length >= 2);
    // What a Loom CLI entry point may be run with is no list of who reads a program.
    expect(interpreters.filter((list) => !list.includes('"npx"'))).toEqual([]);
  });
});

describe("programs and stdin that no guard judged before one table", () => {
  const SUBMIT = "loom helper security-audit submit x";
  it.each<[string, string, string]>([
    ["a busybox shell's inline program", `busybox sh -c '${SUBMIT}'`, "authority-helper-operation"],
    ["a pipe into a busybox shell", `echo '${SUBMIT}' | busybox sh`, "authority-helper-operation"],
    ["a here-string to a busybox shell", `busybox sh <<< '${SUBMIT}'`, "authority-helper-operation"],
    ["a pipe into Tcl", `echo '${SUBMIT}' | tclsh`, "interpreter-authority-code"],
    ["an awk program on stdin", `awk -f - <<'EOF'\nBEGIN{system("${SUBMIT}")}\nEOF`, "interpreter-authority-code"],
  ])("%s", (_label, command, rule) => {
    expect(authority(command)).toBe(rule);
  });

  it.each<[string, string]>([
    ["xargs", `echo a | xargs bash -c "echo \\"it's\\"; ${SUBMIT}"`],
    ["find -exec", `find . -exec bash -c "echo \\"it's\\"; ${SUBMIT}" \\;`],
    ["a here-string that holds a here-document", `bash <<< "$(cat <<'E'\n${SUBMIT}\nE\n)"`],
  ])("a shell program behind %s is judged as before", (_label, command) => {
    expect(authority(command)).toBe("authority-helper-operation");
  });

  it("a shell inside a busybox shell runs the stdin it inherits", () => {
    expect(guardDecision(`busybox sh -c 'sh' <<'EOF'\nrm ${GUARDED}\nEOF`)).toBe("block");
  });
});
