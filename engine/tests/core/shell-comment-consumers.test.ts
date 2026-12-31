/**
 * Every guard and recorder reads a command as written and in its plain spelling
 * (ADR-0179). Each form below once hid the command after it from all of them;
 * each everyday command must stay allowed.
 */
import { describe, expect, it } from "vitest";
import { attestedBashRefusal, placeAttestedScope } from "../../src/core/attestation-writes";
import { splitHeredocs } from "../../src/core/shell-heredoc";
import { plainReading } from "../../src/core/shell-line-lexer";
import { looseTexts } from "../../src/core/shell-loose-texts";
import { readingBudget } from "../../src/core/shell-match-views";
import { extractShellWriteTargets } from "../../src/core/shell-write-targets";
import { subagentAuthorityBlock } from "../../src/handlers/pre-tool-use/guard-subagent-authority";
import { attributeExit, classifyTestCommandDetailed } from "../../src/machine/extract-evidence";
import { piStructuredTestResult } from "../../../pi/transcript-adapter";
import { PROTECTED, PROTECTED_DIR_CONTEXT } from "../fixtures/authority-context";
import { growth, LINEAR_AT_MOST } from "../fixtures/growth";
import { GUARDED, guardDecision } from "../fixtures/guard-decision";

/** The refusal both harnesses give a subagent: the Claude hook and the Pi gate call this one function. */
const authority = (command: string): string | null => subagentAuthorityBlock(command, PROTECTED_DIR_CONTEXT);

/** The refusal an attempt attesting `src/a.ts` gets for `command`. */
function attesting(command: string): string | null {
  const scope = placeAttestedScope({ kind: "held", paths: ["src/a.ts"] }, "/repo", (path) => [path]);
  if (!scope.ok) throw new Error(scope.error);
  return attestedBashRefusal("T1", { kind: "shell", text: command }, PROTECTED_DIR_CONTEXT, scope.value);
}

