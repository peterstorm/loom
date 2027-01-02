/**
 * The net under both Bash guards (core/shell-loose-texts, ADR-0179). With the
 * detailed answer to "who runs its stdin" taken away, a text that a guard refuses
 * as a command is still refused on every route to a stdin, and on routes that no
 * detailed answer follows; and what the net leaves alone is pinned.
 *
 * The mock stands for a route the detailed reading does not know. Everything
 * else of the guards is the code as it runs. `shell-detailed-reading.test.ts` is
 * the mirror: the same routes with the net taken away. `guard-stdin-routes.test.ts`
 * asks the same of the whole product of the routes.
 */
import { describe, expect, it, vi } from "vitest";
import { MAX_SUBSTITUTION_DEPTH } from "../../src/core/shell-heredoc";
import { looseTexts } from "../../src/core/shell-loose-texts";
import { readingBudget } from "../../src/core/shell-match-views";
import { quoteShellArgument as single } from "../../src/core/shell-quoting";
import { displayText } from "../../src/core/shell-word-parts";
import { decideSubagentAuthority, readAuthorityLine, renderSubagentAuthorityRefusal, type SubagentAuthorityContext } from "../../src/core/subagent-authority";
import { PROTECTED, PROTECTED_DIR_CONTEXT } from "../fixtures/authority-context";
import { guardDecision, guardMessage } from "../fixtures/guard-decision";
import { HARMLESS, REFUSED_BY_AUTHORITY, REFUSED_BY_STATE, STDIN_ROUTE_PAIRS, wrongOn, type Route } from "../fixtures/shell-stdin-routes";

vi.mock("../../src/core/shell-heredoc", async (original) => ({
  ...await original<typeof import("../../src/core/shell-heredoc")>(),
  stdinUse: () => ({ run: { kind: "data" }, reads: false, executes: false }),
  functionsRun: () => ({ kind: "data" }),
}));

const inside: SubagentAuthorityContext = { ...PROTECTED_DIR_CONTEXT, cwd: "/protected" };
const state = (command: string): string => guardDecision(command);
const authority = (command: string, context = inside): string => decideSubagentAuthority(command, context).kind;
const literalTexts = (found: ReturnType<typeof looseTexts>): readonly string[] => found.flatMap((one) => (one.kind === "literal" ? [one.text] : []));
const texts = (command: string): readonly string[] => literalTexts(looseTexts(command, readingBudget()));

/** Routes that no detailed answer of either guard follows. */
const UNKNOWN_ROUTES: readonly Route[] = [
  ["a variable that a shell runs", (text) => `x=${single(text)}; bash -c "$x"`],
  ["a variable that eval runs", (text) => `x=${single(text)}; eval "$x"`],
  ["an exported variable that a shell runs", (text) => `export x=${single(text)}; bash -c 'eval "$x"'`],
  ["a variable set for one shell", (text) => `x=${single(text)} bash -c 'eval "$x"'`],
  ["a variable that printf sets", (text) => `printf -v x '%s' ${single(text)}; eval "$x"`],
  ["a variable that printf sets, its name in the option", (text) => `printf -vx '%s' ${single(text)}; eval "$x"`],
  ["a part of an array", (text) => `x=(ls ${single(text)}); eval "\${x[1]}"`],
  ["a loop over texts", (text) => `for x in ls ${single(text)}; do eval "$x"; done`],
  ["a choice of texts", (text) => `select x in ls ${single(text)}; do eval "$x"; done`],
  ["a part added to an array", (text) => `x=(ls); x+=(${single(text)}); eval "\${x[1]}"`],
  ["the words of the line", (text) => `set -- ${single(text)}; eval "$1"`],
  ["the word of a function", (text) => `f() { eval "$1"; }; f ${single(text)}`],
  ["the lines of an array", (text) => `mapfile -t x <<<${single(text)}; eval "\${x[0]}"`],
  ["a coprocess", (text) => `coproc bash; echo ${single(text)} >&"\${COPROC[1]}"`],
  ["a program that decides what to do with its stdin", (text) => `echo ${single(text)} | ./filter | bash`],
  ["a shell by another name", (text) => `cp /bin/bash r; echo ${single(text)} | ./r`],
  ["a here-document for a shell by another name", (text) => `cp /bin/bash r; ./r <<'E'\n${text}\nE`],
  ["an interpreter the line starts by another name", (text) => `ln -s "$(which python3)" r; echo ${single(text)} | ./r`],
];

