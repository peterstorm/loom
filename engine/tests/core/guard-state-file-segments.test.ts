/**
 * What a compound command is judged by (loom#400, ADR-0113):
 *
 *  - the four commands the issue reports are allowed as it quotes them;
 *  - a line that names guarded state and binds a name has every segment
 *    judged, and a pipe-chain that names it is one unit: a program on either is
 *    refused, however harmless it looks;
 *  - where only the binding had a harmless command judged, the refusal says so
 *    and says what to write instead.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { guardStateFileDecision } from "../../src/core/guard-state-file";
import { defaultGuardedLocations, GUARDED, guardDecision } from "../fixtures/guard-decision";

const CLI = "bun /home/u/loom/engine/src/cli.ts";
const READ = `jq '.tasks[].id' ${GUARDED}`;
const START = `${CLI} helper orchestration start wave-gate --wave 1`;
const ADVICE = "It is judged only because this line sets a variable";

/** The refusal's message, or "allow". */
const refusal = (command: string): string => {
  const decision = guardStateFileDecision(command, defaultGuardedLocations());
  return decision.kind === "block" ? decision.message : decision.kind;
};

describe("the commands loom#400 reports", () => {
  it.each([
    ["a helper, then a state read", `${CLI} helper orchestration add-task --task T9 --reason "split" && ${READ}`],
    ["a helper as Loom prints it, then a state read", `${CLI.replace("bun ", "bun --cwd=/ ")} helper orchestration add-task --task T9 --reason "split" && ${READ}`],
    ["a background helper writing to scratch, beside a state read", `nohup ${START} > /tmp/s/out 2> /tmp/s/err & ${READ}`],
    ["an nvim test run redirected to scratch, beside a state read", `nvim -l tests/run.lua > /tmp/s/out.txt 2>&1; ${READ}`],
    ["sed with | as its delimiter on a test file", "sed -i 's|a|b|' tests/foo_spec.lua"],
    ["the same beside a state read", `sed -i 's|a|b|' tests/foo_spec.lua && ${READ}`],
  ])("allows: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("allow");
  });

  it.each([
    ["the background helper", `T=/tmp/s; nohup ${START} > $T/out 2> $T/err & ${READ}`],
    ["the nvim test run", `T=/tmp/s; nvim -l tests/run.lua > "\${T}/out.txt" 2>&1; ${READ}`],
    ["sed", `F=tests/foo_spec.lua; sed -i 's|a|b|' $F; ${READ}`],
  ])("refuses %s with a path in a variable, and says to write it out", (_name, command) => {
    expect(refusal(command)).toContain(ADVICE);
    expect(refusal(command)).toContain("Write the value out in place of the variable, or run this command in a Bash call of its own.");
  });
});

describe("a pipe-chain that names guarded state is one unit", () => {
  it.each([
    ["a program piped into a state read", `npm test | ${READ}`],
    ["a program piped, with its errors, into a state read", `npm test |& ${READ}`],
    ["a helper piped into a state read", `${CLI} helper orchestration status | ${READ}`],
    ["a program writing to a followed value", `T=/tmp/s; npm test 2> $T/err | ${READ}`],
    ["a program piped into a chain of reads", `npm test | cat ${GUARDED} - | head -3`],
    ["a program, then a state read whose output is discarded", `npm test | ${READ} >/dev/null`],
    ["a state read piped into a shell", `${READ} | sh`],
    ["a program, a state read, then a shell", `npm test | ${READ} | sh`],
    ["a program, a path, then xargs", `npm test | echo ${GUARDED} | xargs rm`],
    ["a program piped into a read of nothing guarded, then a state read", `npm test | head -3 | ${READ}`],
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
    expect(refusal(command)).not.toContain(ADVICE);
  });
});

