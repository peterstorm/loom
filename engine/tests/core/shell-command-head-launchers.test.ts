/**
 * A launcher's directory options, as the wrapper unwrap reads them
 * (core/shell-command-head `resolvedInterpreter`, `resolvedCommand`; loom#286
 * rf-286c pr-test-analyzer-1). The move resolver turns these directories into
 * a launcher move (core/shell-directory-moves), so every spelling of the
 * option is pinned here, at the seam it is read through: the directory each
 * option names, in order, and null for one the guard cannot read.
 */
import { describe, expect, it } from "vitest";
import { analyzeCommandHead, envSplitText, resolvedCommand, resolvedInterpreter, shellWords } from "../../src/core/shell-command-head";

/** What `line` resolves to through its wrapper chain. */
const resolved = (line: string) => {
  const [head, ...args] = shellWords(line);
  return resolvedInterpreter(head ?? "", args);
};

describe("a launcher's directory options", () => {
  it.each<[string, readonly (string | null)[]]>([
    ["env -C /tmp/x rm y", ["/tmp/x"]],
    ["env -C/tmp/x rm y", ["/tmp/x"]],
    ["env --chdir /tmp/x rm y", ["/tmp/x"]],
    ["env --chdir=/tmp/x rm y", ["/tmp/x"]],
    // The option word is matched after quote removal; a separate value word is read as written.
    ["env \"-C\" /tmp/x rm y", ["/tmp/x"]],
    ["env -C '/tmp/x' rm y", ["'/tmp/x'"]],
    ["sudo -D /tmp/x rm y", ["/tmp/x"]],
    ["sudo --chdir /tmp/x rm y", ["/tmp/x"]],
    ["sudo --chdir=/tmp/x rm y", ["/tmp/x"]],
    ["nice env -C /tmp/x rm y", ["/tmp/x"]],
  ])("%s runs rm in the directory its option names", (line, directories) => {
    expect(resolved(line)).toEqual({ head: "rm", args: ["y"], directories });
  });

  it.each<[string, readonly (string | null)[]]>([
    // A value fused into a quoted option word lost its quoting with the option's.
    ["env \"-C/tmp/x\" rm y", [null]],
    ["env '--chdir=/tmp/x' rm y", [null]],
  ])("%s names a directory the guard cannot read", (line, directories) => {
    expect(resolved(line)).toEqual({ head: "rm", args: ["y"], directories });
  });

  it("reads an option cluster holding the letter as a directory it cannot read", () => {
    expect(resolved("env -iC /tmp/x rm y")?.directories).toEqual([null]);
  });

  it("collects the directories of a chain of launchers in order", () => {
    expect(resolved("env -C /repo/a env -C /tmp/x rm y")).toEqual({ head: "rm", args: ["y"], directories: ["/repo/a", "/tmp/x"] });
    expect(resolved("env -C /repo/a -C /tmp/x rm y")).toEqual({ head: "rm", args: ["y"], directories: ["/repo/a", "/tmp/x"] });
  });

  it.each(["timeout 5 rm y", "nice rm y", "git -C /tmp/x status", "rm y"])("%s names no launcher directory", (line) => {
    expect(resolved(line)?.directories).toEqual([]);
  });

  it("a launcher with no command launches nothing, and names no directory", () => {
    expect(resolved("env -C")).toEqual({ head: "env", args: ["-C"], directories: [] });
  });

  it("keeps the analyzed command's cut beside the directories, each as that cut reads its word", () => {
    const line = "env -C '/tmp/x' rm y";
    const asWritten = analyzeCommandHead(line, "as-bash-splits");
    const judged = analyzeCommandHead(line, "head-judgment");
    expect(asWritten && resolvedCommand(asWritten)).toEqual({ cut: "as-bash-splits", head: "rm", args: ["y"], directories: ["'/tmp/x'"] });
    expect(judged && resolvedCommand(judged)).toEqual({ cut: "head-judgment", head: "rm", args: ["y"], directories: ["/tmp/x"] });
  });
});

describe("the text env splits into a command line", () => {
  it.each<[string, string, string | null]>([
    ["env -S 'rm y' z", "rm", "rm y z"], ["env -iS'rm y'", "rm", "rm y"], ["env --split-string='rm y'", "rm", "rm y"], ["env --sp 'rm y'", "rm", "rm y"],
    ["env --s='rm a=b'", "rm", "rm a=b"], ["env A=1 nice env -S 'rm y'", "rm", "rm y"], ["env -S 'env -S rm y'", "rm", "env -S rm y"],
    ["sudo -S rm y", "rm", null], ["env -u S rm y", "rm", null], ["env -uS rm y", "rm", null], ["env rm -S y", "rm", null], ["rm -S y", "rm", null],
  ])("%s runs %s, and splits %j", (line, head, splitText) => {
    expect(resolved(line)?.head).toBe(head);
    expect(envSplitText(shellWords(line))).toBe(splitText);
  });

  it.each<[string, string | null]>([
    ["flock /tmp/l env -S 'rm y'", "rm y"], ["flock /tmp/l env -S 'rm y' z", "rm y z"], ["strace -f doas /usr/bin/env -i A=1 -u B -S 'rm y'", "rm y"],
    // The operand is called env too, or stands where an option of env would.
    ["chroot /srv/env env -S 'rm y'", "rm y"], ["chroot /srv/env 5 env -S 'rm y'", "rm y"], ["flock \"env\" e'n'v -S 'rm y'", "rm y"],
    ["flock l env -- -S 'rm y'", null], ["flock l env A=1 sort -S 1G", null], ["flock l env -u -S rm y", null], ["flock -S 'rm y' env", null], ["flock l env", null], ["flock l env -S", ""], ["-S 'rm y'", null],
  ])("behind a command that no list knows: %s splits %j", (line, splitText) => expect(envSplitText(shellWords(line))).toBe(splitText));
});
