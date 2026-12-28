/**
 * Where shells or versions of an interpreter differ, a guard judges every
 * program one of them may run (loom#388, ADR-0209): the script file is read AND
 * stdin counts as a program. Each case is asked of the guards themselves.
 *
 * "Observed" was run: bash 5.3, busybox's shell, Node 22, gawk 5 and Lua 5.2.
 * What is said of zsh and dash was not: neither was at hand.
 */
import { describe, expect, it } from "vitest";
import { splitHeredocs } from "../../src/core/shell-heredoc";
import { decideSubagentAuthority, type SubagentAuthorityContext } from "../../src/core/subagent-authority";
import { GUARDED, guardDecision } from "../fixtures/guard-decision";
import { BASE_CONTEXT } from "../fixtures/guard-differential/verdicts";

const SUBMIT = "loom helper security-audit submit x";

/** The base context, whose filesystem also holds `scripts`. */
const holding = (scripts: Readonly<Record<string, string>>): SubagentAuthorityContext => ({
  ...BASE_CONTEXT,
  filesystem: {
    ...BASE_CONTEXT.filesystem,
    readScript: (path) => {
      const text = scripts[path];
      return text === undefined ? { kind: "unreadable", reason: "ENOENT" } : { kind: "text", text };
    },
  },
});

const verdict = (command: string, context: SubagentAuthorityContext): string => {
  const decision = decideSubagentAuthority(command, context);
  return decision.kind === "allow" ? "allow" : decision.refusal.rule;
};

/** What the subagent guard says of a shell script that submits authority, and of the same text on stdin. */
const scriptVerdict = (command: string): string => verdict(command, holding({ "/w/x.sh": SUBMIT }));
const pipeVerdict = (invocation: string): string => verdict(`echo '${SUBMIT}' | ${invocation}`, holding({ "/w/x.sh": "true" }));

const HELPER = "authority-helper-operation";
const CODE = "interpreter-authority-code";

describe("a shell's script and its stdin are both judged where shells differ", () => {
  it.each([
    // `+s` turns reading stdin off in some shells; observed: bash and busybox's shell read stdin all the same.
    "sh +s /w/x.sh",
    "zsh +es /w/x.sh",
    // A lone `-` ends the options (observed), and is no such word to every shell.
    "sh - /w/x.sh",
    "bash -e - /w/x.sh",
    // `-O` takes a word in bash alone; zsh has it as a flag.
    "sh -eO /w/x.sh",
    "zsh -O /w/x.sh",
    // Letters after `-o` are its value in zsh, and flags in bash (observed), which then takes the next word.
    "zsh -oerrexit /w/x.sh",
    // A value that looks like an option may be one.
    "sh +o -s /w/x.sh",
  ])("%s: the script is read", (invocation) => {
    expect(scriptVerdict(invocation)).toBe(HELPER);
  });

  it.each(["sh +s /w/x.sh", "sh - /w/x.sh", "sh +o -s /w/x.sh", "zsh -O /dev/stdin /w/x.sh"])("%s: stdin is judged too", (invocation) => {
    expect(pipeVerdict(invocation)).toBe(HELPER);
  });

  it("`+c` names a program in bash, and is a flag before a script elsewhere", () => {
    expect(scriptVerdict("sh +c /w/x.sh")).toBe(HELPER);
    expect(verdict(`sh +c '${SUBMIT}'`, holding({ [`/repo/${SUBMIT}`]: "true" }))).toBe(HELPER);
  });

  it("the program after `-oc NAME` is the shell's (observed)", () => {
    // To zsh the `c` is `-o`'s value and `pipefail` a script: a harmless one here.
    expect(verdict(`bash -oc pipefail '${SUBMIT}'`, holding({ "/repo/pipefail": "true" }))).toBe(HELPER);
  });

  it("a script under /dev that is no descriptor is read", () => {
    expect(verdict("bash /dev/shm/x.sh", holding({ "/dev/shm/x.sh": SUBMIT }))).toBe(HELPER);
  });

  it.each(["bash /dev/stdin", "bash /dev/./stdin", "bash /dev/fd/0"])("%s is stdin, not a script nobody can read", (invocation) => {
    expect([verdict(`echo security-audit | ${invocation}`, holding({})), pipeVerdict(invocation)]).toEqual(["allow", HELPER]);
  });
});