describe("a line that names guarded state and binds a name has every segment judged", () => {
  it.each([
    ["a single-quoted value", `T='/tmp/s'; npm test > $T/out; ${READ}`],
    ["a double-quoted value", `T="/tmp/s"; npm test > $T/out; ${READ}`],
    ["two values in one word", `T=/tmp/s N=out; npm test > $T/$N; ${READ}`],
    ["a helper through a variable", `L=/home/u/loom/engine/src/cli.ts; bun $L helper orchestration add-task --task X1 && ${READ}`],
    ["a value the program never reads", `W=3; npm test; ${READ}`],
    ["bindings on lines of their own", `T=/tmp/s\nN=out && npm test > $T/$N\n${READ}`],
    ["a move to an unrelated directory", `T=/tmp/s; cd /home/u/repo && npm test > $T/out; ${READ}`],
    ["a state read through the value's line, its errors discarded", `T=/tmp/s; npm test > $T/out; ${READ} 2>/dev/null`],
    ["a state read whose output is discarded", `T=/tmp/s; npm test > $T/out; ${READ} >/dev/null 2>&1`],
    ["a read of what the program wrote", `T=/tmp/s; npm test > $T/out; tail -5 $T/out; ${READ}`],
    ["a name with a digit", `T1=/tmp/s; npm test > $T1/out; ${READ}`],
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
    ["a name another segment mentions unread", `T=/tmp/s; echo T; npm test > $T/out; ${READ}`],
    ["a name mentioned through a value", `T=/tmp/s N=T; echo $N; npm test > $T/out; ${READ}`],
    ["a name mentioned in quoted parts", `T1=/tmp/s; npm run T'1' > $T1/out; ${READ}`],
    ["a name mentioned behind an escape", `T1=/tmp/s; npm run T\\1 > $T1/out; ${READ}`],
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
    ["a move that names guarded state and climbs out of it", `cd .claude/state/../x; touch y; ${READ}`],
    ["a move to a bound value", `T=/tmp/s; cd $T; npm test; ${READ}`],
    // What was refused before a value was followed is refused still.
    ["a shell-state name", `HOME=/tmp/s; npm test; ${READ}`],
    ["a state write", `T=/tmp/s; npm test > $T/out; rm ${GUARDED}`],
    ["a state read redirected through the value", `T=/tmp/s; ${READ} > $T/ids`],
    ["a helper redirected to an unknown file", `W=3; ${CLI} helper set-phase execute > $OUT; ${READ}`],
  ])("blocks: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("block");
  });

  it.each([
    // Names the shell writes or protects itself, in bash and in zsh.
    "_", "UID", "EUID", "PPID", "GROUPS", "RANDOM", "SRANDOM", "SECONDS", "LINENO", "EPOCHSECONDS", "EPOCHREALTIME",
    "HISTCMD", "SHLVL", "OPTIND", "OPTARG", "REPLY", "PIPESTATUS", "FUNCNAME", "HOSTNAME", "HOSTTYPE", "MACHTYPE",
    "OSTYPE", "BASHPID", "BASH_COMMAND", "BASH_SUBSHELL", "BASH_LINENO", "BASH_ARGV0", "COMP_WORDS", "MAPFILE",
    "path", "status", "argv", "cdpath",
    // Names that change how the shell, or a program it starts, runs what follows.
    "PATH", "IFS", "BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS", "CDPATH", "HOME", "PWD", "OLDPWD", "PS4", "PROMPT_COMMAND",
    "LD_PRELOAD", "NODE_OPTIONS", "GIT_DIR", "GIT_PAGER", "PAGER", "TMPDIR", "POSIXLY_CORRECT", "LC_ALL", "PYTHONPATH",
  ])("blocks a program beside a binding of %s", (name) => {
    expect(guardDecision(`${name}=x; npm test; ${READ}`)).toBe("block");
    expect(guardDecision(`${name}=/tmp/s; npm test > $${name}/out; ${READ}`)).toBe("block");
  });
});

