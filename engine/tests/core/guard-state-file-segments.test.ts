/**
 * Each segment of a compound command is judged on its own, as far as nothing
 * carries from one segment into another (loom#400, ADR-0205):
 *
 *  - the four commands the issue reports, as quoted and with the scratch
 *    directory in a variable, are allowed;
 *  - a pipe carries data to its right only, so what stands left of the first
 *    segment naming guarded state is judged as it is in front of `&`;
 *  - a line that binds a name releases a segment only when every value is
 *    known, harmless and followed; anything else on the line keeps every
 *    segment judged.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { GUARDED, guardDecision } from "../fixtures/guard-decision";

const CLI = "bun /home/u/loom/engine/src/cli.ts";
const READ = `jq '.tasks[].id' ${GUARDED}`;
const START = `${CLI} helper orchestration start wave-gate --wave 1`;

describe("the commands loom#400 reports", () => {
  it.each([
    ["a helper, then a state read", `${CLI} helper orchestration add-task --task T9 --reason "split" && ${READ}`],
    ["a background helper writing to scratch, beside a state read", `nohup ${START} > /tmp/s/out 2> /tmp/s/err & ${READ}`],
    ["the same with the scratch directory in a variable", `T=/tmp/s; nohup ${START} > $T/out 2> $T/err & ${READ}`],
    ["an nvim test run redirected to scratch, beside a state read", `nvim -l tests/run.lua > /tmp/s/out.txt 2>&1; ${READ}`],
    ["the same with the scratch directory in a variable", `T=/tmp/s; nvim -l tests/run.lua > "\${T}/out.txt" 2>&1; ${READ}`],
    ["sed with | as its delimiter on a test file", "sed -i 's|a|b|' tests/foo_spec.lua"],
    ["the same beside a state read", `sed -i 's|a|b|' tests/foo_spec.lua && ${READ}`],
    ["the same with the file in a variable", `F=tests/foo_spec.lua; sed -i 's|a|b|' $F; ${READ}`],
  ])("allows: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("allow");
  });
});

describe("a program beside a state read, on a line that binds and moves nothing", () => {
  it.each([
    ["writing where the guard cannot tell", `npm test > $OUT; ${READ}`],
    ["on a path that climbs", `npm test ../other/*.ts; ${READ}`],
  ])("is not judged: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("allow");
  });
});

describe("a pipe carries data to its right only", () => {
  it.each([
    ["a program piped into a state read", `npm test | ${READ}`],
    ["a program piped, with its errors, into a state read", `npm test |& ${READ}`],
    ["a helper piped into a state read", `${CLI} helper orchestration status | ${READ}`],
    ["a program writing to a followed value", `T=/tmp/s; npm test 2> $T/err | ${READ}`],
    ["a program piped into a chain of reads", `npm test | cat ${GUARDED} - | head -3`],
  ])("allows: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("allow");
  });

  it.each([
    ["a state read piped into a shell", `${READ} | sh`],
    ["a program, a state read, then a shell", `npm test | ${READ} | sh`],
    ["a program, a path, then xargs", `npm test | echo ${GUARDED} | xargs rm`],
    ["a program given another's output, then a state read", `npm test | tee /tmp/s/log | ${READ}`],
    ["a program on a directory above state, then a state read", `tar -cf /tmp/s/a.tar .claude | ${READ}`],
    ["a program on an unknown path, then a state read", `npm test > $T/out | ${READ}`],
    ["a program in a subshell, then a state read", `( npm test | ${READ} )`],
    ["a program, then a state read saved to a file", `npm test | ${READ} > /tmp/s/ids`],
    ["a program, then a state read whose output is saved", `npm test | ${READ} | head -3 > /tmp/s/ids`],
    ["a program piped into a state write", `npm test | tee ${GUARDED}`],
    ["a state write piped into a state read", `tee ${GUARDED} < /tmp/x | ${READ}`],
    ["a move toward state on the line", `cd .claude; rm -rf state | ${READ}`],
  ])("blocks: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("block");
  });
});

describe("a line that binds a name releases only what it can follow", () => {
  it.each([
    ["a single-quoted value", `T='/tmp/s'; npm test > $T/out; ${READ}`],
    ["a double-quoted value", `T="/tmp/s"; npm test > $T/out; ${READ}`],
    ["two values in one word", `T=/tmp/s N=out; npm test > $T/$N; ${READ}`],
    ["a helper through a variable", `L=/home/u/loom/engine/src/cli.ts; bun $L helper orchestration add-task --task X1 && ${READ}`],
    ["a value the program never reads", `W=3; npm test; ${READ}`],
    ["bindings on lines of their own", `T=/tmp/s\nN=out && npm test > $T/$N\n${READ}`],
    ["a move to an unrelated directory", `T=/tmp/s; cd /home/u/repo && npm test > $T/out; ${READ}`],
    ["a state read through the value's line, its errors discarded", `T=/tmp/s; npm test > $T/out; ${READ} 2>/dev/null`],
  ])("allows: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("allow");
  });

  it.each([
    // The value reaches guarded state, whole or in part.
    ["a guarded value", `F=${GUARDED}; npm test; rm $F`],
    ["a guarded value no segment reads by name", `F=${GUARDED}; npm test; ${READ}`],
    ["a value that names guarded state and climbs out of it", `D=.claude/state/../x; npm test; ${READ}`],
    ["a value above guarded state",`D=.claude; npm test; rm -rf $D/state; ${READ}`],
    ["a value above guarded state no segment reads by name", `D=/repo/.claude; npm test; ${READ}`],
    ["a value a segment completes into a guarded name", `P=x/.cla; rm -rf \${P}ude/state; ${READ}`],
    ["two values a segment joins into a guarded name", `P=x/.cla Q=ude/state; rm -rf $P$Q; ${READ}`],
    ["a value that climbs",`D=a/../..; npm test; ${READ}`],
    ["the root", `D=/; npm test; ${READ}`],
    ["an empty value", `D=; npm test; ${READ}`],
    ["a home value", `D=~/x; npm test; ${READ}`],
    // The value is not one plain literal.
    ["a value from a substitution", `T=$(mktemp -d); npm test > $T/out; ${READ}`],
    ["a value from a variable", `T=$X; npm test > $T/out; ${READ}`],
    ["a value holding a space", `T='a b'; npm test > "$T"; ${READ}`],
    ["a value holding a glob", `T=/tmp/s*; npm test > $T; ${READ}`],
    ["a value holding an escape", `T=/tmp/\\s; npm test > $T; ${READ}`],
    // The name may hold another value by the time it is read.
    ["a name bound twice", `T=/tmp/s; T=/tmp/r; npm test > $T/out; ${READ}`],
    ["a name bound twice in one segment", `T=/tmp/s T=/tmp/r; npm test > $T/out; ${READ}`],
    ["a name appended to", `T=/tmp/s; T+=x; npm test > $T/out; ${READ}`],
    ["a name bound by a loop", `for T in /tmp/s; do npm test > $T/out; done; ${READ}`],
    ["a name bound by read", `W=3; read T; npm test > $T/out; ${READ}`],
    ["a name another segment mentions unread", `T=/tmp/s; npm run T; npm test > $T/out; ${READ}`],
    ["a name mentioned through a value", `T=/tmp/s N=T; npm run $N; npm test > $T/out; ${READ}`],
    ["a name mentioned in quoted parts", `TMPX=/tmp/s; npm run T'MPX'; npm test > $TMPX/out; ${READ}`],
    ["a name mentioned behind an escape", `TMPX=/tmp/s; npm run T\\MPX; npm test > $TMPX/out; ${READ}`],
    ["a binding builtin escaped", `W=3; \\printf x; npm test; ${READ}`],
    ["a binding builtin behind another", `W=3; command printf x; npm test; ${READ}`],
    ["a binding builtin with a redirect", `W=3; read Q < /tmp/f; npm test; ${READ}`],
    // The binding may not have run, or not in this shell.
    ["a binding in the background", `T=/tmp/s & npm test > $T/out; ${READ}`],
    ["a binding in a pipe", `T=/tmp/s | true; npm test > $T/out; ${READ}`],
    ["a binding after a condition", `npm test && T=/tmp/s; npm test > $T/out; ${READ}`],
    ["a binding after an alternative", `N=out || T=/tmp/s; npm test > $T/out; ${READ}`],
    ["a binding after its read", `npm test > $T/out; T=/tmp/s; ${READ}`],
    // Another program reads the name, and may not hold it.
    ["a read in single quotes", `T=/tmp/s; bash -c 'npm test > $T/out'; ${READ}`],
    ["an escaped read", `T=/tmp/s; bash -c "npm test > \\$T/out"; ${READ}`],
    ["a read in single quotes behind a quoted quote", `T=/tmp/s; npm run "'" '$T'; ${READ}`],
    // A segment reads something the guard cannot follow.
    ["an unbound name", `W=3; npm test > $T/out; ${READ}`],
    ["a positional parameter", `W=3; rm "$1"; ${READ}`],
    ["an edited value", `T=/tmp/s.d; npm test > \${T%.d}/out; ${READ}`],
    ["an expansion in a read", `W=3; npm test; echo "\${X:-a}"; ${READ}`],
    ["a substitution in the segment", `W=3; npm test $(date); ${READ}`],
    ["a glob in the segment", `W=3; rm src/*.tmp; ${READ}`],
    // A word of the segment leads toward guarded state.
    ["a directory above guarded state", `W=3; tar -cf /tmp/s/a.tar .claude; ${READ}`],
    ["the same behind a fused option", `W=3; make -C.claude; ${READ}`],
    ["the same behind fused options", `W=3; tar -xC.claude -f a.tar; ${READ}`],
    ["the same behind a long option",`W=3; make --directory=.claude; ${READ}`],
    ["the same in a quoted program", `W=3; bash -c 'ls .cl"aude"'; ${READ}`],
    ["the working directory", `W=3; tar -cf /tmp/s/a.tar .; ${READ}`],
    ["a climb", `W=3; tar -cf /tmp/s/a.tar ../x; ${READ}`],
    // The line is no flat list of commands.
    ["a group", `W=3; { npm test; }; ${READ}`],
    ["a subshell", `W=3; ( npm test ); ${READ}`],
    ["a condition", `W=3; if npm test; then ${READ}; fi`],
    ["a negation", `W=3; ! npm test; ${READ}`],
    ["a coprocess", `W=3; coproc npm test; ${READ}`],
    ["a here-document", `W=3; npm test <<E\nx\nE\n${READ}`],
    ["a here-string", `W=3; npm test <<< x; ${READ}`],
    ["a pipe", `W=3; npm test | tail -3; ${READ}`],
    // Something else carries from one segment to the next.
    ["a state read saved to a file", `W=3; npm test; ${READ} > /tmp/s/ids`],
    ["the shell's own output moved", `W=3; exec 2>/dev/null; npm test; ${READ}`],
    ["a move toward guarded state", `W=3; cd .claude; npm test; ${READ}`],
    ["a move to a bound value", `T=/tmp/s; cd $T; npm test; ${READ}`],
    // What was refused before a value was followed is refused still.
    ["a shell-state name", `HOME=/tmp/s; npm test; ${READ}`],
    ["a state write", `T=/tmp/s; npm test > $T/out; rm ${GUARDED}`],
    ["a state read redirected through the value", `T=/tmp/s; ${READ} > $T/ids`],
    ["a helper redirected to an unknown file", `W=3; ${CLI} helper set-phase execute > $OUT; ${READ}`],
  ])("blocks: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("block");
  });
});

describe("a line that runs a builtin which can bind a name it does not show", () => {
  it.each([
    "printf", "exec", "eval", "read", "declare", "typeset", "local", "export", "readonly", "let", "getopts", "unset",
  ])("blocks a program beside %s and a binding", (builtin) => {
    expect(guardDecision(`W=3; ${builtin} x; npm test; ${READ}`)).toBe("block");
  });

  it("blocks a program piped into a state read", () => {
    expect(guardDecision(`read T < /tmp/f; npm test $T | ${READ}`)).toBe("block");
  });
});

/** Segments allowed alone that carry nothing out: a program or a helper writing outside guarded state, and reads of it. */
const writer = fc.constantFrom(
  "npm test > /tmp/s/out 2>&1",
  "sed -i 's|a|b|' tests/foo_spec.lua",
  `${CLI} helper orchestration add-task --task T9 --reason "split"`,
  "nvim -l tests/run.lua",
  "touch /tmp/s/done",
);
const reader = fc.constantFrom(READ, `cat ${GUARDED}`, `grep -c T1 ${GUARDED}`, "ls .claude/state 2>/dev/null", "git status --short");
/** The same writers reading their paths from the names `PLAIN` binds. */
const PLAIN = "T=/tmp/s F=tests/foo_spec.lua";
const followedWriter = fc.constantFrom("npm test > $T/out 2>&1", "sed -i 's|a|b|' ${F}", 'touch "$T/done"', "nvim -l $F");
const separator = fc.constantFrom(" && ", "; ", " & ", " || ", "\n");

