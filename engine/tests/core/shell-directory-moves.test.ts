/**
 * core/shell-directory-moves (loom#286 item 2, ADR-0120): the one move
 * resolver both Bash guards read every directory change through. Examples pin
 * each spelling of a move to the `DirectoryMove` it is; the properties prove
 * the resolver total and deterministic, and that a target the guard cannot
 * spell never resolves.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  changesDirectoryOnly,
  directoryMove,
  landingOf,
  moveTarget,
  NO_MOVE_BINDINGS,
  STAYS,
  type DirectoryMove,
  type MoveBindings,
} from "../../src/core/shell-directory-moves";
import { KNOWN_WORD_PART, OPAQUE_PART, renderWordParts } from "../../src/core/shell-word-parts";
import { commandLine } from "../fixtures/guard-differential/corpus";

/** A guard that knows its home and that `$PWD` names where the shell is. */
const KNOWING: MoveBindings = { ...NO_MOVE_BINDINGS, home: "/home/u", workingDirectoryKnown: true };

const moves = (via: "builtin" | "stack" | "indirect" | "launcher", target: string, operand: string | null = target): DirectoryMove =>
  ({ kind: "moves", via, target, operand });
const unknown = (via: "builtin" | "stack" | "indirect" | "launcher", operand: string | null): DirectoryMove =>
  ({ kind: "unknown", via, operand });

const KNOWN_WORD = renderWordParts([KNOWN_WORD_PART]);
const OPAQUE = renderWordParts([OPAQUE_PART]);