/** Ways to write a command after text the old lexer read out of step with bash. */
const HIDING: readonly (readonly [name: string, line: (command: string) => string])[] = [
  ["a comment with an apostrophe", (command) => `echo hi # it's\n${command}`],
  ["a comment with a double quote, CRLF", (command) => `echo hi # say "\r\n${command}`],
  ["a comment that ends in a backslash", (command) => `echo hi # it's \\\n${command}`],
  ["a comment behind a here-string, which has no body", (command) => `cat <<<E\n# it's\n${command}`],
  ["a comment that names a here-document", (command) => `echo hi # <<E\n${command}`],
  ["a comment with a `)` inside a substitution", (command) => `echo $(echo a # )\n${command})`],
  ["an escaped quote in an ANSI-C word", (command) => `echo $'\\'' ; ${command} #'`],
  ["an ANSI-C word inside a substitution", (command) => `echo "$(echo $'\\'' ; ${command} #'\n)"`],
  ["a continued line", (command) => `true && \\\n  ${command}`],
  ["a line continued before anything", (command) => `\\\n${command}`],
  // A `#` that starts no comment.
  ["a regular expression's group", (command) => `[[ a =~ x|( #) ]]; ${command}`],
  ["arithmetic after a command named `[[`", (command) => `x=1 [[ || ((1 #)); ${command}`],
  ["a `$[…]`", (command) => `echo $[0 ; # ]; ${command}`],
  ["a `${ …; }` that holds it", (command) => `echo \${ ${command}; }`],
  ["a `${|…; }` that holds it", (command) => `echo \${| ${command}; }`],
  ["a `#` in arithmetic that holds it", (command) => `echo $((1 + #$(${command})\n1))`],
  ["what looks like arithmetic but for a parenthesis in a comment", (command) => `echo $((echo a \`: #(\`); ${command})`],
  ["an error word that holds it", (command) => `: \${x:?$(${command})}`],
  ["a pattern substitution that holds it", (command) => `: "\${x//$(${command})/y}"`],
  ["a here-document's odd quote, in a substitution", (command) => `x=$(cat <<E\nit's\nE\n); ${command}`],
  ["a here-document that a shell of the same line reads past a `$[…]`", (command) => `echo $[0 ; # ] | sh <<E\n${command}\nE`],
  ["the same in the body of a `for` with no `in`", (command) => `for x do [[ a =~ x|( #) ]]; ${command}; done`],
  ["the same in the body of a `select`", (command) => `select x do [[ a =~ x|( #) ]]; ${command}; done`],
  ["the same in braces for a loop's body", (command) => `for x { [[ a =~ x|( #) ]]; ${command}; }`],
  ["a shift with nothing on either side", (command) => `((<<))\n${command}`],
  ["quotes in quotes in quotes", (command) => `echo "$(echo "$(echo "it's")" ; ${command})"`],
  ["a `case` in a substitution", (command) => `echo $(case x in x)\n${command};; esac)`],
  // Text of a word that a scanner takes for the end of a command or for a comment, and what is hidden stands after it.
  ["a `#` in a default value", (command) => `: \${x:- #} && ${command}`],
  ["a `#` after an escaped blank", (command) => `: a\\ #b && ${command}`],
  ["a `#` after a carriage return", (command) => `: a\r# && ${command}`],
  ["a `;` and a `#` in arithmetic", (command) => `((1; #1)) || ${command}`],
  ["a `#` in the header of a counting loop", (command) => `for ((;; #)) do ${command}; break; done`],
  ["the same with braces for its body", (command) => `for((;;#)){ ${command};break; }`],
  ["a condition with no `;` before its `then`", (command) => `if [[ a ]] then ${command}; fi`],
  ["a subshell with none before its `then` and its `else`", (command) => `if (false) then (:) else ${command}; fi`],
  ["a loop's name with none before its `do`", (command) => `for x do ${command}; done`],
  ["a group with none before the `then` of its `if`", (command) => `if { :; } then ${command}; fi`],
  ["an `if` with none before the `then` of another", (command) => `if if :; then :; fi then ${command}; fi`],
  ["a `case` with none before the `then` of an `if`", (command) => `if case x in x) ;; esac then ${command}; fi`],
  ["a group with none before an `elif`", (command) => `if false; then { :; } elif { :; } then ${command}; fi`],
  ["a condition with none before an `elif`", (command) => `if false; then [[ a ]] elif ${command}; then :; fi`],
  ["a separator in what is a subscript only behind an assignment", (command) => `x=1 >f a[1;${command}; ]`],
  ["the same where the redirect closes a descriptor", (command) => `x=1 >&- a[1;${command}; ]`],
  ["the same behind an option that no `time` takes", (command) => `-- a[1;${command}; ]`],
  ["a pipe in what is a condition only behind `time`", (command) => `-p [[ a =~ b|${command}; ]]`],
  ["a comment fused to a closed descriptor", (command) => `true >&-# it's\n${command}`],
  ["a here-document in what looks like arithmetic", (command) => `((: <<'E'\n${command}\nE\n) )`],
  // A here-document's delimiter ends where a word does, and holds what a word may.
  ["a delimiter fused to a `;`", (command) => `cat <<E;${command}\nx\nE`],
  ["a delimiter that holds arithmetic", (command) => `cat <<$[a b]\nx\n$[a b]\n${command}`],
  ["a delimiter that holds a process substitution", (command) => `cat <<a<(b c)\nx\na<(b c)\n${command}`],
  ["a delimiter whose quotes join lines", (command) => `cat <<"E\\\nF"\nx\nEF\n${command}`],
  ["one that quotes nothing else", (command) => `cat <<E"\\\n"\nx\nE\n${command}`],
  ["a delimiter that holds backticks", (command) => `cat <<\`a b\`\nx\n\`a b\`\n${command}`],
  // A here-document's line goes on over a newline that stands in a quote or a substitution.
  ["a quoted newline before the here-document that a shell reads", (command) => `sh -s 'a\nb' <<E\n${command}\nE`],
  ["the same after it", (command) => `sh <<E -s "a\nb"\n${command}\nE`],
  ["a substitution over lines before it", (command) => `sh -s "$(\necho a\n)" <<E\n${command}\nE`],
  ["a here-document in that substitution", (command) => `sh -s "$(cat <<'A'\nx\nA\n)" <<E\n${command}\nE`],
  ["a shell in a function that the line defines", (command) => `g() { sh <<'E'\n${command}\nE\n}; g`],
  ["the same in a subshell for its body", (command) => `g() ( sh <<E\n${command}\nE\n); g`],
  ["the same after `function`", (command) => `function g { sh <<E\n${command}\nE\n}; g`],
  ["a call of a function whose shell reads its stdin", (command) => `g() { sh; }; g <<E\n${command}\nE`],
  ["the same through another function", (command) => `f() { sh; }\ng() {\n  f\n}\ng <<E\n${command}\nE`],
  ["a call whose name is quoted in part", (command) => `run() { sh; }; r'un' <<E\n${command}\nE`],
  ["a call whose name holds a backslash", (command) => `run() { sh; }; r\\un <<E\n${command}\nE`],
  ["a function whose body is an `if`", (command) => `g() if sh; then :; fi; g <<E\n${command}\nE`],
  ["a function with a `}` that closes nothing", (command) => `g() { echo }; sh; }; g <<E\n${command}\nE`],
  ["a function that runs its arguments", (command) => `g() { "$@"; }; g sh <<E\n${command}\nE`],
  ["a function that a substitution calls", (command) => `g() { sh; }; echo $(g <<'E'\n${command}\nE\n)`],
  ["a function that a function's here-document stands beside", (command) => `g() { cat <<A\n}\nA\nsh\n}\ng <<E\n${command}\nE`],
  ["a shell behind a wrapper, its name quoted in part", (command) => `env s'h' <<E\n${command}\nE`],
  ["a shell in a substitution of a group", (command) => `{ echo $(sh); } <<E\n${command}\nE`],
  ["the same in a program", (command) => `bash -c "echo \\$(sh)" <<E\n${command}\nE`],
  ["the same in backticks in a function", (command) => `g() { echo \`sh\`; }; g <<E\n${command}\nE`],
  ["a shell that the arithmetic of a program runs, which no reader follows", (command) => `bash -c "let 'a[\\$(sh)]=1'" <<'E'\n${command}\nE`],
  ["a shell that a text for `eval` starts", (command) => `eval 'x=1; sh' <<E\n${command}\nE`],
  ["a shell that a program in quotes names in quotes", (command) => `bash -c "\\"sh\\"" <<E\n${command}\nE`],
  ["a shell whose name is quoted in part", (command) => `s'h' <<E\n${command}\nE`],
  ["a shell whose descriptor closes before its here-document", (command) => `sh<&-<<E\n${command}\nE`],
  ["a quoted newline before a later command of the line", (command) => `cat <<E "a\nb"; ${command}\nx\nE`],
  ["a quoted line that is the delimiter", (command) => `cat <<E "a\nE\n"\nx\nE\n${command}`],
  // A comment the walk is not certain of opens nothing that reaches past its line.
  ["a here-document in a substitution, in a `case` arm's comment", (command) => `case x in x) : # $(cat <<E\n${command}\nE\n;; y) :;; esac`],
  ["the same with a quoted delimiter, in a condition's comment", (command) => `[[ a && # $(cat <<'E'\nb ]]; ${command}\nE\n(:)`],
  ["the same in a process substitution, in an array's comment", (command) => `a=(1 # <(cat <<E\n2); ${command}\nE\n(:)`],
  ["the same with an odd quote before it", (command) => `case x in x) : # it's $(cat <<E\n${command}\nE\n;; y) :;; esac`],
  ["arithmetic opened in a `case` arm's comment", (command) => `case x in x) : # $((\n${command}\n;; y) :;; z) :;; esac`],
  ["a comment opened in a `case` arm's comment", (command) => `case x in x) : # $(: # <<E\n${command}\n;; y) :;; esac`],
  ["a pattern substitution opened in a `case` arm's comment", (command) => `case x in x) : # \${x/a/\n${command}\n;; y) : };; esac`],
  // Here-documents whose end only a careful reader finds.
  ["a here-document ended by a line continued into its delimiter", (command) => `cat <<E\nx\nE\\\n\n${command}`],
  ["a here-document ended by a tabbed delimiter", (command) => `cat <<-E\n\tx\n\tE\n${command}`],
  ["a here-document whose end is fused to the `)` around it", (command) => `x=$(cat <<E\nbody\nE); ${command}`],
];

