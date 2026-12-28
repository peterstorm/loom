/**
 * One table of interpreters, one reading of an invocation (loom#388, ADR-0209):
 * where the program comes from, and whether stdin is a program or data. The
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
import { INTERPRETER_HEADS, readInterpreter, SH_FAMILY_HEADS, type ProgramSource } from "../../src/core/shell-inline-program";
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

describe("where an interpreter's program comes from", () => {
  it.each<[string, ProgramSource]>([
    ["python3 -c 'a'", { kind: "inline" }],
    ["node -e", { kind: "inline" }],
    ["bash -ec 'a'", { kind: "inline" }],
    ["bash -sc 'a'", { kind: "inline" }],
    ["awk '{a}' f", { kind: "inline" }],
    ["awk", { kind: "inline" }],
    ["php --run 'a'", { kind: "inline" }],
    ["python3 x.py", { kind: "file", word: "x.py" }],
    ["bash -eo pipefail x.sh", { kind: "file", word: "x.sh" }],
    ["bash --rcfile rc x.sh", { kind: "file", word: "x.sh" }],
    ["bash -- x.sh", { kind: "file", word: "x.sh" }],
    ["php -qf x.php", { kind: "file", word: "x.php" }],
    ["php -fx.php", { kind: "file", word: "x.php" }],
    ["awk -f p.awk f", { kind: "file", word: "p.awk" }],
    ["gawk --file=p.awk", { kind: "file", word: "p.awk" }],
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
    ["bash - x.sh", { kind: "stdin" }],
    ["bash --", { kind: "stdin" }],
    ["busybox", { kind: "stdin" }],
    ["busybox -- sh", { kind: "stdin" }],
    ["perl -I lib", { kind: "stdin" }],
    ["python3 -m", { kind: "stdin" }],
    ["php -f", { kind: "stdin" }],
  ])("%s", (command, source) => {
    expect(readingOf(command)?.source).toEqual(source);
  });

  it.each(["jq -e '.a' f", "constructor -e x", "toString", "busybox cat", "busybox toString", "busybox busybox"])("%s runs no interpreter", (command) => {
    expect(readingOf(command)).toBeNull();
  });

  it.each<[string, string, readonly string[]]>([
    ["busybox sh -c 'a'", "shell", ["a"]],
    ["busybox awk '{a}' f", "awk", ["{a}"]],
    ["bash -c 'a'", "shell", ["a"]],
    ["python3.12 -c 'a'", "code", ["a"]],
    ["php8.3 -r 'a'", "code", ["a"]],
    ["pwsh -ExecutionPolicy Bypass -Command 'a'", "code", ["a"]],
    ["php --run 'a'", "code", ["a"]],
    ["node --interactive -e 'a'", "code", ["a"]],
    // A value that looks like an option is read as one too; a program that looks like one is only a program.
    ["R -f -e 'a'", "code", ["a"]],
    ["pwsh -WindowStyle -c 'a'", "code", ["a"]],
    ["php --define -R 'a'", "code", ["a"]],
    ["php --run -r 'a'", "code", ["-r"]],
    ["bash --rcfile -c 'a'", "shell", []],
    ["node --require -e -p 'a'", "code", ["a"]],
    // Observed: a leading `+` names the program as `-` does, and a lone `-` ends the options.
    ["bash +c 'a'", "shell", ["a"]],
    ["bash -c - 'a'", "shell", ["a"]],
  ])("%s is read as %s", (command, family, programs) => {
    const reading = readingOf(command);
    expect(reading?.family).toBe(family);
    expect(reading?.programs.map(({ text }) => text)).toEqual(programs);
  });
});

/** Each row: a command, and `true` when its stdin is a program. */
describe("whether stdin is a program or data", () => {
  it.each<[string, boolean]>([
    // Data: the program is a literal inline text, a named file, or a module known to read data (observed).
    ["python3 -c 'a'", false],
    ["bash -sc 'a'", false],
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
    ["node -r /dev/stdin x.js", true],
    ["node --require=/dev/stdin x.js", true],
    ["node -r/dev/stdin x.js", true],
    ["bash --rcfile /dev/fd/3 x.sh", true],
    ["python3 -W - x.py", true],
    ["pwsh -Command -", true],
    // A file that is stdin, or that the guard cannot say is another.
    ["awk -f -", true],
    ["gawk --file=/dev/stdin", true],
    ["php -f /dev/stdin", true],
    ["php -qf /dev/stdin", true],
    ["pwsh -File -", true],
    ["bash /dev/fd/3", true],
    ["bash /dev/fd/./3", true],
    ["bash /proc/self/fd/0", true],
    ["python3 /dev/std'in'", true],
    ["python3 $X", true],
    ["php -qf $X", true],
    ["python3 *.py", true],
    // php reads its program from stdin although a word follows `--`.
    ["php -- x.php", true],
  ])("%s: %s", (command, program) => {
    expect(readingOf(command)?.stdin).toBe(program ? "program" : "data");
  });

  const word = fc.constantFrom("-S", "-Sm", "-m", "json.tool", "code", "-i", "-c", "'a'", "x.py", "-", "--", "/dev/stdin", "-W", "$X", "-qf", "-f", "+x", "-s", "-r");
  const interpreter = fc.constantFrom("python3", "php", "perl", "bash", "node", "gawk", "ruby", "busybox", "pwsh");

  it("words after a named program never change the reading", () => {
    fc.assert(fc.property(interpreter, fc.array(word, { maxLength: 4 }), fc.array(word, { maxLength: 4 }), (head, before, after) => {
      const named = readInterpreter(head, [...before, "plain.src"]);
      fc.pre(named?.source.kind === "file" && named.source.word === "plain.src" && head !== "gawk");
      expect(readInterpreter(head, [...before, "plain.src", ...after])).toEqual(named);
    }), { numRuns: 500 });
  });

  it("stdin is data only where something other than stdin names the program", () => {
    fc.assert(fc.property(interpreter, fc.array(word, { maxLength: 6 }), (head, args) => {
      const reading = readInterpreter(head, args);
      if (reading?.stdin === "data") expect(reading.source.kind).not.toBe("stdin");
    }), { numRuns: 500 });
  });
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
    // php's option table gives `--run` a value, as `-r` has; with none it is a usage error that runs nothing.
    ["php --run", "php -r", "php"],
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
      const program = readInterpreter(head, args)?.stdin === "program";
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
    for (const head of SH_FAMILY_HEADS) expect(readInterpreter(head, [])?.family).toBe("shell");
    expect(INTERPRETER_HEADS.filter((head) => readInterpreter(head, [])?.family === "shell")).toEqual([...SH_FAMILY_HEADS, "busybox"]);
  });

  it.each(["shell-heredoc.ts", "subagent-authority.ts", "guard-state-file.ts"])("%s lists no interpreter", (module) => {
    const source = readFileSync(new URL(`../../src/core/${module}`, import.meta.url), "utf8");
    // A list of heads holds two in a row; one alone names a package runner or the shell `eval` runs.
    const listed = source.match(/"[\w.-]+"(?:,\s*"[\w.-]+")+/g) ?? [];
    const interpreters = listed.filter((list) => list.split(/,\s*/).filter((name) => INTERPRETER_HEADS.includes(name.slice(1, -1))).length > 2);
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
    ["a program behind `+c`", `bash +c '${SUBMIT}'`, "authority-helper-operation"],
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