describe("the builtin as the segment's command", () => {
  it.each<[string, DirectoryMove]>([
    ["cd x", moves("builtin", "x")],
    ["pushd /tmp/x", moves("builtin", "/tmp/x")],
    ["\\cd x", moves("builtin", "x")],
    ["'cd' x", moves("builtin", "x")],
    ["c\\d x", moves("builtin", "x")],
    ["builtin cd x", moves("builtin", "x")],
    ["command cd x", moves("builtin", "x")],
    ["command builtin cd x", moves("builtin", "x")],
    ["coproc cd x", moves("builtin", "x")],
    // Compound openers and reserved words are syntax around the command.
    ["(cd x", moves("builtin", "x")],
    ["( cd x", moves("builtin", "x")],
    ["{ cd x", moves("builtin", "x")],
    ["if cd x", moves("builtin", "x")],
    ["! cd x", moves("builtin", "x")],
    ["while cd x", moves("builtin", "x")],
    // The operand is spelled once, from what bash reads.
    ["cd /tmp/'claude-subagents'", moves("builtin", "/tmp/claude-subagents", "/tmp/'claude-subagents'")],
    ["cd /audits/run-\"1\"", moves("builtin", "/audits/run-1", "/audits/run-\"1\"")],
    ["cd \"'x'\"", moves("builtin", "'x'", "\"'x'\"")],
    ["cd .\".\"", moves("builtin", "..", ".\".\"")],
    // `--` ends the options; `-L` is the default.
    ["cd -- x", moves("builtin", "x")],
    ["cd -L x", moves("builtin", "x")],
    ["pushd -n /tmp/x", moves("stack", "/tmp/x")],
  ])("%s", (segment, move) => {
    expect(directoryMove(segment, NO_MOVE_BINDINGS)).toEqual(move);
  });

  it.each<[string, DirectoryMove]>([
    ["popd", unknown("builtin", null)],
    // `pushd` alone or with `+N`/`-N` swaps or rotates the stack: no word names where it lands.
    ["pushd", unknown("builtin", null)],
    ["pushd +1", unknown("builtin", null)],
    ["pushd -2", unknown("builtin", null)],
    ["cd -", unknown("builtin", "-")],
    ["cd ~u/x", unknown("builtin", "~u/x")],
    ["cd \"$X\"", unknown("builtin", "\"$X\"")],
    ["cd $(pwd)/x", unknown("builtin", "$(pwd)/x")],
    ["cd .cl*", unknown("builtin", ".cl*")],
    ["cd {a,b}", unknown("builtin", "{a,b}")],
    // An option that changes how the target resolves.
    ["cd -P x", unknown("builtin", "x")],
    ["cd -e x", unknown("builtin", "x")],
    ["cd -@ x", unknown("builtin", "x")],
    // bash refuses several operands; zsh substitutes the first in the working directory.
    ["cd a b", unknown("builtin", "a")],
    // An assignment prefix may steer the builtin, wherever it stands before it.
    ["CDPATH=/tmp cd x", unknown("builtin", "x")],
    ["HOME=/tmp cd", unknown("builtin", null)],
    ["(X=1 cd x", unknown("builtin", "x")],
    ["{ X=1 cd x", unknown("builtin", "x")],
    ["if X=1 cd x", unknown("builtin", "x")],
    ["case y in y) X=1 cd x", unknown("builtin", "x")],
    // A word tag stands for text the guard replaced.
    [`cd "${KNOWN_WORD}"`, unknown("builtin", `"${KNOWN_WORD}"`)],
    [`cd ${OPAQUE}`, unknown("builtin", OPAQUE)],
  ])("%s cannot be placed", (segment, move) => {
    expect(directoryMove(segment, NO_MOVE_BINDINGS)).toEqual(move);
  });

  it("goes home with no operand, `~` and `~/…`, when the home is known", () => {
    expect(directoryMove("cd", KNOWING)).toEqual(moves("builtin", "/home/u", null));
    expect(directoryMove("cd ~", KNOWING)).toEqual(moves("builtin", "/home/u", "~"));
    expect(directoryMove("cd ~/x", KNOWING)).toEqual(moves("builtin", "/home/u/x", "~/x"));
    expect(directoryMove("cd", NO_MOVE_BINDINGS)).toEqual(unknown("builtin", null));
  });

  it("reads a leading `$PWD` as where the shell is only while the line cannot set it", () => {
    expect(directoryMove("cd $PWD/x", KNOWING)).toEqual(moves("builtin", "./x", "$PWD/x"));
    expect(directoryMove("cd \"$PWD\"/x", KNOWING)).toEqual(moves("builtin", "./x", "\"$PWD\"/x"));
    expect(directoryMove("cd ${PWD}/x", KNOWING)).toEqual(moves("builtin", "./x", "${PWD}/x"));
    expect(directoryMove("cd $PWD/x", NO_MOVE_BINDINGS)).toEqual(unknown("builtin", "$PWD/x"));
    expect(directoryMove("cd $PWDX/x", KNOWING)).toEqual(unknown("builtin", "$PWDX/x"));
  });

  it("spells an operand with the values the caller knows", () => {
    const pinned: MoveBindings = { ...NO_MOVE_BINDINGS, spell: (word) => (word === "$T" ? "/tmp" : null) };
    expect(directoryMove("cd $T", pinned)).toEqual(moves("builtin", "/tmp", "$T"));
  });
});

