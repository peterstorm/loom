/**
 * The detailed reading of a line (core/shell-nested-programs, core/shell-heredoc)
 * with the net under it taken away: each route by which a text gets to a shell's
 * stdin is followed to that shell, by both Bash guards and by the Git rule, which
 * has no net.
 *
 * The mirror of `shell-loose-texts.test.ts`, which takes the detailed reading
 * away. Without this file a route that is no longer followed would show only in
 * another rule's name. `guard-stdin-routes.test.ts` asks the same of the whole
 * product of the routes.
 */
import { describe, expect, it, vi } from "vitest";
import { decideSharedTreeGit } from "../../src/core/shared-tree-git";
import { looseTexts } from "../../src/core/shell-loose-texts";
import { readingBudget } from "../../src/core/shell-match-views";
import { decideSubagentAuthority, type SubagentAuthorityContext } from "../../src/core/subagent-authority";
import { PROTECTED_DIR_CONTEXT } from "../fixtures/authority-context";
import { guardDecision } from "../fixtures/guard-decision";
import { HARMLESS, REFUSED_BY_AUTHORITY, REFUSED_BY_STATE, STDIN_ROUTE_PAIRS, wrongOn } from "../fixtures/shell-stdin-routes";

vi.mock("../../src/core/shell-loose-texts", async (original) => ({
  ...await original<typeof import("../../src/core/shell-loose-texts")>(),
  looseTexts: () => [],
}));

/** Every script can be read and is harmless, so `. /dev/stdin` is not refused as one that nobody could read. */
const outside: SubagentAuthorityContext = {
  ...PROTECTED_DIR_CONTEXT, filesystem: { ...PROTECTED_DIR_CONTEXT.filesystem, readScript: () => ({ kind: "text", text: "ls\n" }) },
};
const inside: SubagentAuthorityContext = { ...outside, cwd: "/protected" };
const authority = (command: string, context: SubagentAuthorityContext): string => {
  const decision = decideSubagentAuthority(command, context);
  return decision.kind === "allow" ? "allow" : decision.refusal.rule;
};
const git = (command: string): string => (decideSharedTreeGit(command, PROTECTED_DIR_CONTEXT, () => ({ kind: "project" })) === null ? "allow" : "refuse");

const wrong = (texts: readonly string[], isRight: (command: string) => boolean): readonly string[] => wrongOn(STDIN_ROUTE_PAIRS, texts, isRight);

describe("with no net under it, the detailed reading follows a text to the shell that runs it", () => {
  it("and the net is away", () => expect(looseTexts("x='a b'; bash -c \"$x\"", readingBudget())).toEqual([]));

  it("for the state-file guard, on every pair of what makes a route to a stdin", () => {
    expect(wrong(REFUSED_BY_STATE, (command) => guardDecision(command) === "block")).toEqual([]);
  }, 120_000);

  it("for the authority guard, on every pair of what makes a route to a stdin", () => {
    expect(wrong(REFUSED_BY_AUTHORITY, (command) => authority(command, inside) !== "allow")).toEqual([]);
    // On a line that concerns authority, a file that nobody can read (`<(…)`) is refused first, whoever gets the text. This text
    // concerns none, so only who follows it to its shell refuses it.
    expect(wrong(["claude -p hi"], (command) => authority(command, outside) === "nested-harness")).toEqual([]);
  }, 120_000);

  it("for the Git rule, on every pair of what makes a route to a stdin", () => {
    expect(wrong(["git st\"as\"h", "cd src && git -C . add -A"], (command) => git(command) === "refuse")).toEqual([]);
    expect(wrong([...HARMLESS, "git status --short"], (command) => git(command) === "allow")).toEqual([]);
  }, 120_000);
});

describe("a here-document is given to the segment its opener stands in", () => {
  const removal = `rm -rf ".claude"/state`;
  const documented = (line: string): string => `${line}\n${removal}\nE`;

  it.each([
    "bash <<'E'", "ls; bash <<'E'; cat a", "cat a | bash <<'E' | wc -l", "ls && { bash <<'E'; }", "cat <<'E' | bash", "cat a; cat <<'E' | bash; ls", "{ cat <<'E'; } | bash",
    "while command read -r l; do eval \"$l\"; done <<'E'", "while read -r l; do builtin eval \"$l\"; done <<'E'", "while builtin read -r l; do command eval \"$l\"; done <<'E'",
    "echo \"$(ls)\" $(ls); bash <<'E'", "bash 0<<'E' && ls", "cat <<'F' <<'E' | bash; ls\nx\nF",
  ])("which runs it: %s", (line) => {
    expect(guardDecision(documented(line))).toBe("block");
    expect(git(documented(line).replace(removal, "git st\"as\"h"))).toBe("refuse");
  });

  it.each([
    "cat <<'E'", "bash -c 'ls'; cat <<'E'", "cat <<'E'; bash x.sh", "ls | bash; cat <<'E' | wc -l", "bash x.sh <<'E'", "cat <<'E' > notes.md; echo ls | bash", "echo \"$(ls)\" $(ls); cat <<'E'; echo ls | bash",
    "bash <<'F'; cat <<'E'\nls\nF",
  ])("which only reads it: %s", (line) => {
    expect(guardDecision(documented(line))).toBe("allow");
    expect(git(documented(line).replace(removal, "git st\"as\"h"))).toBe("allow");
  });
});