describe("a program beside a state read and a binding, or piped into the read, is refused whatever it is", () => {
  it.each([
    ["a script of the project", `W=3; npm run test:unit; ${READ}`],
    ["a runner with an option in front", `W=3; npm --prefix=engine test; ${READ}`],
    ["a script file", `W=3; bun scripts/check.ts --all; ${READ}`],
    ["a script file behind run", `W=3; bun run scripts/check.ts; ${READ}`],
    ["a listed program behind a wrapper", `W=3; timeout 60 cargo test; ${READ}`],
    ["a print of a line range", `W=3; sed -n 1,5p a.txt; ${READ}`],
    ["a Maven goal", `W=3; mvn -q test -Dtest=A:b; ${READ}`],
    ["a value in a sed substitution's file", `F=a.lua; sed -i 's/a b/(c)/g' $F; ${READ}`],
    // One command writes what the other runs.
    ["a script the line writes, then runs", `T=/tmp/s; echo x > $T/x.js; node $T/x.js; ${READ}`],
    ["a script the line writes, then runs before a pipe", `echo x > /tmp/s/x.js; node /tmp/s/x.js | ${READ}`],
    ["a script a substitution writes", `W=3; echo $(echo x > /tmp/s/x.js); node /tmp/s/x.js; ${READ}`],
    ["two programs", `W=3; touch /tmp/s/x.js; node /tmp/s/x.js; ${READ}`],
    ["a program and a copy", `W=3; cp a.js /tmp/s/x.js; node /tmp/s/x.js; ${READ}`],
    ["a helper writing by a redirect with no named target, then a program before a pipe", `${CLI} helper set-phase execute >& /tmp/s/x.js; node /tmp/s/x.js | ${READ}`],
    // Code in a word can build a path.
    ["inline node", `W=3; node -e 'fs.rmSync(".cla"+"ude")'; ${READ}`],
    ["inline python, piped", `python3 -c 'print(chr(46))' | ${READ}`],
    ["a sed script that runs its text", `W=3; sed 's/a/b/e' x.txt; ${READ}`],
    ["sed given a word that is not plain", `W=3; sed s/a/b/ "(x y)"; ${READ}`],
    ["a sed script that writes", `W=3; sed 's/a/b/w out' x.txt; ${READ}`],
    ["a sed script that runs its text, after an option", `W=3; sed -n -e s/a/b/e x.txt; ${READ}`],
    ["a second sed script after the files", `W=3; sed s/a/b/ x.txt -e1e; ${READ}`],
    ["a sed command that runs a file's lines", `W=3; sed 1e x.txt; ${READ}`],
    // Programs that act on what no word names, or run words.
    ["git clean", `W=3; git clean -fdx; ${READ}`],
    ["git stash, piped", `git stash -u | ${READ}`],
    ["find", `W=3; find -delete; ${READ}`],
    ["rm of a directory", `T=/repo; rm -rf $T; ${READ}`],
    ["xargs", `W=3; xargs rm -rf < /tmp/ids; ${READ}`],
    ["rsync", `W=3; rsync -a --delete /tmp/s/ /repo; ${READ}`],
    ["a shell script", `W=3; sh /tmp/s/x; ${READ}`],
    ["npm launching a program", `W=3; npm exec git clean; ${READ}`],
    ["pnpm launching a program", `W=3; pnpm git clean -fdx; ${READ}`],
    ["bun launching a program", `W=3; bun run git clean -fdx; ${READ}`],
    ["bun launching a program behind an option's value", `W=3; bun --cwd test git clean -fdx; ${READ}`],
    ["Maven launching a program", `W=3; mvn exec:exec -Dexec.executable=git; ${READ}`],
    ["just launching a program", `W=3; just --command git clean -fdx; ${READ}`],
    // A word that leads to guarded state in another spelling.
    ["a path folding into guarded state", `W=3; touch .claude/x/../state/new; ${READ}`],
    ["a path folding to a directory above it", `W=3; make --directory=.claude/x/..; ${READ}`],
  ])("blocks: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("block");
  });
});