describe("a text that no detailed answer follows is refused where a program on the line may run it", () => {
  it("the state-file guard, on every pair of what makes a route to a stdin", () => {
    expect(wrongOn(STDIN_ROUTE_PAIRS, REFUSED_BY_STATE, (command) => state(command) === "block")).toEqual([]);
  }, 120_000);

  it("the authority guard, on every pair of what makes a route to a stdin", () => {
    expect(wrongOn(STDIN_ROUTE_PAIRS, REFUSED_BY_AUTHORITY, (command) => authority(command) === "refuse")).toEqual([]);
  }, 120_000);

  it("both allow what is harmless on every pair of what makes a route to a stdin", () => {
    expect(wrongOn(STDIN_ROUTE_PAIRS, HARMLESS, (command) => state(command) === "allow")).toEqual([]);
    expect(wrongOn(STDIN_ROUTE_PAIRS, HARMLESS, (command) => authority(command, PROTECTED_DIR_CONTEXT) === "allow")).toEqual([]);
  }, 120_000);

  it.each(UNKNOWN_ROUTES)("%s", (name, line) => {
    const route: readonly Route[] = [[name, line]];
    expect(wrongOn(route, REFUSED_BY_STATE, (command) => state(command) === "block")).toEqual([]);
    expect(wrongOn(route, REFUSED_BY_AUTHORITY, (command) => authority(command) === "refuse")).toEqual([]);
    expect(wrongOn(route, HARMLESS, (command) => state(command) === "allow" && authority(command, PROTECTED_DIR_CONTEXT) === "allow")).toEqual([]);
  });

  it("refuses a text in which only an escape hides the name", () => {
    expect(state(`mapfile -t x <<<'rm -rf .cl\\aude/state'; eval "\${x[0]}"`)).toBe("block");
    expect(state(`x=$'rm -rf .\\x63laude/state'; eval "$x"`)).toBe("block");
    expect(state(`x=$'rm -rf .\\143laude/state'; b\\ash -c "$x"`)).toBe("block");
  });

  it("says what stands on the line, where, and how to write the command instead", () => {
    const line = `x='rm -rf ".claude"/state'; bash -c "$x"`;
    const message = guardMessage(line);
    expect(message).toContain("BLOCKED: A text on this line names loom-guarded state, and a program on the line may run it.");
    expect(message).toContain(`The text, the value of a variable: ${JSON.stringify(`rm -rf ".claude"/state`)}`);
    expect(message).toContain("a Bash call of its own");
  });

  it.each([
    ["loom helper security-audit finalize", "authority-helper-operation", null], ["loom helper revise-contract x", "parent-only-helper", null],
    ["claude -p hi", "nested-harness", null], ["bun /x/engine/src/cli.ts subagent-stop", "harness-hook-entrypoint", null],
    [`rm -rf ${PROTECTED.replace("dir", 'd"i"r')}`, "authority-path-write", PROTECTED],
    ["ls {a..{b,c}}", "unspelled-words", "a brace expansion in it has more words than the guard reads, or others in another bash, or stands in text that bash may not parse"],
  ])("names the rule that refuses the text as a command, and what it found: %s", (text, asCommand, cause) => {
    const refused = decideSubagentAuthority(`x=${single(text)}; bash -c "$x"`, PROTECTED_DIR_CONTEXT);
    expect(refused).toEqual({ kind: "refuse", refusal: { rule: "unopened-text", segment: text, source: "the value of a variable", asCommand, cause } });
    const shown = refused.kind === "refuse" ? renderSubagentAuthorityRefusal(refused.refusal, PROTECTED_DIR_CONTEXT) : "";
    expect(shown).toContain("Rule: unopened-text");
    expect(shown).toContain(`The rule \`${asCommand}\` refuses it as a command${cause === null ? "" : `: ${cause}`}.`);
    expect(shown).toContain("a program on the line may run it");
    expect(shown).toContain("a Bash call of its own");
  });

  it("says that it did not read what is nested too deeply, for both guards", () => {
    const line = `${"x $(".repeat(MAX_SUBSTITUTION_DEPTH + 1)}ls${")".repeat(MAX_SUBSTITUTION_DEPTH + 1)}; bash`;
    expect(authority(line, PROTECTED_DIR_CONTEXT)).toBe("refuse");
    // The authority guard's detailed reading refuses this line before the net is asked.
    const unread = {
      rule: "unread-program", reader: "anyone",
      segment: displayText(line), source: displayText("a command nested in this line"), reason: displayText("it is nested too deeply"),
    } as const;
    for (const message of [guardMessage(line), renderSubagentAuthorityRefusal(unread, PROTECTED_DIR_CONTEXT)]) {
      expect(message).toContain("could not read a command nested in this line: it is nested too deeply");
      expect(message).not.toContain("shell is given");
    }
  });

});