const joined = (segments: readonly string[], separators: readonly string[]): string =>
  segments.reduce((line, segment, index) => (index === 0 ? segment : `${line}${separators[index - 1] ?? "; "}${segment}`), "");
const listOf = (segment: fc.Arbitrary<string>) =>
  fc.tuple(fc.array(segment, { minLength: 1, maxLength: 5 }), fc.array(separator, { minLength: 4, maxLength: 4 }));

/** Segments refused alone, each through a different judgment. */
const refused = fc.constantFrom(
  `rm ${GUARDED}`,
  `echo x > ${GUARDED}`,
  `tee ${GUARDED}`,
  "rm -rf .claude/stat*",
  "rm -rf .cl'aude'/state",
  "touch /tmp/claude-subagents/a.active",
  `cp /tmp/x .claude/state/$X`,
  `sed -i 's|a|b|' ${GUARDED}`,
  `cat $(rm ${GUARDED})`,
  `bash -c 'rm ${GUARDED}'`,
);

describe("compound commands", () => {
  it("property: segments allowed alone stay allowed joined by &&, ;, ||, & or a newline", () => {
    fc.assert(fc.property(listOf(fc.oneof(writer, reader)), ([segments, separators]) => {
      for (const segment of segments) expect(guardDecision(segment), segment).toBe("allow");
      const line = joined(segments, separators);
      expect(guardDecision(line), line).toBe("allow");
    }));
  });

  it("property: they stay allowed behind plain bindings their writers read", () => {
    fc.assert(fc.property(listOf(fc.oneof(writer, followedWriter, reader)), ([segments, separators]) => {
      const line = `${PLAIN}; ${joined(segments, separators)}`;
      expect(guardDecision(line), line).toBe("allow");
    }));
  });

  it("property: a writer piped into a chain of reads stays allowed", () => {
    fc.assert(fc.property(writer, fc.array(reader, { maxLength: 3 }), (first, readers) => {
      const line = [first, READ, ...readers].join(" | ");
      expect(guardDecision(line), line).toBe("allow");
    }));
  });

  it("property: a refused segment anywhere refuses the whole, with or without bindings", () => {
    const anySeparator = fc.oneof(separator, fc.constant(" | "));
    fc.assert(fc.property(
      fc.array(fc.oneof(writer, followedWriter, reader), { maxLength: 4 }),
      refused,
      fc.nat({ max: 4 }),
      fc.array(anySeparator, { minLength: 5, maxLength: 5 }),
      fc.constantFrom("", `${PLAIN}; `, "W=3\n"),
      (segments, bad, at, separators, prefix) => {
        expect(guardDecision(bad), bad).toBe("block");
        const line = `${prefix}${joined([...segments.slice(0, at), bad, ...segments.slice(at)], separators)}`;
        expect(guardDecision(line), line).toBe("block");
      },
    ), { numRuns: 400 });
  });

  it("property: a line whose values are followed gets no verdict its values written in would not get", () => {
    fc.assert(fc.property(listOf(fc.oneof(followedWriter, reader, refused)), ([segments, separators]) => {
      const line = joined(segments, separators);
      const written = line.replace(/\$T/g, "/tmp/s").replace(/\$\{F\}|\$F/g, "tests/foo_spec.lua");
      if (guardDecision(`${PLAIN}; ${line}`) === "allow") expect(guardDecision(written), written).toBe("allow");
    }));
  });
});
