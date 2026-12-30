/**
 * `extractShellWriteTargets`: the destinations of a literal `mv`, `git mv` or
 * `cp` mint shell FileWrites (FR-034, AS-041), beside the redirect and `tee`
 * targets they always minted. A renamed or copied file therefore appears
 * among a Task's changed files under its NEW path, on both harnesses, because
 * both reach this one rule through `extractEvidence`.
 *
 * Device streams (`2>/dev/null`, `tee /dev/stderr`, `>/dev/fd/3`) are not
 * files: `isDeviceStreamPath` keeps them out of the targets.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { extractShellWriteTargets, isDeviceStreamPath } from "../../src/core/shell-write-targets";
import { extractEvidence } from "../../src/machine/extract-evidence";
import type { HarnessToolCall } from "../../src/machine/harness-tool-call-types";

const mintedEvents = (...call: Parameters<typeof extractEvidence>) => extractEvidence(...call).events;

const bash = (command: string): HarnessToolCall => ({
  tool: "Bash",
  input: { command },
  outcome: { kind: "exited", exit: 0, stdout: "" },
  callId: null,
  cwd: "/repo",
});

describe("extractShellWriteTargets — literal mv, git mv and cp destinations (FR-034)", () => {
  it("AS-041: a literal mv, git mv or cp names its destination as a shell write target", () => {
    expect(extractShellWriteTargets("mv a b")).toEqual(["b"]);
    expect(extractShellWriteTargets("git mv a b")).toEqual(["b"]);
    expect(extractShellWriteTargets("cp a b")).toEqual(["b"]);
    expect(extractShellWriteTargets("mv assets/a.txt assets/moved.txt")).toEqual(["assets/moved.txt"]);
    expect(extractShellWriteTargets("git mv src/legacy.ts src/renamed.ts")).toEqual(["src/renamed.ts"]);
    expect(extractShellWriteTargets("cp README.md README.copy.md")).toEqual(["README.copy.md"]);
  });

  it("AS-041: a renamed file mints a via-shell FileWrite under its new path through extractEvidence", () => {
    for (const command of ["mv a.ts b.ts", "git mv a.ts b.ts", "cp a.ts b.ts"]) {
      expect(mintedEvents(bash(command), () => null)).toEqual([
        { kind: "FileWrite", path: "b.ts", via: "shell" },
      ]);
    }
  });

  it("skips option words, and `--` ends them so a dash-led destination still counts", () => {
    expect(extractShellWriteTargets("mv -f a b")).toEqual(["b"]);
    expect(extractShellWriteTargets("cp -r -p src dst")).toEqual(["dst"]);
    expect(extractShellWriteTargets("git mv -f -k a b")).toEqual(["b"]);
    expect(extractShellWriteTargets("cp --preserve=mode a b")).toEqual(["b"]);
    expect(extractShellWriteTargets("mv -- -a -b")).toEqual(["-b"]);
  });

  it("an option that takes a separate value never reads that value as a path", () => {
    expect(extractShellWriteTargets("mv -S .bak a b")).toEqual(["b"]);
    expect(extractShellWriteTargets("cp --suffix .orig a b")).toEqual(["b"]);
  });

  it("several sources land inside the destination directory, one target per source", () => {
    expect(extractShellWriteTargets("cp a.txt dir/b.txt out")).toEqual(["out/a.txt", "out/b.txt"]);
    expect(extractShellWriteTargets("mv one two dest/")).toEqual(["dest/one", "dest/two"]);
  });

  it("a trailing-slash destination is a directory: the source keeps its basename inside it", () => {
    expect(extractShellWriteTargets("mv src/a.ts lib/")).toEqual(["lib/a.ts"]);
  });

  it("-t / --target-directory name the directory every source lands in", () => {
    expect(extractShellWriteTargets("mv -t dest a b")).toEqual(["dest/a", "dest/b"]);
    expect(extractShellWriteTargets("cp --target-directory=out x/y.txt")).toEqual(["out/y.txt"]);
    expect(extractShellWriteTargets("cp --target-directory out y.txt")).toEqual(["out/y.txt"]);
    expect(extractShellWriteTargets("cp -rt out y.txt")).toEqual(["out/y.txt"]);
  });

  it("is quote-aware and env-prefix tolerant, like the tee scan", () => {
    expect(extractShellWriteTargets(`mv "a file" "b file"`)).toEqual(["b file"]);
    expect(extractShellWriteTargets("LC_ALL=C cp a 'b c'")).toEqual(["b c"]);
    expect(extractShellWriteTargets("/bin/mv a b")).toEqual(["b"]);
  });

  it("reads every segment of a compound line, and composes with redirect targets", () => {
    expect(extractShellWriteTargets("mkdir -p out && cp a out/a; mv b c > log")).toEqual(["out/a", "log", "c"]);
  });

  it("mints nothing for a command that only mentions mv or cp, or names no destination", () => {
    expect(extractShellWriteTargets("echo mv a b")).toEqual([]);
    expect(extractShellWriteTargets("git log mv a b")).toEqual([]);
    expect(extractShellWriteTargets("git status")).toEqual([]);
    expect(extractShellWriteTargets("mv")).toEqual([]);
    expect(extractShellWriteTargets("cp onlysource")).toEqual([]);
    expect(extractShellWriteTargets("mvn test")).toEqual([]);
    expect(extractShellWriteTargets("cpp main.c")).toEqual([]);
  });

  it("every literal `mv <src> <dst>` with plain word paths mints exactly its destination (property)", () => {
    const word = fc.stringMatching(/^[a-z][a-z0-9_.]{0,8}(\/[a-z0-9_.]{1,8}){0,2}$/);
    const head = fc.constantFrom("mv", "git mv", "cp", "cp -r", "mv -f");
    fc.assert(
      fc.property(head, word, word, (h, src, dst) => {
        expect(extractShellWriteTargets(`${h} ${src} ${dst}`)).toEqual([dst]);
      }),
    );
  });
});

describe("isDeviceStreamPath — a device stream is not a file", () => {
  it("names /dev/null, the stdio streams, the terminal and /dev/fd/<n>", () => {
    for (const path of ["/dev/null", "/dev/stdin", "/dev/stdout", "/dev/stderr", "/dev/tty", "/dev/fd/0", "/dev/fd/3", "/dev/fd/12"]) {
      expect(isDeviceStreamPath(path)).toBe(true);
    }
  });

  it("normalizes an absolute path lexically before judging it", () => {
    expect(isDeviceStreamPath("//dev/null")).toBe(true);
    expect(isDeviceStreamPath("/dev/./null")).toBe(true);
    expect(isDeviceStreamPath("/tmp/../dev/stderr")).toBe(true);
    expect(isDeviceStreamPath("/dev/null/")).toBe(true);
    expect(isDeviceStreamPath("/dev/../repo/out.txt")).toBe(false);
    expect(isDeviceStreamPath("/dev/fd/3/../x")).toBe(false);
  });

  it("is a closed set: other paths under /dev are real files, and relative paths are never devices", () => {
    for (const path of ["/dev/shm/r.json", "/dev/mqueue/q", "/dev/fd/x", "/dev/fd/", "/dev/nullx", "/dev", "/dev/"]) {
      expect(isDeviceStreamPath(path)).toBe(false);
    }
    // Relative: the core never resolves against a cwd, so it keeps the target.
    for (const path of ["dev/null", "./dev/null", "../../dev/null", "null"]) {
      expect(isDeviceStreamPath(path)).toBe(false);
    }
  });
});

describe("extractShellWriteTargets — device streams are never write targets", () => {
  it("drops device redirects in every redirect spelling", () => {
    expect(extractShellWriteTargets("ls .loom 2>/dev/null")).toEqual([]);
    expect(extractShellWriteTargets("cmd >/dev/null 2>&1")).toEqual([]);
    expect(extractShellWriteTargets("cmd &>/dev/null")).toEqual([]);
    expect(extractShellWriteTargets("cmd &>> /dev/null")).toEqual([]);
    expect(extractShellWriteTargets("echo x >/dev/fd/3")).toEqual([]);
    expect(extractShellWriteTargets("echo x > /dev/stderr")).toEqual([]);
    expect(extractShellWriteTargets("echo x >/dev/tty")).toEqual([]);
    expect(extractShellWriteTargets("echo x > '/dev/null'")).toEqual([]);
  });

  it("drops device tee and mv/cp destinations", () => {
    expect(extractShellWriteTargets("npm test | tee /dev/stderr")).toEqual([]);
    expect(extractShellWriteTargets("npm test | tee -a out.log /dev/stdout")).toEqual(["out.log"]);
    expect(extractShellWriteTargets("cp big.bin /dev/null")).toEqual([]);
  });

  it("keeps the real targets of the same command line", () => {
    expect(extractShellWriteTargets("echo x > out.txt 2>/dev/null")).toEqual(["out.txt"]);
    expect(extractShellWriteTargets("cmd 2>/dev/null > a.log; other >/dev/null | tee b.log")).toEqual(["a.log", "b.log"]);
    expect(extractShellWriteTargets("cat > /dev/shm/r.json 2>/dev/null")).toEqual(["/dev/shm/r.json"]);
  });

  it("extractEvidence mints no FileWrite for a device write, and hands report discovery only real targets", () => {
    expect(mintedEvents(bash("ls .loom 2>/dev/null"), () => null)).toEqual([]);
    const seen: (readonly string[])[] = [];
    const events = mintedEvents(bash("npx vitest run 2>/dev/null | tee out.log"), (_segment, _stdout, writes) => {
      seen.push(writes);
      return null;
    });
    expect(events.filter((event) => event.kind === "FileWrite")).toEqual([
      { kind: "FileWrite", path: "out.log", via: "shell" },
    ]);
    expect(seen).toEqual([["out.log"]]);
  });

  it("a device redirect beside any real redirect yields exactly the real target (property)", () => {
    const word = fc.stringMatching(/^[a-z][a-z0-9_.]{0,8}(\/[a-z0-9_.]{1,8}){0,2}$/);
    const device = fc.oneof(
      fc.constantFrom("/dev/null", "/dev/stdin", "/dev/stdout", "/dev/stderr", "/dev/tty"),
      fc.nat({ max: 99 }).map((n) => `/dev/fd/${n}`),
    );
    const op = fc.constantFrom(">", ">>", "2>", "&>", "&>>", "1>");
    fc.assert(
      fc.property(word, device, op, op, fc.boolean(), (target, dev, realOp, devOp, deviceFirst) => {
        const real = `${realOp} ${target}`;
        const sink = `${devOp}${dev}`;
        const command = deviceFirst ? `cmd ${sink} ${real}` : `cmd ${real} ${sink}`;
        expect(extractShellWriteTargets(command)).toEqual([target]);
      }),
    );
  });
});
