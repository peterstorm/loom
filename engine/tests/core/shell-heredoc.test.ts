/**
 * core/shell-heredoc — which program reads a here-document, and so what its
 * body is (#378, #315). A body a shell reads is shell text; a body another
 * interpreter reads as its program (`python3 - <<'EOF'`, a pipe into `node`,
 * a literal inline program that runs one, `bash -c 'python3'`) is code, kept
 * with the interpreter and the command text that reads it, and never parsed
 * as shell lines; a body only a data reader takes is data, of which only the
 * substitutions an unquoted delimiter leaves live execute. A body that
 * reaches a shell anywhere in its group is shell, however many interpreters
 * also read it.
 *
 * A code body is minted only by the module (`HeredocCode`), so its expected
 * shape here is a plain object.
 */
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { executedShellTexts, MAX_SUBSTITUTION_DEPTH, splitHeredocs, stdinUse } from "../../src/core/shell-heredoc";
import { MODERN_BASH } from "../fixtures/modern-bash";
import { OPAQUE } from "../fixtures/word-tags";

const bodiesOf = (line: string): readonly object[] => splitHeredocs(line).bodies;

describe("what a command does with its stdin", () => {
  const nested = (depth: number, inner: string): string => `echo ${"$(echo ".repeat(depth - 1)}$(${inner})${")".repeat(depth - 1)}`;

  it("is that of the substitutions in it, as deep as the guards read; one deeper may read it, and is not looked into", () => {
    for (const depth of [1, 3, MAX_SUBSTITUTION_DEPTH]) {
      expect(stdinUse(nested(depth, "cat"), []).reads, String(depth)).toBe(true);
      expect(stdinUse(nested(depth, "ls"), []).reads, String(depth)).toBe(false);
    }
    expect(stdinUse(nested(MAX_SUBSTITUTION_DEPTH + 1, "ls"), []).reads).toBe(true);
    expect(stdinUse("echo x", [nested(MAX_SUBSTITUTION_DEPTH - 1, "ls")]).reads).toBe(false);
    expect(stdinUse("echo x", [nested(MAX_SUBSTITUTION_DEPTH, "ls")]).reads).toBe(true);
  });
});

describe("the shell texts a command runs", () => {
  const nested = (depth: number): string => `${"$(".repeat(depth)}echo x > a.ts${")".repeat(depth)}`;

  it.each([1, 10, 150])("show what stands %i substitutions deep, each read or, past the budget, as written", (depth) => {
    expect(executedShellTexts(nested(depth)).some((text) => text.includes("> a.ts"))).toBe(true);
  });
});

