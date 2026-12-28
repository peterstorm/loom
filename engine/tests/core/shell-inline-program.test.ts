/**
 * core/shell-inline-program — the programs an interpreter takes inline, read
 * by its own option grammar (#315): bundled clusters (`perl -lne`, `python3
 * -Sc`, `bash -ec`, `node -pe`), attached programs (`perl -e'…'`), repeated
 * options (`perl -e a -e b`), letters that take values (`perl -pi.bak`,
 * `perl -0777`, `bash -o pipefail`), long `--eval=` forms, and awk's program
 * operand.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { inlinePrograms, readInterpreter, runsStdin, type InlineProgram } from "../../src/core/shell-inline-program";
import { shellWords } from "../../src/core/shell-command-head";

/** The programs `head` takes inline from `args`. */
const programsIn = (head: string, args: readonly string[]): readonly InlineProgram[] => {
  const reading = readInterpreter(head, args);
  return reading === null ? [] : inlinePrograms(reading);
};

/** The program texts `command` hands its head inline. */
const programsOf = (command: string): readonly string[] => {
  const [head = "", ...args] = shellWords(command);
  return programsIn(head, args).map(({ text }) => text);
};

describe("the programs each interpreter takes inline", () => {
  it.each<[string, readonly string[]]>([
    // perl
    [`perl -e 'a'`, ["a"]],
    [`perl -ne 'a' f`, ["a"]],
    [`perl -lne 'a' f`, ["a"]],
    [`perl -0ne 'a' f`, ["a"]],
    [`perl -0777 -ne 'a' f`, ["a"]],
    [`perl -0777ne 'a' f`, ["a"]],
    [`perl -E 'a'`, ["a"]],
    [`perl -e 'a' -e 'b'`, ["a", "b"]],
    [`perl -e'a b'`, ["a b"]],
    [`perl -pi -e 's/a/b/' f`, ["s/a/b/"]],
    [`perl -i.bak -pe 's/a/b/' f`, ["s/a/b/"]],
    [`perl -Mstrict -e 'a'`, ["a"]],
    [`perl -M strict -e 'a'`, ["a"]],
    [`perl -CSD -e 'a'`, ["a"]],
    // python
    [`python3 -c 'a'`, ["a"]],
    [`python3 -Sc 'a'`, ["a"]],
    [`python3 -ca`, ["a"]],
    [`python3 -W ignore -c 'a'`, ["a"]],
    // shells: `-c` takes the first operand, whatever the cluster
    [`bash -c 'a'`, ["a"]],
    [`bash -ec 'a'`, ["a"]],
    [`bash -ce 'a'`, ["a"]],
    [`sh -xc 'a'`, ["a"]],
    [`bash -co pipefail 'a'`, ["a"]],
    [`bash +o pipefail -c 'a'`, ["a"]],
    [`bash -c -e 'a' name`, ["a"]],
    [`bash -c -- 'a'`, ["a"]],
    [`bash +c 'a'`, ["a"]],
    [`bash -c - 'a'`, ["a"]],
    // node, bun
    [`node -e 'a'`, ["a"]],
    [`node -pe 'a'`, ["a"]],
    [`node --eval='a'`, ["a"]],
    [`node --print 'a'`, ["a"]],
    [`node -r ./pre.js -e 'a'`, ["a"]],
    [`bun -e 'a'`, ["a"]],
    // ruby, php, lua, R
    [`ruby -ne 'a' f`, ["a"]],
    [`ruby -r json -e 'a'`, ["a"]],
    [`php -r 'a'`, ["a"]],
    [`php -B 'a' -R 'b' -E 'c'`, ["a", "b", "c"]],
    [`php -c php.ini -r 'a'`, ["a"]],
    [`lua -e'a'`, ["a"]],
    [`Rscript -e 'a' -e 'b'`, ["a", "b"]],
    [`pwsh -Command 'a'`, ["a"]],
    [`pwsh -COMMAND 'a'`, ["a"]],
    [`pwsh -EncodedCommand 'a'`, ["a"]],
    [`powershell -ec 'a'`, ["a"]],
    [`powershell -e 'a'`, ["a"]],
    [`octave --exec 'a'`, ["a"]],
    [`octave --eval 'a'`, ["a"]],
    [`groovy -e 'a'`, ["a"]],
    [`ruby -I lib -e 'a'`, ["a"]],
    [`ruby -C dir -e 'a'`, ["a"]],
    [`ruby -x -e 'a'`, ["a"]],
    [`ruby -rjson -e 'a'`, ["a"]],
    [`gawk --include lib.awk '{a}' f`, ["{a}"]],
    // awk: the program is the first operand unless an option names it or its file
    [`awk '{print $1}' f`, ["{print $1}"]],
    [`awk -F: '{print $1}' f`, ["{print $1}"]],
    [`awk -F : -v x=1 '{print}' f`, ["{print}"]],
    [`gawk -e 'a' -e 'b' f`, ["a", "b"]],
    [`gawk --source='a' f`, ["a"]],
    // An awk without long options takes `--file` for a flag, and the word after it for its program.
    [`gawk --file=p.awk '{a}'`, ["{a}"]],
    [`gawk --file p.awk f`, ["p.awk"]],
    [`gawk -f p.awk -e 'a' f`, ["a"]],
    [`awk -- '{a}' f`, ["{a}"]],
  ])("%s", (command, programs) => {
    expect(programsOf(command)).toEqual(programs);
  });

  it.each([
    // A letter after one that takes the rest of its cluster is that value: `-pie` is `-p -i` with backup extension `e`.
    `perl -pie 's/a/b/' f`,
    `perl -I lib x.pl`,
    // Options end at the first operand: a later `-e`/`-c` is the script's own argument.
    `perl x.pl -e a`,
    `bash x.sh -c a`,
    `python3 x.py -c a`,
    // `-` reads the program from stdin; `-m` runs a module.
    `python3 - -c a`,
    `python3 -m json.tool -c a`,
    `php -f a.php -r a`,
    `awk -f p.awk f`,
    `ruby -I -e`,
    // An interpreter outside the grammars takes none.
    `jq -e '.a' f`,
    `bash`,
  ])("%s takes no inline program", (command) => {
    expect(programsOf(command)).toEqual([]);
  });

  it("returns each program with the word that holds it", () => {
    const [head = "", ...args] = shellWords(`perl -e'a' -e 'b'`);
    expect(programsIn(head, args)).toEqual([
      { text: "a", word: "-e'a'" },
      { text: "b", word: "'b'" },
    ]);
  });

  // An invocation that names an inline-program option reads no program from
  // stdin, even when no program word follows it. `node -p` alone does
  // (tests/core/interpreter-ways.test.ts).
  it.each<[string, boolean]>([
    ["node -e", true],
    ["bash -c", true],
    ["bash -ec", true],
    ["perl -e", true],
    ["node --eval=", true],
    ["gawk -e", true],
    ["perl -n", false],
    ["bash -e", false],
    ["python3 -", false],
  ])("%s names an inline-program option: %s", (command, named) => {
    const [head = "", ...args] = shellWords(command);
    const reading = readInterpreter(head, args);
    expect(reading === null ? null : runsStdin(reading)).toBe(!named);
  });

  // A head that names an Object.prototype member has no grammar, like every unknown head.
  it.each(["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"])("%s -e x takes no inline program", (head) => {
    expect(readInterpreter(head, ["-e", "x"])).toBeNull();
  });
});