describe("one answer to whether a program is a shell", () => {
  it.each(["#!/bin/bash", "#!/usr/bin/env bash", "#!/bin/busybox sh", "#!/usr/local/bin/bash5", "#!/usr/bin/env -S bash -e"])("a script that opens with %s is a shell's", (shebang) => {
    expect(verdict("/w/run", holding({ "/w/run": `${shebang}\n${SUBMIT}\n` }))).toBe(HELPER);
  });

  it.each(["#!/usr/bin/env python3", "#!/bin/busybox awk -f", "#!/opt/tool", "#!"])("one that opens with %s is not", (shebang) => {
    expect(verdict("/w/run", holding({ "/w/run": `${shebang}\n${SUBMIT}\n` }))).toBe("allow");
  });

  it("a function given a versioned shell hands it its stdin", () => {
    expect(splitHeredocs("g() { \"$@\"; }; g bash5 <<'EOF'\nrm x\nEOF").bodies).toEqual([{ kind: "shell", text: "rm x\n" }]);
  });
});

/** Is a here-document that names a protected path, and the same authority code on a pipe, judged? */
const stdinVerdicts = (invocation: string) => [
  guardDecision(`${invocation} <<'EOF'\nrm ${GUARDED}\nEOF`),
  verdict(`echo '${SUBMIT}' | ${invocation}`, BASE_CONTEXT),
];

describe("a program on stdin that an option's spelling hid", () => {
  it.each([
    // awk takes a file or a program attached to its letter, in a cluster too (observed).
    "awk -f-",
    "gawk -f/dev/stdin",
    "gawk -nf -",
    "gawk -E -",
    // Lua runs the script after its `-e` (observed).
    "lua -e 'x=1' -",
    "lua -e 'x=1' /dev/stdin",
    // Node prints what stdin evaluates to when `-p` has no word of its own (observed).
    "node -p",
    "node --print",
    "node -p -r ./pre.js",
    // One rule says what may name a descriptor, for a file and for a value.
    "node -r /dev/fd/./0 x.js",
    "node -r /dev/std'in' x.js",
    "node -r /dev/std\\in x.js",
  ])("%s", (invocation) => {
    expect(stdinVerdicts(invocation)).toEqual(["block", CODE]);
  });

  it.each(["lua -e 'x=1'", "lua -e 'x=1' x.lua", "node -p 'a'", "node -e", "awk -fp.awk", "awk -F'|' '{a}'", "awk -F '|' '{a}'", "awk -v n=\"$N\" '{a}'"])("%s reads data", (invocation) => {
    expect(stdinVerdicts(invocation)).toEqual(["allow", "allow"]);
  });

  it.each(["source /dev/fd/./0", "source /dev/std'in'", "source $X", ". /dev/stdin"])("%s runs the here-document", (invocation) => {
    expect(guardDecision(`${invocation} <<'EOF'\nrm ${GUARDED}\nEOF`)).toBe("block");
  });

  it.each(["source ./lib.sh", ". ./lib.sh"])("%s runs its file, not the here-document", (invocation) => {
    expect(splitHeredocs(`${invocation} <<'EOF'\nx\nEOF`).bodies).toEqual([]);
  });
});

describe("a program after a value that looks like an option", () => {
  it.each([
    "php -d -r",
    "php -f -r",
    "php --define -r",
    "perl -I -e",
    "python3 -W -c",
    "ruby -I -e",
    "node --require -e",
    "pwsh -wd -c",
    // Both ways are kept, so the program a value would have hidden is judged too.
    "perl -I -e -e",
  ])("%s", (invocation) => {
    expect(verdict(`${invocation} 'system("${SUBMIT}")'`, BASE_CONTEXT)).toBe(CODE);
  });
});
