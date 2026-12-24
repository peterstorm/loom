import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { attemptLimits, confinementFile, confiningWords, type RealPath, type WriteLimits } from "../../src/core/bash-confinement";

/** A path no test looks up, taken as resolved. */
const real = (path: string): RealPath => path as RealPath;
const LIMITS: WriteLimits = { readOnly: ["/main", "/git"].map(real), writable: ["/git/worktrees", "/main/w"].map(real), sealed: ["/main/w/.git"].map(real) };
const path = fc.string({ minLength: 1 }).map((name) => real(`/${name.replaceAll("\0", "")}`));

describe("confiningWords", () => {
  it("mounts what is sealed after what is writable, and that after what is read-only, for bubblewrap", () => {
    expect(confiningWords({ kind: "bubblewrap", program: "/bin/bwrap" }, LIMITS)).toEqual([
      "/bin/bwrap", "--dev-bind", "/", "/",
      "--ro-bind", "/main", "/main", "--ro-bind", "/git", "/git",
      "--bind", "/git/worktrees", "/git/worktrees", "--bind", "/main/w", "/main/w",
      "--ro-bind", "/main/w/.git", "/main/w/.git", "--",
    ]);
  });

  it("orders its rules the same way for Seatbelt, whose last match decides, and keeps each writable directory itself in place", () => {
    expect(confiningWords({ kind: "seatbelt", program: "/usr/bin/sandbox-exec" }, LIMITS)).toEqual(["/usr/bin/sandbox-exec", "-p",
      "(version 1)(allow default)" +
      '(deny file-write* (subpath "/main"))(deny file-write* (subpath "/git"))' +
      '(allow file-write* (subpath "/git/worktrees"))(allow file-write* (subpath "/main/w"))' +
      '(deny file-write* (literal "/git/worktrees"))(deny file-write* (literal "/main/w"))' +
      '(deny file-write* (subpath "/main/w/.git"))',
    ]);
  });

  it("property: no path can end its string in a Seatbelt profile and add a rule of its own", () => {
    fc.assert(fc.property(path, (name) => {
      const profile = confiningWords({ kind: "seatbelt", program: "s" }, { readOnly: [name], writable: [], sealed: [] })[2]!;
      const outside = profile.replace(/"(?:[^"\\]|\\[\s\S])*"/g, "PATH");
      expect(outside).toBe("(version 1)(allow default)(deny file-write* (subpath PATH))");
    }));
  });
});

describe("attemptLimits", () => {
  const PLACE = { mainTree: real("/main"), mainAdmin: null, root: real("/main/w"), admin: real("/main/.git/worktrees/w"), shared: real("/main/.git"), record: "loom-attempt" };

  it("leaves the worktree and Git's entries writable, and seals what says whose worktree it is", () => {
    expect(attemptLimits(PLACE)).toEqual({
      readOnly: ["/main", "/main/.git"],
      writable: ["/main/.git/worktrees", "/main/w", "/main/.git/worktrees/w"],
      sealed: ["/main/w/.git", ...["loom-attempt", "commondir", "gitdir", "loom-confinement"].map((name) => `/main/.git/worktrees/w/${name}`)],
    });
  });

  it("seals the main tree's own entry when it is a linked worktree too", () => {
    expect(attemptLimits({ ...PLACE, mainAdmin: real("/main/.git/worktrees/main") }).sealed).toContain("/main/.git/worktrees/main");
  });
});

describe("confinementFile", () => {
  it("starts the shell again with the command it was given, quoting each path", () => {
    expect(confinementFile({ kind: "bubblewrap", program: "/bin/bwrap" }, { readOnly: [real("/it's")], writable: [], sealed: [] })).toBe(
      "export LOOM_CONFINED=1\nexec '/bin/bwrap' '--dev-bind' '/' '/' '--ro-bind' '/it'\\''s' '/it'\\''s' '--' \"$loom_shell\" -c \"$loom_command\" \"$loom_shell\" \"$@\"\n");
  });
});