/** Plain flags each grammar reads as letters taking no value. */
const PLAIN_FLAGS: Readonly<Record<string, string>> = { perl: "nplaswT", python3: "SBEIuqv", ruby: "nplaswdvy", bash: "exuvnfh" };
const PROGRAM_LETTER: Readonly<Record<string, string>> = { perl: "e", python3: "c", ruby: "e", bash: "c" };

const program = fc.stringMatching(/^[a-z][a-z ;()]{0,12}$/);
const head = fc.constantFrom("perl", "python3", "ruby", "bash");

describe("properties of the inline-program grammar", () => {
  it("a cluster of plain flags reads as the same flags in separate words", () => {
    fc.assert(
      fc.property(head, fc.array(fc.integer({ min: 0, max: 6 }), { maxLength: 5 }), program, (interpreter, picks, text) => {
        const flags = picks.map((pick) => PLAIN_FLAGS[interpreter][pick % PLAIN_FLAGS[interpreter].length]);
        const letter = PROGRAM_LETTER[interpreter];
        const bundled = [`-${flags.join("")}${letter}`, `'${text}'`];
        const separate = [...flags.map((flag) => `-${flag}`), `-${letter}`, `'${text}'`];
        const read = (args: readonly string[]) => programsIn(interpreter, args).map((found) => found.text);
        expect(read(bundled)).toEqual([text]);
        expect(read(separate)).toEqual([text]);
      }),
      { numRuns: 300 },
    );
  });

  it("every program found is held by one of the words given", () => {
    const word = fc.constantFrom("-e", "-c", "-ne", "-pi", "-0777", "-I", "lib", "--eval=x", "-r", "'a'", "x.pl", "--", "-", "+o", "-o", "pipefail");
    fc.assert(
      fc.property(fc.constantFrom("perl", "python3", "bash", "node", "php", "awk"), fc.array(word, { maxLength: 8 }), (interpreter, args) => {
        for (const found of programsIn(interpreter, args)) expect(args).toContain(found.word);
      }),
      { numRuns: 300 },
    );
  });

  // Options end at the first operand: for perl it is the script file, for a
  // shell with `-c` the program itself. Whatever follows is the program's own
  // argv, never another inline program.
  const PERL_OPTIONS = [["-n"], ["-l"], ["-pi"], ["-0777"], ["-I", "lib"], ["-M", "strict"], ["-e", "'a'"], ["-E", "'b'"], ["-e'c'"]];
  const BASH_OPTIONS = [["-e"], ["-x"], ["-o", "pipefail"], ["+o", "errexit"], ["-c"], ["-ec"]];
  const tail = fc.array(fc.constantFrom("-e", "'late'", "-c", "--eval=late", "x", "--"), { maxLength: 6 });

  it.each([
    ["perl", PERL_OPTIONS, "x.pl"],
    ["bash", BASH_OPTIONS, "'cmd'"],
  ] as const)("%s reads no program after its first operand", (interpreter, options, operand) => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...options), { maxLength: 5 }), tail, (units, rest) => {
        const through = [...units.flat(), operand];
        expect(programsIn(interpreter, [...through, ...rest])).toEqual(programsIn(interpreter, through));
      }),
      { numRuns: 300 },
    );
  });
});