describe("a move made through another command", () => {
  it.each<[string, DirectoryMove]>([
    ["eval cd x", moves("indirect", "x")],
    ["eval 'cd x'", moves("indirect", "x")],
    ["eval \"cd x\"", moves("indirect", "x")],
    ["eval eval eval eval cd x", moves("indirect", "x")],
    ["eval 'env -C /tmp/x rm y'", moves("launcher", "/tmp/x")],
  ])("%s is the move its text makes", (segment, move) => {
    expect(directoryMove(segment, NO_MOVE_BINDINGS)).toEqual(move);
  });

  it.each<[string, DirectoryMove]>([
    // Past the depth the resolver follows.
    ["eval eval eval eval eval cd x", unknown("indirect", null)],
    // Text built at runtime may add words or separators once bash reads it.
    ["eval \"cd $T\"", unknown("indirect", "$T")],
    ["eval \"$X\"", unknown("indirect", null)],
    ["eval \"$c x\"", unknown("indirect", null)],
    [`eval "${KNOWN_WORD}"`, unknown("indirect", null)],
    // Text that does more than one move.
    ["eval 'cd a; cd b'", unknown("indirect", null)],
    ["eval 'cd x; ls'", unknown("indirect", "x")],
    ["eval 'pushd -n x'", unknown("indirect", "x")],
    // `time` and a runner option run the builtin in this shell.
    ["time cd x", unknown("indirect", "x")],
    ["time -p cd x", unknown("indirect", "x")],
    ["command -p cd x", unknown("indirect", "x")],
    ["time eval 'cd x'", unknown("indirect", "x")],
    ["time popd", unknown("indirect", null)],
  ])("%s cannot be placed", (segment, move) => {
    expect(directoryMove(segment, NO_MOVE_BINDINGS)).toEqual(move);
  });

  it.each([
    // An external program cannot move the shell.
    "sudo cd x", "env cd x", "nohup cd x", "exec cd x", "nice cd x", "timeout 5 cd x", "env -S 'cd x'", "sudo eval 'cd x'",
    // Describing the command runs none.
    "command -v cd", "command -V cd",
    // A loop header binds the name; an argument word is no command.
    "for cd in x", "echo cd x", "grep cd x", "!cd x",
    // A tool's own directory option is the tool's business.
    "git -C x status", "make -C x", "tar -C x -xf y",
    // A launcher with no command launches nothing.
    "env -C x",
    "ls", "",
  ])("%j moves nothing", (segment) => {
    expect(directoryMove(segment, NO_MOVE_BINDINGS)).toEqual(STAYS);
  });
});

describe("a launcher's directory option", () => {
  it.each<[string, DirectoryMove]>([
    ["env -C /tmp/x rm y", moves("launcher", "/tmp/x")],
    ["env -C/tmp/x rm y", moves("launcher", "/tmp/x")],
    ["env --chdir /tmp/x rm y", moves("launcher", "/tmp/x")],
    ["env --chdir=/tmp/x rm y", moves("launcher", "/tmp/x")],
    ["env -u X -C /tmp/x rm y", moves("launcher", "/tmp/x")],
    ["env \"-C\" /tmp/x rm y", moves("launcher", "/tmp/x")],
    ["env -C '/tmp/x' rm y", moves("launcher", "/tmp/x", "'/tmp/x'")],
    ["sudo -D /tmp/x rm y", moves("launcher", "/tmp/x")],
    ["sudo --chdir=/tmp/x rm y", moves("launcher", "/tmp/x")],
    ["sudo -u root -D /tmp/x rm y", moves("launcher", "/tmp/x")],
    ["nice env -C /tmp/x rm y", moves("launcher", "/tmp/x")],
  ])("%s runs the launched command in its directory", (segment, move) => {
    expect(directoryMove(segment, NO_MOVE_BINDINGS)).toEqual(move);
  });

  it.each<[string, DirectoryMove]>([
    ["env -iC /tmp/x rm y", unknown("launcher", null)],
    ["env \"-C/tmp/x\" rm y", unknown("launcher", null)],
    ["env -C a -C b rm y", unknown("launcher", "a")],
    ["env -C \"$T\" rm y", unknown("launcher", "\"$T\"")],
  ])("%s cannot be placed", (segment, move) => {
    expect(directoryMove(segment, NO_MOVE_BINDINGS)).toEqual(move);
  });
});

describe("changesDirectoryOnly: a segment that does nothing but move writes nothing", () => {
  it.each<[string, boolean]>([
    ["cd x", true],
    ["builtin cd x", true],
    ["(cd x", true],
    ["X=1 cd x", true],
    ["popd", true],
    ["pushd -n x", true],
    ["cd -P x", true],
    // The command that moves may run other text, or another program.
    ["eval 'cd x'", false],
    ["time cd x", false],
    ["env -C x rm y", false],
    ["sudo cd x", false],
    ["ls", false],
  ])("%s: %s", (segment, only) => {
    expect(changesDirectoryOnly(directoryMove(segment, NO_MOVE_BINDINGS))).toBe(only);
  });
});