describe("the advice is given only for a command that is not headed for guarded state", () => {
  it.each([
    ["a program that reads no variable", `W=3; npm test; ${READ}`],
    ["a quoted value", `T="/tmp/s"; npm test > $T/out; ${READ}`],
    ["two values", `T=/tmp/s N=out; npm test > $T/log.$N; ${READ}`],
    ["a script", `W=3; bun /srv/x/check.ts --all; ${READ}`],
    ["a program piped on, away from the read", `T=/tmp/s; npm test | tee $T/out; ${READ}`],
    ["a program piped into a read of its output", `T=/tmp/s; npm test | tail -3; ${READ}`],
    ["a move elsewhere", `T=/tmp/s; cd /srv/x && npm test > $T/out; ${READ}`],
  ])("gives it for %s", (_name, command) => {
    expect(refusal(command)).toContain(ADVICE);
  });

  it.each([
    ["that names guarded state", `T=/tmp/s; rm ${GUARDED}`],
    ["reading a guarded value", `F=${GUARDED}; rm $F`],
    ["reading a value above guarded state", `D=.claude; touch $D; ${READ}`],
    ["completing a value into a guarded name", `P=x/.cla; tee \${P}ude/state; ${READ}`],
    ["joining two values into a guarded name", `P=x/.cla Q=ude/state; tee $P$Q; ${READ}`],
    ["reaching a guarded name when the binding does not run", `T=x & tee .claude$T/state; ${READ}`],
    ["with an option fused to a directory above", `W=3; make -C.claude; ${READ}`],
    ["climbing out of a guarded value", `D=.claude/state/.; tee \${D}./x; ${READ}`],
    ["that starts in /", `W=3; bun --cwd=/ /srv/x/check.ts --all; ${READ}`],
    ["that climbs",`W=3; make -C ../x; ${READ}`],
    ["in the home directory", `W=3; touch ~/x; ${READ}`],
    ["that holds code", `W=3; node -e 'f(".cla"+"ude")'; ${READ}`],
    ["with a word nobody knows", `W=3; tee $X/state; ${READ}`],
    ["reading a value nobody knows", `T=$(mktemp -d); npm test > $T/out; ${READ}`],
    ["reading a name bound twice", `T=/tmp/s; T=/tmp/r; npm test > $T/out; ${READ}`],
    ["reading a name the shell writes", `_=x; tee $_/state; ${READ}`],
    ["reading a name bound by read", `read T; tee $T/state; ${READ}`],
    ["beside a builtin that may bind the name again", `T=/tmp/s; printf -v T x; tee $T/state; ${READ}`],
    ["after a move toward guarded state", `W=3; cd .claude; touch state; ${READ}`],
    ["that acts on what it does not name", `W=3; /usr/bin/git clean -fdx; ${READ}`],
    ["that launches another program", `W=3; pnpm git clean -fdx; ${READ}`],
    ["that launches another through a run", `W=3; bun run git clean -fdx; ${READ}`],
    ["of a program nobody listed", `W=3; tar -xf a.tar; ${READ}`],
    ["that is given its targets", `W=3; xargs touch < ids; ${READ}`],
    ["that is the binding", `HOME=/tmp/s; ${READ}`],
  ])("withholds it for a command %s", (_name, command) => {
    expect(guardDecision(command)).toBe("block");
    expect(refusal(command)).not.toContain(ADVICE);
  });

  it("property: whatever two values a word joins, a path to guarded state or above it gets no advice", () => {
    const value = fc.constantFrom(".claude", ".claude/state", "/", "..", "x/.cla", "ude/state", "ude", ".cla", "/tmp", "/tm", "p", "a", "claude-subagents");
    const shape = fc.constantFrom("$P$Q", "${P}$Q", "$P/$Q", "-C$P$Q", "--directory=$P$Q", "a:$P$Q", '"$P"$Q');
    fc.assert(fc.property(value, value, shape, (p, q, word) => {
      const path = word.replace(/["{}]/g, "").replace("$P", p).replace("$Q", q).replace(/^(?:-C|--directory=|a:)/, "").replace(/\/+/g, "/");
      const line = `P=${p} Q=${q}; make ${word}; ${READ}`;
      expect(guardDecision(line), line).toBe("block");
      if (/(?:^|\/)\.claude(?:\/state.*)?\/?$|^\/?tmp(?:\/claude-subagents.*)?$|(?:^|\/)\.\.(?:\/|$)|^\/$/.test(path)) expect(refusal(line), line).not.toContain(ADVICE);
    }), { numRuns: 1000 });
  });
});

/** Segments allowed alone: programs or a helper writing outside guarded state, and reads of it. */
const program = fc.constantFrom(
  "npm test > /tmp/s/out 2>&1",
  "sed -i 's|a|b|' tests/foo_spec.lua",
  "nvim -l tests/run.lua",
  "touch /tmp/s/done",
  "npm test > $T/out",
);
const helper = fc.constant(`${CLI} helper orchestration add-task --task T9 --reason "split"`);
const reader = fc.constantFrom(READ, `cat ${GUARDED}`, `grep -c T1 ${GUARDED}`, "ls .claude/state 2>/dev/null", "git status --short");
const segment = fc.oneof(program, helper, reader);
const separator = fc.constantFrom(" && ", "; ", " & ", " || ", "\n");
const anySeparator = fc.oneof(separator, fc.constant(" | "));
const binding = fc.constantFrom("T=/tmp/s", "W=3", "T=/tmp/s F=a.lua", "for T in a b", "read T");

const joined = (segments: readonly string[], separators: readonly string[]): string =>
  segments.reduce((line, text, index) => (index === 0 ? text : `${line}${separators[index - 1] ?? "; "}${text}`), "");
const separators = (of: fc.Arbitrary<string>) => fc.array(of, { minLength: 9, maxLength: 9 });

/** Segments refused on their own, each through a different judgment. */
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
    fc.assert(fc.property(fc.array(segment, { minLength: 1, maxLength: 5 }), separators(separator), (segments, between) => {
      const line = joined(segments, between);
      expect(guardDecision(line), line).toBe("allow");
    }));
  });

  it("property: a refused segment anywhere refuses the whole, with or without bindings", () => {
    const some = fc.array(fc.oneof(segment, binding), { maxLength: 4 });
    fc.assert(fc.property(some, refused, some, separators(anySeparator), (before, bad, after, between) => {
      expect(guardDecision(bad), bad).toBe("block");
      const line = joined([...before, bad, ...after], between);
      expect(guardDecision(line), line).toBe("block");
    }), { numRuns: 400 });
  });

  it("property: a program, a binding and a state read on one line are refused, in any order", () => {
    const some = fc.array(segment, { maxLength: 2 });
    fc.assert(fc.property(
      fc.shuffledSubarray([0, 1, 2], { minLength: 3 }), program, binding, some, separators(separator),
      (order, run, bind, more, between) => {
        const line = joined([...order.map((at) => [run, bind, READ][at] ?? READ), ...more], between);
        expect(guardDecision(line), line).toBe("block");
      },
    ), { numRuns: 400 });
  });

  it("property: a program anywhere in a chain with a state read is refused", () => {
    const links = fc.array(reader, { maxLength: 2 });
    fc.assert(fc.property(links, program, links, fc.boolean(), (left, run, right, readFirst) => {
      const line = [...(readFirst ? [READ] : []), ...left, run, ...right, ...(readFirst ? [] : [READ])].join(" | ");
      expect(guardDecision(line), line).toBe("block");
    }));
  });
});