/** Text of a word that a scanner cut the command at: what the command names after it was no argument of it. */
// A closing word that is an argument closes nothing.
const ARGUMENTS = ["fi then cat", "} { cat", "done do cat", "]] else ls", "esac elif cat"] as const;

describe("a word that closes a compound elsewhere, as an argument", () => {
  it.each(ARGUMENTS)("does not cut the command: %s", (words) => {
    const line = `# it's\nrm -f ${words} `;
    expect(guardDecision(`${line}${GUARDED}`)).toBe("block");
    expect(authority(`${line}${PROTECTED}`)).not.toBeNull();
    expect(extractShellWriteTargets(`# it's\ntee ${words} a.ts`)).toContain("a.ts");
  });

  it.each(["echo fi then", "echo done do"])("refuses nothing that only reads: %s", (words) => {
    expect(authority(`${words} ${PROTECTED}`)).toBeNull();
  });
});

describe("a shell that goes on after a line with a syntax error", () => {
  it.each([["an array where none may stand", "echo a=(x"], ["a group with no extended globs", "echo x@(x"]])("runs what follows %s", (_name, bad) => {
    const line = (command: string): string => `bash --norc -i <<'Q'\n# it's\n${bad}\n${command}\n)\nQ`;
    expect(guardDecision(line(`rm ${GUARDED}`))).toBe("block");
    expect(authority(line(`rm ${PROTECTED}`))).not.toBeNull();
  });
});

describe("a substitution that only the shell receiving its program runs", () => {
  it.each([
    ["bash -c", (command: string) => `bash -c "echo \\$(${command})"`],
    ["eval", (command: string) => `eval "echo \\$(${command})"`],
    ["a here-string", (command: string) => `bash <<< "echo \\$(${command})"`],
    ["xargs", (command: string) => `echo x | xargs bash -c "echo \\$(${command})"`],
    ["find", (command: string) => `find . -exec bash -c "echo \\$(${command})" \\;`],
  ])("is judged: %s", (_name, line) => {
    expect(authority(line(`rm ${PROTECTED}`))).not.toBeNull();
    expect(authority(line("ls src"))).toBeNull();
  });

  // `./x\;cat` is one name to the shell that receives it: a program nobody knows, given the path.
  it.each([
    ["bash -c", (program: string) => `bash -c "${program}"`],
    ["xargs", (program: string) => `echo x | xargs bash -c "${program}"`], ["find", (program: string) => `find . -exec bash -c "${program}" \\;`],
  ])("as is a name with an escaped separator: %s", (_name, line) => {
    expect(authority(line(`./x\\\\;cat ${PROTECTED}`))).not.toBeNull();
    expect(authority(line(`./x;cat ${PROTECTED}`))).toBeNull();
  });

  it("as is a path that the quotes of a here-string's program split", () => {
    expect(authority(`bash <<< "rm ${PROTECTED.replace("/dir", '/d\\"\\"ir')}"`)).not.toBeNull();
  });
});