describe("a here-document's delimiter is one word of bash's", () => {
  /** What may stand right behind a delimiter without being of it. */
  const BEHIND = ["", " ", "\t", ";", "&", "&&", "|", ">f", "<f", "; sh <&3", ")"];
  /** Delimiters as bash spells the line that ends the body. */
  const DELIMITERS = [
    ["E", "E"], ["'E'", "E"], ["E}", "E}"], ["E#x", "E#x"], ["E\\;", "E;"], ["\"E;F\"", "E;F"], ["$(a b)", "$(a b)"], ["`a|b`", "`a|b`"], ["${a>b}", "${a>b}"], ["E<(x)", "E<(x)"],
  ] as const;

  it.each(DELIMITERS)("%s ends at the first character that ends a word", (written, line) => {
    for (const behind of BEHIND) {
      const split = splitHeredocs(`cat <<${written}${behind}\na b\n${line}\nafter`);
      expect(split.documents.map(({ text }) => text), behind).toEqual(["a b\n"]);
      expect(split.stripped, behind).toBe(`cat ${behind}\nafter`);
    }
  });

  it.skipIf(MODERN_BASH === null).each(DELIMITERS)("%s is that word to bash", (written, line) => {
    const run = (command: string): string => execFileSync(MODERN_BASH ?? "bash", ["-c", command], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
    expect(run(`cat <<${written}; echo behind\nbody\n${line}\necho after`)).toBe("body\nbehind\nafter\n");
    expect(run(`(cat <<${written})\nbody\n${line}\necho after`)).toBe("body\nafter\n");
  });

  it("is missing where an operator stands in its place", () => {
    expect(splitHeredocs("cat <<; ls\na\nE")).toMatchObject({ documents: [], bodies: [] });
  });

  it("is missing where a substitution in it does not end on its line, so a shell may run all that follows", () => {
    for (const open of ["$(a\nb c)", "$(a\nb c", "`a\nb c"]) {
      const split = splitHeredocs(`bash <<${open}\nrm x`);
      expect(split, open).toMatchObject({ documents: [], bodies: [{ kind: "shell", text: `${open.slice(open.indexOf("\n") + 1)}\nrm x` }] });
    }
  });
});

describe("a here-document body is what the program reading it makes of it", () => {
  it.each<[string, string, readonly object[]]>([
    ["a shell reads it", "bash <<'EOF'\nrm x\nEOF", [{ kind: "shell", text: "rm x\n" }]],
    ["a shell reads one with no delimiter on its line, all that follows", "bash <<\nrm x\nEOF", [{ kind: "shell", text: "rm x\nEOF" }]],
    ["busybox's shell reads it", "busybox sh <<'EOF'\nrm x\nEOF", [{ kind: "shell", text: "rm x\n" }]],
    ["xargs runs its lines as arguments", "cat <<'EOF' | xargs rm\nf\nEOF", [{ kind: "shell", text: "f\n" }]],
    [
      "a pipe reaches a shell past another reader",
      "cat <<'EOF' | tee /dev/stderr | bash\nclaude\nEOF",
      [{ kind: "shell", text: "claude\n" }],
    ],
    [
      "a pipe reaches a shell past another interpreter",
      "cat <<'EOF' | python3 | bash\nrm x\nEOF",
      [{ kind: "shell", text: "rm x\n" }],
    ],
    ["a literal inline program runs a shell on the stdin it inherits", "bash -c 'sh' <<'EOF'\nrm x\nEOF", [{ kind: "shell", text: "rm x\n" }]],
    [
      "an inline program that runs an interpreter and then a shell",
      "bash -c 'python3; sh' <<'EOF'\nrm x\nEOF",
      [{ kind: "shell", text: "rm x\n" }],
    ],
    // It reads stdin once its inline program is done, and that program runs a shell on it: the stronger run is the body's.
    ["an interpreter that runs stdin beside a program that runs a shell", "python3 -ic 'sh' <<'EOF'\nrm x\nEOF", [{ kind: "shell", text: "rm x\n" }]],
    ["the same with a program held in a variable", "python3 -ic \"$P\" <<'EOF'\nrm x\nEOF", [{ kind: "shell", text: "rm x\n" }]],
    ["a loop evaluates what it reads", "while read -r c; do eval \"$c\"; done <<'EOF'\nrm x\nEOF", [{ kind: "shell", text: "rm x\n" }]],
    ["a loop hands what it reads to a shell", "while read -r c; do bash -c \"$c\"; done <<'EOF'\nrm x\nEOF", [{ kind: "shell", text: "rm x\n" }]],
    ["source reads its stdin by a name", ". /dev/stdin <<'EOF'\nrm x\nEOF", [{ kind: "shell", text: "rm x\n" }]],
    ["a shell in a subshell whose brackets are words", "( bash ) <<'EOF'\nrm x\nEOF", [{ kind: "shell", text: "rm x\n" }]],
    ["a shell behind a pattern whose bracket is a word", "case a in a ) bash ;; esac <<'EOF'\nrm x\nEOF", [{ kind: "shell", text: "rm x\n" }]],
    // #315: the inline program is read by the shell's option grammar, in any cluster.
    ["a clustered `-ec` inline program runs a shell", "bash -ec 'sh' <<'EOF'\nrm x\nEOF", [{ kind: "shell", text: "rm x\n" }]],
    ["each of perl's inline programs is read", "perl -e 1 -e 'exec \"sh\"' <<'EOF'\nrm x\nEOF", [{ kind: "shell", text: "rm x\n" }]],
  ])("shell: %s", (_label, line, bodies) => {
    expect(bodiesOf(line)).toEqual(bodies);
  });

  it.each<[string, string, readonly object[]]>([
    [
      "python reads its program from stdin",
      "python3 - <<'EOF'\npi = 3.14\nEOF",
      [{ kind: "code", text: "pi = 3.14\n", program: "pi = 3.14\n", interpreter: "python3", reader: "python3 - <<'EOF'", substitutions: [] }],
    ],
    [
      "behind an environment wrapper",
      "env FOO=1 node - <<'EOF'\nconsole.log(1)\nEOF",
      [{ kind: "code", text: "console.log(1)\n", program: "console.log(1)\n", interpreter: "node", reader: "env FOO=1 node - <<'EOF'", substitutions: [] }],
    ],
    [
      "piped into the interpreter",
      "cat <<'EOF' | python3\nprint(1)\nEOF",
      [{ kind: "code", text: "print(1)\n", program: "print(1)\n", interpreter: "python3", reader: "cat <<'EOF' | python3", substitutions: [] }],
    ],
    [
      "the first of two interpreters names the program's reader",
      "cat <<'EOF' | python3 | node\nprint(1)\nEOF",
      [{ kind: "code", text: "print(1)\n", program: "print(1)\n", interpreter: "python3", reader: "cat <<'EOF' | python3 | node", substitutions: [] }],
    ],
    [
      "a literal inline program runs the interpreter on the stdin it inherits",
      "bash -c 'python3' <<'EOF'\npi = 3.14\nEOF",
      [{ kind: "code", text: "pi = 3.14\n", program: "pi = 3.14\n", interpreter: "python3", reader: "bash -c 'python3' <<'EOF'", substitutions: [] }],
    ],
    [
      "an unquoted delimiter: the shell runs the substitutions first, the interpreter gets their output",
      "python3 <<EOF\nopen(\"$(echo hi)\")\nEOF",
      [{
        kind: "code", text: "open(\"$(echo hi)\")\n", program: `open("${OPAQUE}")\n`,
        interpreter: "python3", reader: "python3 <<EOF", substitutions: ["echo hi"],
      }],
    ],
    [
      "a backtick substitution runs first too",
      "python3 <<EOF\nx = \"`date`\"\nEOF",
      [{
        kind: "code", text: "x = \"`date`\"\n", program: `x = "${OPAQUE}"\n`,
        interpreter: "python3", reader: "python3 <<EOF", substitutions: ["date"],
      }],
    ],
    [
      "an escaped substitution is text the interpreter receives as written",
      "python3 <<EOF\nprint(\"\\$(x)\")\nEOF",
      [{ kind: "code", text: "print(\"\\$(x)\")\n", program: "print(\"\\$(x)\")\n", interpreter: "python3", reader: "python3 <<EOF", substitutions: [] }],
    ],
    [
      "a quoted delimiter leaves every substitution as text",
      "python3 - <<'EOF'\nx = \"$(date)\"\nEOF",
      [{ kind: "code", text: "x = \"$(date)\"\n", program: "x = \"$(date)\"\n", interpreter: "python3", reader: "python3 - <<'EOF'", substitutions: [] }],
    ],
  ])("code: %s", (_label, line, bodies) => {
    expect(bodiesOf(line)).toEqual(bodies);
  });

  it("an unclosed substitution in an unquoted code body leaves the line unparseable", () => {
    const split = splitHeredocs("python3 <<EOF\nx = $(echo hi\nEOF");
    expect(split.unparseable).toBe(true);
    expect(split.bodies).toEqual([
      { kind: "code", text: "x = $(echo hi\n", program: "x = $(echo hi\n", interpreter: "python3", reader: "python3 <<EOF", substitutions: [] },
    ]);
  });

  it.each<[string, string, readonly object[]]>([
    // An inline program in a cluster is the program: stdin is the program's data.
    ["python3 -Sc reads its program from its argument", "python3 -Sc 'print(1)' <<'EOF'\nrm x\nEOF", []],
    ["node -pe reads its program from its argument", "node -pe 'process.stdin' <<'EOF'\nrm x\nEOF", []],
    ["a group that only reads it", "{ read -r a; } <<'EOF'\nrm x\nEOF", []],
    ["a group that evaluates what it did not read", "{ eval \"$x\"; } <<'EOF'\nrm x\nEOF", []],
    ["eval of a command that reads it by a name", "eval cat /dev/stdin <<'EOF'\nrm x\nEOF", []],
    ["a shell in the text eval is given","eval 'sh' <<'EOF'\nrm x\nEOF", [{ kind: "shell", text: "rm x\n" }]],
    // A shell's program that bash may not parse may run all of its stdin; another interpreter's text is not bash's to parse.
    ["a shell program that does not parse", "bash -c 'echo $(' <<'EOF'\nrm x\nEOF", [{ kind: "shell", text: "rm x\n" }]],
    ["code that is no shell text", "python3 -c 'a = \"$(\"' <<'EOF'\nrm x\nEOF", []],
    // An awk program is no command line: what it spells runs nothing.
    ["an awk program is not followed", "awk 'sh' <<'EOF'\nrm x\nEOF", []],
    // An inline-program option with no program word still names no stdin program.
    ["node -e with no program word", "node -e <<'EOF'\nrm x\nEOF", []],
    ["a quoted body written to a file is inert", "cat > f <<'EOF'\n/** Javadoc */\nEOF", []],
    ["an unquoted data body runs only its substitutions", "cat > f <<EOF\n$(date)\nEOF", [{ kind: "shell", text: "date" }]],
  ])("data: %s", (_label, line, bodies) => {
    expect(bodiesOf(line)).toEqual(bodies);
  });
});