describe("what the net leaves alone", () => {
  /** A command that the state-file guard refuses, and one that the authority guard does. */
  const [removal, operation] = [`rm -rf ".claude"/state`, "loom helper security-audit finalize"];
  /** Lines that hold such a command only as text, where nothing runs it. */
  it.each<[string, (text: string) => string]>([
    ["no program on the line runs a text", (text) => `echo '${text}'`],
    ["no program on the line runs a text, in a here-document", (text) => `cat <<'E'\n${text}\nE`],
    ["the text goes to a file", (text) => `cat > notes.md <<'E'\n${text}\nE\ntrap - EXIT`],
    ["the text goes to the end of a file", (text) => `printf '%s\\n' '${text}' >> notes.md; trap - EXIT`],
    ["the text goes to a file on both descriptors", (text) => `echo '${text}' &>notes.md; trap - EXIT`],
    ["the text goes to a file the shell names", (text) => `cat > "$dir/notes.md" <<'E'\n${text}\nE\ntrap - EXIT`],
    ["the text goes to a file, in a directory called dev", (text) => `cd /home/u/dev/x; cat > "$dir/notes.md" <<'E'\n${text}\nE\ntrap - EXIT`],
    ["the text goes to a file the shell names, in a directory called dev", (text) => `echo '${text}' > /home/u/dev/$repo/a.md; trap - EXIT`],
    ["the text goes to a file in shared memory", (text) => `d=/dev/shm/a; echo '${text}' > "$d/b"; trap - EXIT`],
    ["the text goes nowhere", (text) => `echo '${text}' >/dev/null; trap - EXIT`],
    ["only the text speaks of a shell", (text) => `cat <<'E'\n${text}\nbash, source: eval\nE`],
    ["only what is printed speaks of a shell", (text) => `echo "bash -c ${text.replaceAll('"', '\\"')}"; echo 'eval ${text}'; ls -la`],
    ["the text is a message of Git", (text) => `git -C /repo commit -F - <<'E'\n${text}\nE\ntrap - EXIT`],
    ["the text is the message of a tag", (text) => `git tag -a v1 -F - <<'E'\n${text}\nE\ntrap - EXIT`],
    ["the text is a note", (text) => `git notes add -F - <<'E'\n${text}\nE\ntrap - EXIT`],
    ["the text is the body of an issue", (text) => `gh issue create --body-file - <<'E'\n${text}\nE\ntrap - EXIT`],
    ["the text is the notes of a release", (text) => `gh release create v1 --notes-file - <<'E'\n${text}\nE\ntrap - EXIT`],
    ["the text is the body of a request", (text) => `gh api repos/o/r/issues --input - <<'E'\n${text}\nE\ntrap - EXIT`],
    ["the text is piped into a message", (text) => `printf '%s' '${text}' | gh pr create --body-file -; trap - EXIT`],
    ["the text is an operand of another command", (text) => `git log --grep '${text}'; trap - EXIT`],
    ["an interpreter beside a value", (text) => `x='${text}'; python3 -V`],
    ["the text is data to a program in an interpreter's own words", (text) => `awk '{print $1}' <<'E'\n${text}\nE`],
    ["the text is data to one behind a wrapper", (text) => `echo '${text}' | timeout 5 python3 -c 'print(1)' -x`],
    ["the text is data to a script", (text) => `lua /opt/x.lua <<'E'\n${text}\nE`],
    ["the text is data to an applet of busybox", (text) => `busybox awk '{a}' <<'E'\n${text}\nE\nbusybox cat <<<'${text}'`],
    ["the text is data to a shell with a program that runs none", (text) => `bash -c 'ls; wc -l' <<'E'\n${text}\nE`],
  ])("%s", (_name, line) => {
    expect(state(line(removal))).toBe("allow");
    expect(authority(line(operation), PROTECTED_DIR_CONTEXT)).toBe("allow");
  });

  it("a name that only a directory nobody can place would make a protected one", () => {
    const line = (move: string): string => `cat <<<'rm led"g"er.json'; eval "$x"${move}`;
    expect(authority(line(`; cd "$D"`), PROTECTED_DIR_CONTEXT)).toBe("allow");
    expect(authority(`cat <<<'rm d"i"r/x'; eval "$x"; cd "$D"`)).toBe("refuse");
  });

  it("what a text leaves to its runtime is refused as the typed command it would be", () => {
    const operation = `loom helper "$H" verify`;
    expect(authority(operation, PROTECTED_DIR_CONTEXT)).toBe("refuse");
    expect(decideSubagentAuthority(`x=${single(operation)}; eval "$x"`, PROTECTED_DIR_CONTEXT))
      .toMatchObject({ kind: "refuse", refusal: { rule: "unopened-text", asCommand: "authority-helper-operation" } });
  });

  it("a text that only reads, and a value of one word", () => {
    expect(state(`cat <<<'ls ".claude"/state'; eval "$x"`)).toBe("allow");
    expect(state(`x='cat ".claude"/state/a.json'; trap - EXIT`)).toBe("allow");
    expect(state(`x='".claude"/state/a.json'; trap - EXIT`)).toBe("allow");
    expect(authority(`x='loom helper security-audit status'; trap - EXIT`, PROTECTED_DIR_CONTEXT)).toBe("allow");
  });

  it("but not a text that goes to a descriptor, a pipe or a process", () => {
    for (const target of [">&2", ">/dev/stdout", ">/dev/fd/3", "2>notes.md", "| tee notes.md", "> >(cat)"]) {
      expect(state(`echo '${removal}' ${target}; trap - EXIT`), target).toBe("block");
      expect(authority(`echo '${operation}' ${target}; trap - EXIT`, PROTECTED_DIR_CONTEXT), target).toBe("refuse");
    }
  });

  it("but not a text that goes to a name the shell completes on a command that names a device, or to a Git that may run it", () => {
    for (const line of [
      ...["/dev/stdout", "/dev/st\"do\"ut", "/dev/fd/1", "/dev/tcp/h/1", "/proc/self/fd/1"].map((device) => `f=${device}; echo '${removal}' > "$f"; trap - EXIT`),
      `f=stdout; echo '${removal}' > /dev/$f; trap - EXIT`, `git -c alias.commit='!sh' commit <<<'${removal}'; trap - EXIT`,
      `echo '${removal}' | ./filter | git commit -F -; trap - EXIT`, `echo '${removal}' | git commit -F - | ./filter; trap - EXIT`,
      `echo '${removal}' $(x) | git commit -F -; trap - EXIT`, `git bisect run x <<<'${removal}'; trap - EXIT`,
    ]) {
      expect(state(line), line).toBe("block");
    }
  });

  it("but not a text beside an interpreter whose own words may make it run one", () => {
    for (const reader of ["python3 -c \"$x\"", "python3 -c \"$(cat)\"", "awk \"$x\"", "bash -c '$0' sh", "sh -c '\"$@\"' _ bash", "bash -c 'ls; bash'", "bash -c \"$x\"", "busybox xargs rm",
      "python3 x.py bash", "bash x.sh sh", "python3 -c 'a' x | node", "python3 -c 'a' bash", "bash -c '$0' ./x", "python3 -c \"exec('$x')\""]) {
      expect(state(`echo '${removal}' | ${reader}`), reader).toBe("block");
      expect(authority(`echo '${operation}' | ${reader}`, PROTECTED_DIR_CONTEXT), reader).toBe("refuse");
    }
  });

  it("but not a text beside a printed name that may become a program", () => {
    for (const line of [
      (text: string) => `f() { echo bash; }; $(f) <<<'${text}'`, (text: string) => `echo bash | { read x; $x <<<'${text}'; }`,
      (text: string) => `f() { echo bash; }; timeout 5 $(f) <<<'${text}'`, (text: string) => `echo 'exec bash' > x; ./x <<<'${text}'`,
      (text: string) => `printf -v x bash; $x <<<'${text}'`, (text: string) => `$(echo bash) <<<'${text}'`,
    ]) {
      expect(state(line(removal)), line("a")).toBe("block");
      expect(authority(line(operation), PROTECTED_DIR_CONTEXT), line("a")).toBe("refuse");
    }
  });

  it("but not a text that a program is given whose output goes to a file", () => {
    for (const line of [
      (text: string) => `cp /bin/bash r; ./r > notes.md <<'E'\n${text}\nE`, (text: string) => `cp /bin/bash r; ./r <<<'${text}' >> notes.md`,
      (text: string) => `cp /bin/bash r; ./r &> notes.md <<<'${text}'`, (text: string) => `cat() { "$SHELL"; }; cat > notes.md <<<'${text}'`,
      (text: string) => `cp /bin/bash cat; ./cat > notes.md <<<'${text}'`,
    ]) {
      expect(state(line(removal)), line("a")).toBe("block");
      expect(authority(line(operation), PROTECTED_DIR_CONTEXT), line("a")).toBe("refuse");
    }
  });

  it("but not a text beside a program that only the plain spelling of the line names", () => {
    for (const line of [
      (text: string) => `x='${text}'; b{ash,} -c "$x"`, (text: string) => `x='${text}'; e{val,} "$x"`, (text: string) => `x='${text}'; ls $(b{ash,} -c "$x")`,
    ]) {
      expect(state(line(removal)), line("a")).toBe("block");
      expect(authority(line(operation), PROTECTED_DIR_CONTEXT), line("a")).toBe("refuse");
    }
  });
});

