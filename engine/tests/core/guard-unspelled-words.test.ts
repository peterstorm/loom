/**
 * core/shell-line-lexer — the plain spelling writes out the words of brace expansions as far as one room goes, and says
 * when it did not write them all. A command of which some words are not known is no command that a guard has read, so
 * each Bash guard refuses it, whatever it is and wherever the words are missing.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { commandNamesRebound } from "../../src/core/shell-command-head";
import { plainReading } from "../../src/core/shell-line-lexer";
import { readingBudget } from "../../src/core/shell-match-views";
import { decideSharedTreeGit, sharedTreeGitRefusal } from "../../src/core/shared-tree-git";
import { decideSubagentAuthority, renderSubagentAuthorityRefusal, securityAuditVerifyInvocations } from "../../src/core/subagent-authority";
import { PROTECTED_DIR_CONTEXT } from "../fixtures/authority-context";
import { guardDecision, guardMessage } from "../fixtures/guard-decision";
import { isUnspelled, plainTextOf } from "../fixtures/plain-text";

const git = (line: string) => decideSharedTreeGit(line, PROTECTED_DIR_CONTEXT, () => ({ kind: "elsewhere" }));

/** What each guard answers. No repository is this project's, so the Git rule refuses a line only for what it did not read. */
const answers = (line: string) => ({
  state: guardDecision(line),
  authority: decideSubagentAuthority(line, PROTECTED_DIR_CONTEXT).kind,
  verify: securityAuditVerifyInvocations(line, PROTECTED_DIR_CONTEXT).length > 0,
  git: git(line)?.effect.kind ?? null,
});
const REFUSED = { state: "block", authority: "refuse", verify: true, git: "unread-line" };
const ALLOWED = { state: "allow", authority: "allow", verify: false, git: null };

/** Uses up the room for the words of a line. Each of its words is written out by itself. */
const SPENT = "echo {1..100}{1..150}; ".repeat(2);
/** More words than any room holds. */
const TOO_MANY = "{1..100}".repeat(4);

describe("a command of which some words are not known is refused by every guard", () => {
  it.each([
    ["its name", "{loom,helper,x}{,}"],
    ["a name joined to quotes", '{git,stash}""'],
    ["an argument", "ls {a,b}{c,d}"],
    ["the operation of a helper", 'loom helper security-audit {inspect-ballots,x}""'],
    ["behind a wrapper", 'env A=1 {nice,loom}""'],
    ["in a substitution", 'echo "$({a,b}{c,d})"'],
    ["in backticks", "echo `{a,b}{c,d}`"],
    ["in a here-document", "cat <<E\n$({a,b}{c,d})\nE"],
    ["in a group", "{ {a,b}{c,d}; }"],
    ["in a loop", "while read x; do {a,b}{c,d}; done"],
    ["in an array", "x=({a,b}{c,d})"],
    ["before a comment", "ls {a,b}{c,d} # done"],
    ["in a pipe", "ls | {a,b}{c,d} | wc -l"],
  ])("%s, where the words before it used up the room", (_name, command) => {
    expect(plainReading(`${SPENT}${command}`).kind).toBe("unspelled");
    expect(answers(`${SPENT}${command}`)).toEqual(REFUSED);
  });

  it.each([
    ["more than the room", `ls ${TOO_MANY}`],
    ["a long list joined to them", `ls p{${TOO_MANY},tail}`],
    ["a range that is longer than the room", "touch f{1..30000}"],
    ["words that bash versions make otherwise", "echo {a..{b,c}}"],
    ["groups nested too deep to follow", `ls ${"{b,".repeat(201)}c${"}".repeat(201)}`],
    ["more empty words than are kept, before a text", `ls ${"{,}".repeat(8)}x`],
    ["a redirect to a word that bash versions make otherwise", "ls > b{x..','}"],
    ["a redirect whose one word stands too deep", `ls > ${"{,".repeat(201)}c${"}".repeat(201)}`],
    ["a brace word in a text bash may not parse as it was read", "ls {a,b} $(("],
    ["a brace in a text that nests deeper than the guard reads", `ls ${"$((".repeat(300)}1${"))".repeat(300)} {a,b}`],
  ])("by itself: %s", (_name, command) => {
    expect(plainReading(command).kind).toBe("unspelled");
    expect(answers(command)).toEqual(REFUSED);
  });

  it("in a text that a shell of the line runs, and in the text of an eval", () => {
    for (const line of [`bash -c 'ls ${TOO_MANY}'`, `eval 'ls ${TOO_MANY}'`]) {
      expect(answers(line), line).toMatchObject({ authority: "refuse", verify: true, git: "unread-line" });
    }
  });

  it("says so, and what to do", () => {
    const line = `ls ${TOO_MANY}`;
    const decision = decideSubagentAuthority(line, PROTECTED_DIR_CONTEXT);
    expect(decision).toMatchObject({ kind: "refuse", refusal: { rule: "unspelled-words" } });
    const write = git(line);
    for (const message of [
      guardMessage(line),
      decision.kind === "refuse" ? renderSubagentAuthorityRefusal(decision.refusal, PROTECTED_DIR_CONTEXT) : "",
      write === null ? "" : sharedTreeGitRefusal("T1", write),
    ]) {
      expect(message).toContain("cannot tell every word");
      expect(message).toContain("Write the words out");
      expect(message).not.toContain("shell is given");
    }
  });

  it("trusts no command by its name on such a line", () => {
    expect(commandNamesRebound(`cat ${TOO_MANY}`, readingBudget())).toBe(true);
    expect(commandNamesRebound("cat {a,b}", readingBudget())).toBe(false);
  });
});

