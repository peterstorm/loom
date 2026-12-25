/**
 * Every guard and recorder reads a command past a comment, an ANSI-C word and a
 * continued line as bash does (ADR-0179). Each form below once hid the command
 * after it from all of them; each everyday command must stay allowed.
 */
import { describe, expect, it } from "vitest";
import { attestedBashRefusal, placeAttestedScope } from "../../src/core/attestation-writes";
import { extractShellWriteTargets } from "../../src/core/shell-write-targets";
import { LEXICAL_FILESYSTEM, parseInheritedEnvironment, type SubagentAuthorityContext } from "../../src/core/subagent-authority";
import { subagentAuthorityBlock } from "../../src/handlers/pre-tool-use/guard-subagent-authority";
import { AUTHORITY_HELPER_OPERATIONS, HARNESS_HOOK_ROUTES } from "../../src/handlers/pre-tool-use/subagent-authority-operations";
import { classifyTestCommandDetailed } from "../../src/machine/extract-evidence";
import { piStructuredTestResult } from "../../../pi/transcript-adapter";
import { GUARDED, guardDecision } from "../fixtures/guard-decision";

const context: SubagentAuthorityContext = {
  cwd: "/repo",
  home: "/home/u",
  runs: { kind: "known", directories: ["/audits/run-1"] },
  protectedDirectories: ["/protected/dir"],
  helperOperations: AUTHORITY_HELPER_OPERATIONS,
  hookRoutes: HARNESS_HOOK_ROUTES,
  readOnlyScripts: [],
  cdSearchPath: [],
  environment: parseInheritedEnvironment({}),
  filesystem: LEXICAL_FILESYSTEM,
};

/** The refusal both harnesses give a subagent: the Claude hook and the Pi gate call this one function. */
const authority = (command: string): string | null => subagentAuthorityBlock(command, context);

/** The refusal an attempt attesting `src/a.ts` gets for `command`. */
function attesting(command: string): string | null {
  const scope = placeAttestedScope({ kind: "held", paths: ["src/a.ts"] }, "/repo", (path) => [path]);
  if (!scope.ok) throw new Error(scope.error);
  return attestedBashRefusal("T1", { kind: "shell", text: command }, context, scope.value);
}

/** Ways to write a command after text the old lexer read out of step with bash. */
const HIDING: readonly (readonly [name: string, line: (command: string) => string])[] = [
  ["a comment with an apostrophe", (command) => `echo hi # it's\n${command}`],
  ["a comment with a double quote, CRLF", (command) => `echo hi # say "\r\n${command}`],
  ["a comment that ends in a backslash", (command) => `echo hi # it's \\\n${command}`],
  ["a comment that names a here-document", (command) => `echo hi # <<E\n${command}`],
  ["a comment with a `)` inside a substitution", (command) => `echo $(echo a # )\n${command})`],
  ["an escaped quote in an ANSI-C word", (command) => `echo $'\\'' ; ${command} #'`],
  ["an ANSI-C word inside a substitution", (command) => `echo "$(echo $'\\'' ; ${command} #'\n)"`],
  ["a continued line", (command) => `true && \\\n  ${command}`],
  ["a line continued before anything", (command) => `\\\n${command}`],
];

describe.each(HIDING)("a command after %s", (_name, line) => {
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

  it("mints its write", () => {
    expect(extractShellWriteTargets(line("echo x > a.ts"))).toContain("a.ts");
    expect(extractShellWriteTargets(line("tee a.ts"))).toContain("a.ts");
    expect(extractShellWriteTargets(line("cp b.ts a.ts"))).toContain("a.ts");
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

  it("is no test run", () => {
    expect(classifyTestCommandDetailed(dropped("npx vitest run"))).toBeNull();
  });
});

describe("which command a test run's exit belongs to", () => {
  it.each([
    ["after a comment with an apostrophe", "npx vitest run # it's\ntrue"],
    ["after an ANSI-C word", "npx vitest run -t $'\\'' ; true #'"],
    ["after a continued line", "npx vitest run ; \\\n true"],
  ])("is not the tests' %s", (_name, command) => {
    expect(classifyTestCommandDetailed(command)).toMatchObject({ isSole: false, isLast: false });
  });

  it.each([
    ["a comment", "# it's the suite\nnpx vitest run # don't stop"],
    ["a continued line", "npx vitest run \\\n  tests/a.test.ts"],
  ])("is the tests' beside %s", (_name, command) => {
    expect(classifyTestCommandDetailed(command)).toMatchObject({ isSole: true, isLast: true });
  });

  it("on Pi, is not the tests' when a later line hides behind a comment", () => {
    const run = (command: string) => piStructuredTestResult([{
      kind: "finished",
      call: {
        tool: "Bash", input: { command }, callId: null, cwd: "/repo",
        outcome: { kind: "exited", exit: 0, stdout: " Test Files  1 passed (1)\n      Tests  5 passed (5)\n" },
      },
    }]);
    expect(run("cd a && npx vitest run # it's")).toEqual(run("cd a && npx vitest run"));
    expect(run("cd a && npx vitest run")).not.toBeNull();
    expect(run("npx vitest run # it's\necho '5 passed'")).toBeNull();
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