describe("a program that a here-document in a substitution prints", () => {
  it.each([
    ["behind another command", (body: string) => `bash -c "true; $(cat <<'E'\n${body}\nE\n)"`],
    ["before one", (body: string) => `bash -c "$(cat <<'E'\n${body}\nE\n); true"`],
    ["behind another", (body: string) => `bash -c "$(cat <<'A'\ntrue;\nA\n)$(cat <<'E'\n${body}\nE\n)"`],
    ["on a later line of it", (body: string) => `eval "$(true\ncat - <<E\n${body}\nE\n)"`],
    ["for a shell that `xargs` starts", (body: string) => `echo | xargs bash -c "$(cat <<'E'\n${body}\nE\n)"`],
  ])("is judged %s", (_name, line) => {
    expect(authority(line(`rm ${PROTECTED}`))).not.toBeNull();
    expect(authority(line("ls src"))).toBeNull();
  });
});

const CUTTING = [
  "${x:- #}", "${x- #}", "${x:-'a' #}", "${x:-\n#}", "a\\ #b", "\\ #", "a\r#", "a\u00a0#", "${x:-;cat }", "${x:-a & echo }", "${x:-a\ncat }", "${x%; cat }",
  "${x:1 && cat }", "$[1 && cat ]", "@(a; cat )", "\"${x:-\"a; cat \"}\"", "\"${x:-\"a\ncat \"}\"", "\"${x:-\"a #\"}\"",
];

describe.each(CUTTING)("a command with the word %j", (word) => {
  it("reaches what it names after it, to every guard and the recorder", () => {
    expect(guardDecision(`rm ${word} ${GUARDED}`)).toBe("block");
    expect(guardDecision(`echo ${word} >${GUARDED}`)).toBe("block");
    expect(authority(`rm ${word} ${PROTECTED}`)).not.toBeNull();
    expect(authority(`echo ${word} >${PROTECTED}`)).not.toBeNull();
    expect(extractShellWriteTargets(`echo ${word} >a.ts`)).toContain("a.ts");
    expect(extractShellWriteTargets(`tee ${word} a.ts`)).toContain("a.ts");
  });

  it("is no test run for what the word holds, and one for what follows it", () => {
    expect(classifyTestCommandDetailed(`: ${word.replace(/cat|echo/, "npx vitest run")}`)).toBeNull();
    expect(authority(`echo ${word} `)).toBeNull();
    expect(guardDecision(`echo ${word} `)).toBe("allow");
  });
});

it.each([
  ["an array's line", "a=(x\nnpx vitest run )"],
  ["an array's line after a comment", "a=(x # it's\nnpx vitest run )"],
  ["arithmetic", "((1;npx vitest run ))"],
])("%s is no test run", (_name, command) => expect(classifyTestCommandDetailed(command)).toBeNull());

/** A shell receives its program without the quotes that the line has around it. */
describe("a program in quotes that hold quotes", () => {
  it.each([
    ["`bash -c`", (command: string) => `bash -c "echo \\"it's\\"; ${command}"`],
    ["`bash -c` behind a wrapper", (command: string) => `env X=1 bash -lc "echo \\"it's\\"; ${command}"`],
    ["`bash -c`, in several quotes", (command: string) => `bash -c 'echo '\\''"'\\'' ; ${command}'`],
    ["`bash -c`, with an ANSI-C word in it", (command: string) => `bash -c "echo \\$'\\\\'' ; ${command}"`],
    ["`eval`", (command: string) => `eval "echo \\"it's\\"; ${command}"`],
    ["`eval` of several words", (command: string) => `eval '#' $'\\n' ${command}`],
    ["`xargs`", (command: string) => `echo a | xargs bash -c "echo \\"it's\\"; ${command}"`],
    ["`find -exec`", (command: string) => `find . -exec bash -c "echo \\"it's\\"; ${command}" \\;`],
    ["a here-string", (command: string) => `bash <<< "echo \\"it's\\"; ${command}"`],
    ["a here-document that `cat` prints for `bash -c`", (command: string) => `bash -c "$(cat <<'E'\n${command}\nE\n)"`],
    ["the same for `eval`", (command: string) => `eval "$(cat <<'E'\n${command}\nE\n)"`],
    ["the same for a here-string", (command: string) => `bash <<< "$(cat <<'E'\n${command}\nE\n)"`],
  ])("is judged as the shell receives it: %s", (_name, line) => {
    expect(authority(line(`rm -rf ${PROTECTED}`))).not.toBeNull();
    expect(guardDecision(line(`rm ${GUARDED}`))).toBe("block");
    expect(authority(line("date"))).toBeNull();
  });

  it("is no program where it is an argument of one", () => {
    expect(authority(`bash -c date _ "$(cat <<'E'\nrm -rf ${PROTECTED}\nE\n)"`)).toBeNull();
  });
});