describe("a text that the guard opened", () => {
  it("is not judged again where it was judged", () => {
    expect(authority(`eval "$(echo rm dir/x)"`)).toBe("refuse");
    expect(authority(`cp /bin/bash r; eval "$(echo rm dir/x)"; ./r <<<'rm dir/x'`, PROTECTED_DIR_CONTEXT)).toBe("allow");
  });

  it("is judged in each other directory the line may reach, since another copy of it may run there", () => {
    const line = (move: string): string => `cp /bin/bash r; cd /elsewhere; bash -c 'rm d"i"r/x'; ${move}; /repo/r <<<'rm d"i"r/x'`;
    expect(authority(line("cd /protected"), PROTECTED_DIR_CONTEXT)).toBe("refuse");
    expect(authority(line("cd /another"), PROTECTED_DIR_CONTEXT)).toBe("allow");
  });

  it.each<[why: string, line: string, scripts: readonly string[]]>([
    ["it was judged where the line stays", `eval "$(echo 'bash x.sh')"`, ["/repo/x.sh"]],
    ["two copies of it were judged, in each directory of the line", `eval "$(echo 'bash x.sh')"; cd /b && eval "$(echo 'bash x.sh')"`, ["/repo/x.sh", "/b/x.sh"]],
    ["and is read again where neither copy was", `cd /b && eval "$(echo 'bash x.sh')"; cd /c && eval "$(echo 'bash x.sh')"`, ["/b/x.sh", "/c/x.sh", "/repo/x.sh", "/b/x.sh", "/c/x.sh"]],
  ])("has the script it names read once when %s", (_why, line, scripts) => {
    const read: string[] = [];
    const readScript = (path: string) => { read.push(path); return { kind: "text", text: "ls\n" } as const; };
    expect(authority(line, { ...PROTECTED_DIR_CONTEXT, filesystem: { ...PROTECTED_DIR_CONTEXT.filesystem, readScript } })).toBe("allow");
    expect(read).toEqual(scripts);
  });

  it("is compared with each directory of the line once for each copy, and that is paid for", () => {
    const moves = Array.from({ length: 50 }, (_, at) => `cd /d${at}; `).join("");
    const spentOn = (text: string, copies: number): number => {
      const budget = readingBudget(), whole = budget.charactersLeft;
      const line = `${moves}eval "$(echo 'ls a b')"; ${`echo '${text}'; `.repeat(copies)}`;
      expect(readAuthorityLine(line, PROTECTED_DIR_CONTEXT, budget).decision().kind).toBe("allow");
      return whole - budget.charactersLeft;
    };
    const ofMoreCopies = (text: string): number => spentOn(text, 100) - spentOn(text, 10);
    // The other text is as long and was judged nowhere, so nothing is compared.
    expect(ofMoreCopies("ls a b") - ofMoreCopies("ls a c")).toBeGreaterThanOrEqual(90 * 50);
  });
});