describe("a command of which every word is known is judged by its words", () => {
  it.each([
    ["words that fit the room", "ls {a,b}{c,d}"],
    ["a range of some hundred numbers", 'x="$(printf "%s " {1..900})"'],
    ["the words of a loop, which name no command", "for i in {1..30000}; do echo $i; done"],
    ["paths behind a variable, which are read as one word", `ls $dir/${TOO_MANY}`],
    ["a redirect to several words, which bash refuses", `ls > {a,b}`],
    ["empty words that nothing is joined to", `ls ${"{,}".repeat(8)}`],
    ["quoted braces", `echo '${TOO_MANY}'`],
  ])("%s", (_name, command) => expect(answers(command)).toEqual(ALLOWED));

  it("a range is counted out as far as the room goes", () => {
    const text = plainTextOf("ls {1..900} {-0300..0}").split(" ");
    expect([text.length, text[900], text[901], text.at(-1)]).toEqual([1 + 900 + 301, "900", "-0300", "00000"]);
  });
});

/** What a list with these options and a text on either side is to bash, and how it is written. */
const word = fc.record({
  before: fc.constantFrom("", "p", '""'),
  options: fc.array(fc.constantFrom("a", "bb", "ccc"), { minLength: 2, maxLength: 5 }),
  after: fc.constantFrom("", "s", '""'),
}).map(({ before, options, after }) => ({
  written: `${before}{${options.join(",")}}${after}`,
  words: options.map((option) => `${before}${option}${after}`),
}));

describe("whatever was spent before it, a command is spelled whole or refused", () => {
  /** Lines that use up from nothing to more than the whole room. */
  const spending = fc.array(fc.integer({ min: 1, max: 150 }), { maxLength: 12 })
    .map((sizes) => sizes.map((size) => `echo {1..100}{1..${size}}; `).join(""));

  it("property: its words are bash's, or each guard refuses the line", () => {
    fc.assert(fc.property(spending, fc.array(word, { minLength: 1, maxLength: 4 }), (before, words) => {
      const line = `${before}${words.map(({ written }) => written).join(" ")}`;
      if (isUnspelled(line)) expect(answers(line)).toEqual(REFUSED);
      else expect(plainTextOf(line).split("; ").at(-1)).toBe(words.flatMap((one) => one.words).join(" "));
    }), { numRuns: 40, endOnFailure: true });
  });

  it("the property has both cases", () => {
    const kinds = [0, 1, 2, 3, 4].map((count) => plainReading(`${"echo {1..100}{1..150}; ".repeat(count)}{a,b}s`).kind);
    expect(new Set(kinds)).toEqual(new Set(["readable", "unspelled"]));
  });
});

describe("only the words that are written out take up the room", () => {
  /** Most of the room, so that it is not there twice. */
  const LARGE = "{1..100}{1..120}";

  it("those of a line that continues are written once it is joined", () => {
    expect(plainReading(`echo ${LARGE}`).kind).toBe("readable");
    expect(plainReading(`echo ${LARGE} ${LARGE}`).kind).toBe("unspelled");
    expect(plainReading(`echo ${LARGE} \\\n a \\\n b`).kind).toBe("readable");
    expect(plainTextOf(`echo \\\n ${LARGE}`)).toBe(plainTextOf(`echo  ${LARGE}`));
  });

  it("those in a substitution that a brace word holds are written with the word", () => {
    expect(plainReading(`echo {$(echo ${LARGE}),b}`).kind).toBe("readable");
  });

  it("those in backticks are written once, however often the line around them is read", () => {
    expect(plainReading(`echo {a,b}; echo \`echo ${LARGE}\``).kind).toBe("readable");
  });
});