it("a here-document that no function of the text runs is data", () => {
  const usage = (reader: string, beside: string): string => `usage() { ${reader} <<E\nrm ${GUARDED}\nE\n}; ${beside}; usage`;
  expect(splitHeredocs(usage("cat", "sh")).bodies).toEqual([]);
  expect(splitHeredocs(usage("sh", "ls")).bodies).toEqual([{ kind: "shell", text: `rm ${GUARDED}\n` }]);
  expect(guardDecision(usage("cat", "ls"))).toBe("allow");
  expect(guardDecision(usage("sh", "ls"))).toBe("block");
  // Beside a shell that may get it, the net refuses it though no route to that shell is known (core/shell-loose-texts).
  expect(guardDecision(usage("cat", "sh"))).toBe("block");
});

describe("a long command is read in time that its length bounds", () => {
  const readByAll = (command: string): void => {
    extractShellWriteTargets(command);
    guardDecision(`${command}\nls .claude/state`);
    authority(command);
  };

  // Each once took longer than its length explains.
  it.each<[string, size: number, line: (size: number) => string]>([
    ["one word", 12_000, (size) => `echo ${"Ab9+".repeat(size)} | base64 -d > out`],
    ["here-documents on one line", 4_000, (size) => `cat ${"<<E ".repeat(size)}`],
    ["functions that call one another", 240, (size) => `${Array.from({ length: size }, (_, k) => `f${k}() { f${k + 1} <<E; f${k + 2} <<E; }`).join("\n")}\nf0 <<E\nx\nE`],
    ["functions defined in one another", 8_000, (size) => `${"f() { ".repeat(size)}ls`],
    ["segments that a command prints", 1_000, (size) => `ls ${"a/$(x)/b ".repeat(size)}`],
  ])("%s", (_name, size, line) => {
    expect(growth(readByAll, line(size / 4), line(size))).toBeLessThan(LINEAR_AT_MOST);
  }, 240_000);

  // A level is read again at each level around it, up to 200 of them. These doubled with every level: 2 ** 60 times as long.
  it.each<[string, line: (levels: number) => string]>([
    ["arithmetic in arithmetic", (levels) => `echo ${"$((".repeat(levels)}1${"))".repeat(levels)}`],
    ["subshells in what looks like arithmetic", (levels) => `echo ${"$((echo ".repeat(levels)}x${") )".repeat(levels)}`],
  ])("%s", (_name, line) => {
    expect(growth(readByAll, line(20), line(80))).toBeLessThan(4 ** 4);
  }, 240_000);

  // From each of these names, the search for a program that runs texts looked for its word in all the rest of the line. It is
  // timed by itself: in a whole decision the guards' own work hides it.
  it.each(["env ", "exec "])("the search for a program that needs a word behind it: %s", (name) => {
    const search = (command: string): void => { looseTexts(command, readingBudget()); };
    expect(growth(search, `ls ${name.repeat(10_000)}`, `ls ${name.repeat(40_000)}`)).toBeLessThan(LINEAR_AT_MOST);
  }, 240_000);
});

/** Arithmetic that runs a substitution although single quotes stand around it. No reader follows one
 *  there, so each guard refuses the line; the recorder cannot say that it does not parse. */
const QUOTED: readonly (readonly [name: string, line: (command: string) => string])[] = [
  ["`$((…))`", (command) => `echo $(('$(${command})'))`],
  ["`((…))`", (command) => `(('$(${command})'))`],
  ["`$[…]`", (command) => `echo $['$(${command})']`],
  ["a subscript", (command) => `a['$(${command})']=1`],
  ["an array element's subscript", (command) => `a=(['$(${command})']=1)`],
  ["an expansion's subscript", (command) => `: \${a['$(${command})']}`],
  ["an indirect expansion's subscript", (command) => `: \${!a['$(${command})']}`],
  ["an offset", (command) => `a=1; : \${a:'$(${command})'}`],
  ["a length", (command) => `a=1; : \${a:0:'$(${command})'}`],
  ["an offset after a subscript", (command) => `: \${a[@]:'$(${command})'}`],
  ["an offset in parentheses", (command) => `a=1; : "\${a: ('$(${command})')}"`],
  ["a subscript, in an ANSI-C word", (command) => `a[$'\\x24(${command})']=1`],
  ["a subscript, between backticks", (command) => `a['\`${command}\`']=1`],
  ["`let`", (command) => `let 'a[$(${command})]=1'`],
  ["`let`, its subscript alone quoted", (command) => `let a['$(${command})']=1`],
  ["an arithmetic comparison", (command) => `[[ 'a[$(${command})]' -eq 1 ]]`],
  ["`[[ -v … ]]`", (command) => `[[ -v 'a[$(${command})]' ]]`],
];

describe.each(QUOTED)("a substitution in single quotes in %s", (_name, line) => {
  it("is refused by every guard when it names what the guard holds, and by none when it names nothing", () => {
    expect(authority(line("loom helper orchestration start --run r"))).toContain("orchestration");
    expect(authority(line("rm -rf /protected/dir/x"))).not.toBeNull();
    expect(guardDecision(line(`rm ${GUARDED}`))).toBe("block");
    expect(attesting(line("rm src/a.ts"))).not.toBeNull();
    expect(authority(line("date"))).toBeNull();
    expect(guardDecision(line("date"))).toBe("allow");
  });
});

