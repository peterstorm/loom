/**
 * The assignments of a simple command (core/shell-assignment), and that every
 * reader of a command's start — the recorder, the guards' bindings and the
 * path pieces — finds the same ones.
 */
import { describe, expect, it } from "vitest";
import { assignmentPrefix, assignmentWord, pastAssignment } from "../../src/core/shell-assignment";
import { bindingNames, isReadOnlySubcommandInvocation } from "../../src/core/shell-command-head";
import { wordPieces } from "../../src/core/shell-path-pieces";
import { extractShellWriteTargets } from "../../src/core/shell-write-targets";

describe("assignmentWord", () => {
  it.each([
    ["a=1", { name: "a", value: "1", whole: true }],
    ["a=", { name: "a", value: "", whole: true }],
    ["a+=1", { name: "a", value: "1", whole: false }],
    ["a[0]=1", { name: "a", value: "1", whole: false }],
    ["a[0]+=1", { name: "a", value: "1", whole: false }],
    ["a[b[0]=c]=x=y", { name: "a", value: "x=y", whole: false }],
    ["a['=]']=1", { name: "a", value: "1", whole: false }],
  ])("reads %s", (word, assignment) => expect(assignmentWord(word)).toEqual(assignment));

  it.each(["a", "1a=1", "-a=1", "a[0]", "a[0=1", "a+b=1", "=1", ""])("reads no assignment in `%s`", (word) =>
    expect(assignmentWord(word)).toBeNull());
});

it("assignmentPrefix gives the assignments before a command, values as written, and the command", () => {
  expect(assignmentPrefix("A='x y' b[0 1]=2  cmd a=1")).toEqual({
    assignments: [{ name: "A", value: "'x y'", whole: true }, { name: "b", value: "2", whole: false }],
    rest: "cmd a=1",
  });
});

it.each<[string, readonly string[], number | null]>([
  ["a word", ["a=1", "cmd"], 1],
  ["a subscript cut at a blank", ["a[0", "+", "1]=x", "cmd"], 3],
  ["the same with an `=` in it", ["a[0", "b=1]=x", "cmd"], 2],
  ["the end of one a separator cut", ["1]=x", "cmd"], 1],
  ["a subscript that never closes", ["a[0", "cmd"], null],
  ["a command", ["cmd", "a=1"], null],
  ["a command before what looks like a subscript's end", ["cmd", "1]=x"], null],
  ["nothing", [], null],
])("pastAssignment passes %s", (_name, words, past) => expect(pastAssignment(words, 0)).toBe(past));

describe("every reader of a command's start", () => {
  it.each(["a=1", "a+=1", "a[0]=1", "a[0 + 1]=1", "a=1 b+=2"])("the recorder sees the write behind `%s`", (prefix) => {
    expect(extractShellWriteTargets(`${prefix} cp b.ts a.ts`)).toEqual(["a.ts"]);
    expect(extractShellWriteTargets(`${prefix} tee a.ts`)).toEqual(["a.ts"]);
  });

  it("a binding is named without its operator or subscript", () => {
    expect(bindingNames("PATH+=:/x")).toEqual(["PATH"]);
    expect(bindingNames("a[0]=1 b=2")).toEqual(["a", "b"]);
  });

  it("a prefix a classifier does not know to be inert keeps a command from being read-only", () => {
    expect(isReadOnlySubcommandInvocation("LC_ALL=C sort a")).toBe(true);
    expect(isReadOnlySubcommandInvocation("LC_ALL+=C sort a")).toBe(true);
    expect(isReadOnlySubcommandInvocation("LD_PRELOAD+=x sort a")).toBe(false);
  });

  it.each(["T=/tm[p]", "T+=/tm[p]", "T[0]=/tm[p]"])("the value of `%s` may be globbed where the name is read", (word) =>
    expect(wordPieces(word, "shell-word")).toContainEqual({ text: "/tm[p]", expansion: "globbed" }));

  it("the value of an option is not", () =>
    expect(wordPieces("--t=/tm[p]", "shell-word")).toContainEqual({ text: "/tm[p]", expansion: "embedded" }));
});
