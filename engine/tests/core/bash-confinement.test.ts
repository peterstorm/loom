import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { confinementFile, confiningWords, type WriteLimits } from "../../src/core/bash-confinement";

const LIMITS: WriteLimits = { readOnly: ["/main", "/git"], writable: ["/git/worktrees", "/main/w"], pinned: ["/git/worktrees/w"], sealed: ["/main/w/.git"] };
const path = fc.string({ minLength: 1 }).map((name) => `/${name.replaceAll("\0", "")}`);

describe("confiningWords", () => {
  it("mounts what is sealed after what is writable, and that after what is read-only, for bubblewrap", () => {
    expect(confiningWords({ kind: "bubblewrap", program: "/bin/bwrap" }, LIMITS)).toEqual([
      "/bin/bwrap", "--dev-bind", "/", "/",
      "--ro-bind", "/main", "/main", "--ro-bind", "/git", "/git",
      "--bind", "/git/worktrees", "/git/worktrees", "--bind", "/main/w", "/main/w", "--bind", "/git/worktrees/w", "/git/worktrees/w",
      "--ro-bind", "/main/w/.git", "/main/w/.git", "--",
    ]);
  });

  it("orders its rules the same way for Seatbelt, whose last match decides", () => {
    expect(confiningWords({ kind: "seatbelt", program: "/usr/bin/sandbox-exec" }, LIMITS)).toEqual(["/usr/bin/sandbox-exec", "-p",
      "(version 1)(allow default)" +
      '(deny file-write* (subpath "/main"))(deny file-write* (subpath "/git"))' +
      '(allow file-write* (subpath "/git/worktrees"))(allow file-write* (subpath "/main/w"))' +
      '(deny file-write* (literal "/git/worktrees/w"))(deny file-write* (literal "/main/w/.git"))',
    ]);
  });

  it("property: no path can end its string in a Seatbelt profile and add a rule of its own", () => {
    fc.assert(fc.property(path, (name) => {
      const profile = confiningWords({ kind: "seatbelt", program: "s" }, { readOnly: [name], writable: [], pinned: [], sealed: [] })[2]!;
      const outside = profile.replace(/"(?:[^"\\]|\\[\s\S])*"/g, "PATH");
      expect(outside).toBe("(version 1)(allow default)(deny file-write* (subpath PATH))");
    }));
  });
});

describe("confinementFile", () => {
  it("starts the shell again with the command it was given, quoting each path", () => {
    expect(confinementFile({ kind: "bubblewrap", program: "/bin/bwrap" }, { readOnly: ["/it's"], writable: [], pinned: [], sealed: [] })).toBe(
      "export LOOM_CONFINED=1\nexec '/bin/bwrap' '--dev-bind' '/' '/' '--ro-bind' '/it'\\''s' '/it'\\''s' '--' \"$loom_shell\" -c \"$loom_command\" \"$loom_shell\" \"$@\"\n");
  });
});