it("a command behind what is a comment, or with extended globs on a pattern's text, is refused by every guard", () => {
  const line = (command: string): string => `shopt -s extglob\n!( # ) 'x\n' ; ${command} # '`;
  expect(authority(line("rm -rf /protected/dir/x"))).not.toBeNull();
  expect(guardDecision(line(`rm ${GUARDED}`))).toBe("block");
  expect(attesting(line("rm src/a.ts"))).not.toBeNull();
  expect(authority(line("date"))).toBeNull();
});

describe("single quotes that keep a substitution from running", () => {
  it.each([
    ["in a regular expression's group", (path: string) => `[[ $x =~ ('$(rm ${path})') ]]`],
    ["in an extended glob", (path: string) => `[[ $x == @('\`rm ${path}\`') ]]`],
    ["in a default value", (path: string) => `: \${x:-'$(rm ${path})'}`],
    ["in a word", (path: string) => `echo '$(rm ${path})'`],
  ])("leave a test run beside them classified: %s", (_name, line) => {
    expect(classifyTestCommandDetailed(`${line(GUARDED)}; npx vitest run`)).not.toBeNull();
  });
});

// A comment's quote blinds the guards' grammar to the rest of the text: then the plain spelling judges alone.
const ALONE = HIDING.map(([name, line]) => [`${name}, its plain spelling alone`, (command: string) => `# it's\n${line(command)}`] as const);

describe.each([...HIDING, ...ALONE])("a command after %s", (_name, line) => {
  it("is refused by the subagent authority guard, on both harnesses", () => {
    expect(authority(line("loom helper orchestration start --run r"))).toContain("orchestration");
    expect(authority(line("rm -rf /protected/dir/x"))).not.toBeNull();
  });

  it("is refused by the state-file guard", () => {
    expect(guardDecision(line(`rm ${GUARDED}`))).toBe("block");
  });

  it("is refused to an attesting attempt", () => {
    expect(attesting(line("rm src/a.ts"))).not.toBeNull();
  });
});

describe("a write after an array that bash rejects", () => {
  it.each(["a=(|", "a=(&", "echo a=(x"])("is minted: %s", (array) => {
    expect(extractShellWriteTargets(`# it's\n${array}\ntee a.ts`)).toContain("a.ts");
  });
});

// Of unreadable text the recorder may miss a write (ADR-0179).
describe.each([...HIDING, ...ALONE.filter(([, line]) => plainReading(line("x")).kind === "readable")])("a write after %s", (_name, line) => {
  it.each(["echo x > a.ts", "tee a.ts", "cp b.ts a.ts"])("is minted: %s", (command) => {
    expect(extractShellWriteTargets(line(command))).toContain("a.ts");
  });
});

describe("a guarded path that only the command's text shows", () => {
  it("is refused by the state guard as the output of a `${ …; }`, as of a `$(…)`", () => {
    expect(guardDecision(`rm \${ echo ${GUARDED}; }`)).toBe("block");
    expect(guardDecision(`rm $(echo ${GUARDED})`)).toBe("block");
  });

  it.each([
    ["an inline program between backticks in double quotes", (path: string) => `"\`bash -c \\"rm ${path}\\"\`"`],
    ["a here-document read by a shell whose program does not parse", (path: string) => `bash -c $'a=(& \\'x\\nsh' <<'EOF'\nrm ${path}\nEOF`],
    ["the data of a line that does not parse", (path: string) => `cat <<'E'\nrm ${path}\nE\necho $(ls`],
  ])("is refused as %s", (_name, line) => {
    expect(guardDecision(line(GUARDED))).toBe("block");
    expect(authority(line(PROTECTED))).not.toBeNull();
  });

  it("is refused to a plain read after an `eval` whose program does not parse, which may have rebound its name", () => {
    expect(guardDecision(`eval ':' ; cat ${GUARDED}`)).toBe("allow");
    expect(guardDecision(`eval 'a=(& "x' ; cat ${GUARDED}`)).toBe("block");
  });

  it.each([
    ["`$(`", "echo $(", ")"],
    ["`$((`", "echo $((", "))"],
    ["`((`", "((", "))"],
  ])("is refused under %s nested past the bound, and nothing else there is", (_name, open, close) => {
    const nested = (inner: string): string => `${open.repeat(400)}${inner}${close.repeat(400)}`;
    expect(guardDecision(nested(`rm ${GUARDED}`))).toBe("block");
    expect(guardDecision(nested("1"))).toBe("allow");
    expect(authority(nested("rm /protected/dir/x"))).not.toBeNull();
  });
});

