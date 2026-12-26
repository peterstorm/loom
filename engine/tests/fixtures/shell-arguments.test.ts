/** A printed command read back is what a shell would pass, and a text without the command is refused. */
import { describe, expect, it } from "vitest";
import { quoteShellArgument } from "../../src/core/shell-quoting";
import { printedOperationArgs, shellArguments } from "./shell-arguments";

describe("shellArguments", () => {
  it("reads quoted, escaped and joined parts as one word each", () => {
    expect(shellArguments(String.raw`--reason 'a b' it\'s 'x'"y" ''`)).toEqual(["--reason", "a b", "it's", 'x"y"', ""]);
    expect(shellArguments("  ")).toEqual([]);
  });

  it.each(["src/it's.ts", "two words", "$(id)", "a\\b"])("reads back what the production quoting wrote for %s", (word) => {
    expect(shellArguments(quoteShellArgument(word))).toEqual([word]);
  });
});

describe("printedOperationArgs", () => {
  it("gives the words after the named operation", () => {
    expect(printedOperationArgs("do it first: helper orchestration rescope-task --task T2", "rescope-task")).toEqual(["--task", "T2"]);
  });

  it.each(["no command", "helper orchestration add-task --file a.ts", "helper revise-contract --task T2"])("refuses a text that does not print it: %s", (text) => {
    expect(() => printedOperationArgs(text, "rescope-task")).toThrow(`expected a printed rescope-task command, got: ${text}`);
  });
});