describe("moveTarget", () => {
  it.each<[string, string | null]>([
    ["x", "x"],
    ["'/tmp/x'", "/tmp/x"],
    ["~", "/home/u"],
    ["~/x", "/home/u/x"],
    ["-", null],
    ["~u", null],
    ["$X", null],
    ["*.json", null],
    [KNOWN_WORD, null],
  ])("%j → %j", (operand, target) => {
    expect(moveTarget(operand, KNOWING)).toBe(target);
  });
});

describe("landingOf: one directory an unplaced move may land in", () => {
  it.each<[string, string | null]>([
    ["/tmp/x", "/tmp/x"],
    ["x", "x"],
    ["~/x", "/home/u/x"],
    // A tag typed on the line lands where the same word with any other character would.
    [`x${KNOWN_WORD}`, `x${KNOWN_WORD}`],
    ["-", null],
    ["~u", null],
    ["$X/x", null],
    [`x${OPAQUE}`, null],
  ])("%j → %j", (spelling, landing) => {
    expect(landingOf(spelling, "/home/u")).toBe(landing);
  });

  it("lands wherever the placed target is, for every operand the resolver places", () => {
    fc.assert(fc.property(fc.stringMatching(/^[~]?[a-z./-]{0,10}$/), (operand) => {
      const target = moveTarget(operand, KNOWING);
      if (target !== null) expect(landingOf(operand, "/home/u")).toBe(target);
    }), { numRuns: 500 });
  });
});

/** A move builtin, spelled any way the resolver follows, in front of any operand. */
const moveSpelling = fc.constantFrom(
  "cd", "pushd", "\\cd", "'cd'", "\"cd\"", "builtin cd", "command cd", "(cd", "{ cd", "if cd", "! cd", "eval cd", "eval eval cd",
);

/** An operand no guard can spell: built at runtime, globbed, a tag, the previous directory, another user's home. */
const unspellable = fc.oneof(
  fc.constantFrom("-", "~u", "~u/x", "*", ".cl*", "x?", "[ab]", KNOWN_WORD, OPAQUE, `"${KNOWN_WORD}"`),
  fc.stringMatching(/^[a-z./]{0,6}$/).map((stem) => `${stem}$X`),
  fc.stringMatching(/^[a-z./]{0,6}$/).map((stem) => `"${stem}$(pwd)"`),
  fc.stringMatching(/^[a-z./]{0,6}$/).map((stem) => `${stem}{a,b}`),
);

describe("properties", () => {
  it("is total and deterministic over any command line", () => {
    fc.assert(fc.property(commandLine, (line) => {
      for (const bindings of [NO_MOVE_BINDINGS, KNOWING]) {
        const first = directoryMove(line, bindings);
        expect(directoryMove(line, bindings)).toEqual(first);
        expect(["stays", "moves", "unknown"]).toContain(first.kind);
      }
    }), { numRuns: 2000 });
  });

  it("never resolves a target it cannot spell", () => {
    fc.assert(fc.property(moveSpelling, unspellable, (spelling, operand) => {
      expect(directoryMove(`${spelling} ${operand}`, KNOWING).kind).not.toBe("moves");
      expect(directoryMove(`env -C ${operand} rm x`, KNOWING).kind).not.toBe("moves");
    }), { numRuns: 1000 });
  });

  it("places every spelling of a move to a plain directory at that directory", () => {
    const directory = fc.stringMatching(/^\/?[a-z][a-z0-9_-]{0,8}(?:\/[a-z][a-z0-9_-]{0,8}){0,3}$/);
    fc.assert(fc.property(moveSpelling, directory, (spelling, target) => {
      const move = directoryMove(`${spelling} ${target}`, NO_MOVE_BINDINGS);
      expect(move.kind).toBe("moves");
      if (move.kind === "moves") expect(move.target).toBe(target);
    }), { numRuns: 1000 });
  });
});