/** A command may print a parent segment, or several, where a path has a segment. */
describe("a path that a printed parent folds onto what a guard holds", () => {
  it.each(["$(echo ..)", "`echo ..`", "\"$(echo ..)\"", ".$(echo .)", "$(echo .).", "$(echo .)$(echo .)", "b/$(echo ../..)", "$(echo ..)/$(echo b)/..", ".?"])("is refused by both guards: %s", (parent) => {
    expect(guardDecision(`touch .claude/a/${parent}/state/x`)).toBe("block");
    expect(authority(`touch /protected/a/${parent}/dir/x`)).not.toBeNull();
    expect(authority(`cd /protected/a && touch ${parent}/dir/x`)).not.toBeNull();
  });

  it.each([
    ["a printed file", "rm -rf $(mktemp -d)"],
    ["a printed directory with a file in it", "cat $(git rev-parse --show-toplevel)/package.json"],
    ["a printed segment of a path of its own", "ls build/$(date +%F)/out.txt .claude/worktrees/$(git branch --show-current)/src"],
    ["patterns", "ls src/*/index.ts docs/?/a [ab]/*/c"],
  ])("and no other is: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("allow");
    expect(authority(command)).toBeNull();
  });

  it("is refused by both guards when it may fold in more ways than are tried", () => {
    const path = `${"a/$(x)/".repeat(40)}b`;
    expect(guardDecision(`rm ${path}`)).toBe("block");
    expect(authority(`rm ${path}`)).not.toBeNull();
  });

  it("shows a written file whose name a command completes as a refusal would", () => {
    expect(extractShellWriteTargets("echo x > out/$(date).log")).toContain("out/∗.log");
  });
});

describe("the writes a line makes below its top level", () => {
  it.each([
    ["in a substitution", "echo $(echo x > a.ts)"],
    ["in a here-document a shell reads", "bash <<E\ntee a.ts\nE"],
    ["to an ANSI-C word", "tee $'a.ts'"],
  ])("are minted %s", (_name, command) => {
    expect(extractShellWriteTargets(command)).toContain("a.ts");
  });

  it.each([
    ["in a loop", "for x in a; do tee a.ts; done"], ["in a branch", "if true; then cp b.ts a.ts; fi"], ["in a group", "{ tee a.ts; }"],
    ["in a subshell", "(cp b.ts a.ts)"], ["in a function", "g() { tee a.ts; }"], ["behind a wrapper", "sudo -u x env Y=1 tee a.ts"], ["in a `case`", "case x in x) mv b.ts a.ts;; esac"],
  ])("are minted when `tee`, `cp` or `mv` stands %s", (_name, command) => {
    expect(extractShellWriteTargets(command)).toEqual(["a.ts"]);
  });

  // A write too many costs a report its trust; a write missed grants it.
  it("are minted from the data of a here-document too, as they were", () => {
    expect(extractShellWriteTargets("cat <<E\necho x > b.ts\nE")).toEqual(["b.ts"]);
  });
});

describe("text bash does not parse", () => {
  /** Bash drops the first line and runs the second. */
  const dropped = (command: string): string => `a=(& 'x\n${command}`;

  it("is refused by every guard when it names what the guard holds", () => {
    expect(authority(dropped("loom helper orchestration start --run r"))).not.toBeNull();
    expect(authority(dropped("rm -rf /protected/dir/x"))).not.toBeNull();
    expect(guardDecision(dropped(`rm ${GUARDED}`))).toBe("block");
    expect(attesting(dropped("rm src/a.ts"))).not.toBeNull();
  });

  it("is refused by none when it names nothing", () => {
    expect(authority(dropped("ls"))).toBeNull();
    expect(guardDecision(dropped("ls"))).toBe("allow");
  });

  it("is refused by both guards when quotes cut the name it holds", () => {
    expect(authority(dropped("rm -rf /pro\"\"tected/dir/x"))).not.toBeNull();
    expect(authority(dropped("rm -rf '/protected/dir/x'"))).not.toBeNull();
    expect(authority(dropped("loom helper orch\"\"estration start --run r"))).not.toBeNull();
    expect(guardDecision(dropped("rm .claude/sta''te/active_task_graph.json"))).toBe("block");
    expect(guardDecision(dropped(`rm '${GUARDED}'`))).toBe("block");
  });

  it("is no test run", () => {
    expect(classifyTestCommandDetailed(dropped("npx vitest run"))).toBeNull();
    expect(classifyTestCommandDetailed("a=(& x)\nnpx vitest run")).toBeNull();
  });
});