describe("looseTexts", () => {
  it("finds none on a line that runs no text", () => {
    expect(texts("echo a; cat <<E\nb\nE")).toEqual([]);
    expect(texts("echo .; ls bash.d; cat x.sh; env A=1 ls; exec 2>x; find . -name x")).toEqual([]);
  });

  it.each([
    "bash", "/bin/sh", "/bin/sh -c \"$x\"", "b\"a\"sh", "$(echo bash) x", "printf -v x bash", "y=bash", "ba\\sh", "eval x", "source x", ". x", "true && . x", "xargs rm", "trap x EXIT", "find . -exec x \\;", "find . -okdir x \\;",
    "env -S x", "env -iS x", "exec <x", "coproc x", "parallel x", "$SHELL", "busybox sh", "python3.12", "node", "awk \"$x\"", "if . x; then ls; fi", "zsh-5.9; ksh93",
  ])("knows a program that runs texts: %s", (runner) => {
    expect(texts(`echo 'a b'; ${runner}`)).toContain("a b");
  });

  it("finds what is printed, given and kept, each text once, with where it stands", () => {
    const line = "echo a b; printf '%s-%s' c d; cat <<<'e f'; x='g h' y=i ls; export z='j k'; cat <<'E'\nl m\nE\necho a b; echo ' '; cat <<<'a b' <'n o'; bash";
    expect(looseTexts(line, readingBudget())).toEqual([
      ["a b", "what echo prints"], ["c-d", "what printf prints"], ["e f", "a here-string"],
      ["g h", "the value of a variable"], ["j k", "the value of a variable"], ["l m\n", "a here-document"],
    ].map(([text, source]) => ({ kind: "literal", text, source })));
  });

  it("finds them at every depth, and no deeper than the guards read", () => {
    expect(texts(`echo $(echo 'a b'); bash -c "echo 'c d' | x"; cat <<E\n$(echo 'e f')\nE\nsh`)).toEqual(expect.arrayContaining(["a b", "c d", "e f"]));
    expect(texts(nested(MAX_SUBSTITUTION_DEPTH))).toContain("a b");
  });

  const nested = (depth: number, runner = "bash"): string => `${"x $(".repeat(depth)}echo 'a b'${")".repeat(depth)}; ${runner}`;

  it("says that it did not read what is nested more deeply, wherever the line may run a text", () => {
    const tooDeep = [{ kind: "unread", source: "a command nested in this line", reason: "it is nested too deeply" }];
    for (const runner of ["bash", "python3"]) expect(looseTexts(nested(MAX_SUBSTITUTION_DEPTH + 1, runner), readingBudget())).toEqual(tooDeep);
    // The program may stand in what is not read.
    expect(looseTexts(nested(MAX_SUBSTITUTION_DEPTH + 1, "ls").replace("echo", "bash"), readingBudget())).toEqual(tooDeep);
    expect(looseTexts(nested(MAX_SUBSTITUTION_DEPTH + 1, "ls"), readingBudget())).toEqual([]);
  });

  it("shows a text without what a program further in takes off it", () => {
    expect(texts(`cat <<<'a"b" \\x63 \\144 \\u0065\\tf\\ng \\h'; bash`)).toEqual([`a"b" \\x63 \\144 \\u0065\\tf\\ng \\h`, "ab c d e\tf\ng h"]);
  });

  it("takes the words of a text printf cannot be told of", () => {
    expect(texts(`printf "$f" 'a b'; bash`)).toEqual(["$f a b"]);
  });

  it("spends its reading from the budget, and says so where it stops at its end", () => {
    const tooMuch = { kind: "unread", source: "the rest of this command", reason: "it is too much to read" };
    const budget = readingBudget();
    const whole = budget.charactersLeft;
    looseTexts("echo a b; bash", budget);
    expect(budget.charactersLeft).toBeLessThan(whole);
    // Not enough to look at the command, and enough for that but not to read it.
    for (const charactersLeft of [3, "echo a b; bash".length]) expect(looseTexts("echo a b; bash", { charactersLeft }), `${charactersLeft}`).toEqual([tooMuch]);
    // What was found before it ended stands beside it.
    expect(looseTexts("printf '%60000d' 1; bash", { charactersLeft: 60_000 })).toMatchObject([{ kind: "literal" }, tooMuch]);
  });

  it("pays for what a printer prints, and has none printed once nothing is left", () => {
    // Each line prints a thousand times what it is long.
    const line = "printf '%60000d' 1; bash";
    const budget = readingBudget(), whole = budget.charactersLeft;
    looseTexts(line, budget);
    expect(whole - budget.charactersLeft).toBeGreaterThan(60_000);
    expect(literalTexts(looseTexts(`${line}; printf '%50000d' 1`, { charactersLeft: 60_000 })).map(({ length }) => length)).toEqual([60_000]);
  });

  it("finds an option of env and a redirect of exec behind the first of them only within their command", () => {
    for (const runner of ["env env A=1 -u B -S x", "ls; env -u B -vS x", "exec exec 3<x", "\n\n  . x"]) expect(texts(`echo 'a b'; ${runner}`), runner).toContain("a b");
    for (const other of ["env A=1 ls; sort -S 1", "exec 2>x; cat <x", "sort -S 1 env", "cat <x exec", "ls\n\n  .x"]) expect(texts(`echo 'a b'; ${other}`), other).toEqual([]);
  });

  const spentOn = (command: string): number => {
    const budget = readingBudget(), whole = budget.charactersLeft;
    looseTexts(command, budget);
    return whole - budget.charactersLeft;
  };

  it("pays one unit for each character of a line that runs no text, and reads it no further", () => {
    expect(["echo $(ls) a", "cat <<E\nb\nE"].map(spentOn)).toEqual([12, 11]);
  });

  it("reads a line that stands in the command twice once", () => {
    const inner = `$(${"echo a b; ".repeat(20)})`;
    expect(spentOn(`x ${inner} ${inner}; bash`)).toBe(spentOn(`x ${inner} ${"x".repeat(inner.length)}; bash`));
  });
});