describe("which command a test run's exit belongs to", () => {
  it.each([
    ["after a comment with an apostrophe", "npx vitest run # it's\ntrue"],
    ["after an ANSI-C word", "npx vitest run -t $'\\'' ; true #'"],
    ["after a continued line", "npx vitest run ; \\\n true"],
  ])("is not the tests' %s", (_name, command) => {
    expect(attributed(command, 1)).toBeNull();
    expect(attributed(command, 0)).toBeNull();
  });

  it.each([
    ["a comment", "# the suite\nnpx vitest run # all of it"],
    ["a comment with an apostrophe after it", "npx vitest run # it's all"],
    ["a continued line", "npx vitest run \\\n  tests/a.test.ts"],
  ])("is the tests' beside %s", (_name, command) => {
    expect(attributed(command, 1)).toBe(1);
  });

  it("is nobody's when only the plain spelling shows the tests: both readings must", () => {
    expect(classifyTestCommandDetailed("# it's the suite\nnpx vitest run # don't stop")).toBeNull();
  });

  /** The exit Loom attributes to the tests of `command`, null when it credits none. */
  function attributed(command: string, exit: number): number | null {
    const classified = classifyTestCommandDetailed(command);
    return classified === null ? null : attributeExit(exit, classified);
  }

  /** What Pi reads from `command`, which exited 0 and printed `stdout`. */
  const onPi = (command: string, stdout: string) => piStructuredTestResult([{
    kind: "finished",
    call: { tool: "Bash", input: { command }, callId: null, cwd: "/repo", outcome: { kind: "exited", exit: 0, stdout } },
  }]);

  it("on Pi, is not the tests' when a later line hides behind a comment", () => {
    const run = (command: string) => onPi(command, " Test Files  1 passed (1)\n      Tests  5 passed (5)\n");
    expect(run("cd a && npx vitest run # it's")).toEqual(run("cd a && npx vitest run"));
    expect(run("cd a && npx vitest run")).not.toBeNull();
    expect(run("npx vitest run # it's\necho '5 passed'")).toBeNull();
  });

  const GREEN = "654 pass\n0 fail";

  it.each([
    ["`tail`, from a here-document", `bun test | tail -5 <<E\n${GREEN}\nE`],
    ["`tail` with no count", `bun test | tail <<'E'\n${GREEN}\nE`],
    ["`tee`, from a here-document", `bun test | tee out.log <<E\n${GREEN}\nE`],
    ["`tee` after a `tail` of the tests", `bun test | tail -5 | tee <<-E\n\t${GREEN}\n\tE`],
    ["`tail`, from a here-document opened before its name", `bun test | <<E tail -5\n${GREEN}\nE`],
    ["`tail`, from a here-string", `bun test | tail -5 <<< '${GREEN}'`],
    ["`tee`, from a here-string", `bun test | tee out.log <<<x`],
    ["`tail`, from a file", "bun test | tail -5 < green.txt"],
    ["`tee`, from a file", "bun test | tee out.log <green.txt"],
  ])("on Pi, output is not the tests' when a later stage prints its own: %s", (_name, command) => {
    expect(onPi(command, `${GREEN}\n`)).toBeNull();
  });

  it("on Pi, output is not the tests' when a command after the pipe hides behind a comment", () => {
    expect(onPi("bun test | tail -5 # it's\necho '5 pass' # '", `${GREEN}\n`)).toBeNull();
    expect(onPi("cd a # it's\necho '5 pass' # '\nbun test | tail -5", `${GREEN}\n`)).toBeNull();
  });

  it("on Pi, output is the tests' through stages that read the pipe", () => {
    for (const command of ["bun test | tail -5", "bun test | tee out.log", "bun test | tail -5 # it's the end", "bun test -t $'a' \\\n | tail -5"]) {
      expect(onPi(command, `${GREEN}\n`)).toMatchObject({ passed: true });
    }
  });
});

describe("everyday commands stay allowed", () => {
  it.each([
    ["a pull request body from a here-document", "gh pr create --title \"fix: it's done\" --body \"$(cat <<'EOF'\n## What's new\n\n- `code` # not a comment, it's text\n- a (half-open list\nEOF\n)\""],
    ["a commit message on stdin", "git commit -F - <<'E'\nfix: don't lose the apostrophe\n\nIt's #12 (really\nE"],
    ["a commit message as a substitution", "git commit -m \"$(cat <<'EOF'\nfix: it's done # 2\nEOF\n)\""],
    ["a script with apostrophes in its comments", "set -e\n# it's the first step\ncd engine\n# don't stop here\nnpm test # that's all\necho done"],
    ["a trailing comment", "git status # what's changed"],
    ["a comment line first", "# list the files we'd touch\ngit diff --name-only"],
    ["a comment with every bracket", "ls # ) } ]] )) $( ` <<EOF"],
    ["a pipeline over continued lines", "git log --oneline \\\n  | head -20 \\\n  | sort"],
    ["a file written from a here-document", "cat > notes.txt <<'EOF'\n# Heading\nit's \"quoted\" $(not run)\nEOF"],
    ["an issue number and a colour", "gh issue view 12 --json title -q '.title' && echo '#12' \\#fff a#b"],
    ["arithmetic with a base and a shift", "echo $((16#ff << 2)) $(( $(wc -l < README.md) + 1 ))"],
    ["parameter lengths and trims", "for f in *.ts; do echo \"${f%.ts} ${#f} ${f#a}\"; done # it's fine"],
    ["an array over several lines", "files=(\n  a.ts # the first one's here\n  b.ts\n)\nwc -l \"${files[@]}\""],
    ["a case with commented arms", "case $1 in\n  a) ls ;; # that's a\n  *) pwd ;; # it's the rest\nesac"],
    ["an inline script on stdin", "sort <<EOF\nb # it's second\na\nEOF"],
  ])("%s", (_name, command) => {
    expect(authority(command)).toBeNull();
    expect(guardDecision(command)).toBe("allow");
  });

  // An attesting attempt is refused a word it cannot rule out (`*)`, a substitution's output) with or without a comment.
  it.each([
    ["a trailing comment", "git status # what's changed"],
    ["a script with apostrophes in its comments", "# it's the first step\ncat src/a.ts\n# don't stop here\ngit diff -- src # that's all"],
    ["continued lines", "git log --oneline \\\n  | head -20 \\\n  | sort"],
  ])("to an attesting attempt: %s", (_name, command) => {
    expect(attesting(command)).toBeNull();
  });
});
