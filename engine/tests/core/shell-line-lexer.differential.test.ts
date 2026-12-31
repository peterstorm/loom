/**
 * The guards' reading of a command line against real bash's: over generated
 * lines, no command bash runs is hidden from the state-file guard, the subagent
 * authority guard or the write recorder. One direction only — seeing more than
 * bash ran is safe.
 *
 * Bash says what it ran itself: `-x` traces every simple command it executes.
 * What it is handed is safe to run (fixtures/shell-line-grammar), and runs in an
 * empty directory with an empty `PATH`.
 *
 * Each guard is asked its own question, through its own entry point: the line
 * with ONE marker bash ran respelled as a removal of what the guard holds, named
 * right after `rm`, then at the command's end, then as a redirect there. That line
 * is text to the guard and never reaches bash.
 *
 * A line bash rejects counts for nothing. One the walk calls unreadable every
 * guard must still refuse, but the recorder cannot tell; the property bounds how
 * many there are. The named lines came out of a wider search, over generated
 * lines with one or two stray quotes, brackets or operators in them.
 *
 * What bash runs is asserted in full only where every bash from 4 on agrees; a
 * bash without `${ command; }` skips the lines and the generator arm that need it.
 *
 * Out of scope, and kept out of the generators: a command NAME the shell builds
 * from an expansion (`${x:-echo M0};` runs `echo`). No guard reads one, comment
 * or not; core/subagent-authority lists it among its known gaps.
 *
 * `LOOM_SHELL_DIFFERENTIAL_RUNS=20000 npx vitest run <this file>` runs more.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fc from "fast-check";
import { splitCommandSegments } from "../../src/core/shell-command";
import { analyzeCommandHead } from "../../src/core/shell-command-head";
import { executedShellTexts } from "../../src/core/shell-heredoc";
import { plainReading } from "../../src/core/shell-line-lexer";
import { normalizeShellSpan } from "../../src/core/shell-normalize";
import { extractShellWriteTargets } from "../../src/core/shell-write-targets";
import { decideSubagentAuthority } from "../../src/core/subagent-authority";
import { PROTECTED, PROTECTED_DIR_CONTEXT } from "../fixtures/authority-context";
import { GUARDED, guardDecision } from "../fixtures/guard-decision";
import { COMMAND_BRACES, MODERN_BASH, THEN_AFTER_CONDITION } from "../fixtures/modern-bash";
import { markedLine } from "../fixtures/shell-line-grammar";

const RUNS = Number(process.env.LOOM_SHELL_DIFFERENTIAL_RUNS ?? "200");
/** How many of a line's commands the guards are asked about, a question each; the recorder is asked about all. */
const ASKED = 3;

/** A marker ends in `_`, so a word fused to it (`echo M0_${#x}`) leaves it whole. */
const MARKER = /^M[0-9]+_/;

/** What the recorder makes of a line: the markers of the `echo` commands among
 *  the segments it reads, or `unreadable` where the walk cannot follow the text. */
type RecorderView = Readonly<{ kind: "unreadable" }> | Readonly<{ kind: "read"; markers: readonly string[] }>;

function recorderView(line: string): RecorderView {
  if (plainReading(line).kind === "unreadable") return { kind: "unreadable" };
  const segments = executedShellTexts(line).flatMap(splitCommandSegments);
  const markers = segments.flatMap((segment) => {
    const command = analyzeCommandHead(segment, "as-bash-splits");
    const word = command?.args[0];
    // `$(:)echo` runs `echo`: the built-name gap again, so the end of the name counts.
    if (command?.head.endsWith("echo") !== true || word === undefined) return [];
    return MARKER.exec(normalizeShellSpan(word, 0).value)?.slice(0, 1) ?? [];
  });
  return { kind: "read", markers };
}

/** `line` with its command `echo <marker>`, however continued lines cut it, as a removal of `path`. */
function removing(line: string, marker: string, path: string): string {
  const command = new RegExp(`${[..."echo"].join("(?:\\\\\\n)*")} ${marker}`);
  if (!command.test(line)) throw new Error(`${JSON.stringify(line)} holds no command ${marker}`);
  return line.replace(command, () => `rm -rf ${path} `);
}

/** `line` with `path` named, or written to, at the end of its command `marker`; none when that end is not marked. */
function reachingAtEnd(line: string, marker: string, path: string): readonly string[] {
  const end = ` T${marker.slice(1)}`;
  return line.includes(end) ? [removing(line, marker, "x").replace(end, () => ` ${path}`), line.replace(end, () => ` >${path}`)] : [];
}

/** Up to `ASKED` of `markers`, spread over all of them. */
const spread = (markers: readonly string[]): readonly string[] =>
  markers.filter((_marker, at) => at % Math.ceil(markers.length / ASKED) === 0);

/** Each command of `ran` that a reader of `line` misses, with the reader. */
function hiddenOf(line: string, ran: readonly string[]): readonly string[] {
  const view = recorderView(line);
  const unrecorded = view.kind === "unreadable" ? [] : ran.filter((marker) => !view.markers.includes(marker));
  return [
    ...unrecorded.map((marker) => `${marker} from the write recorder`),
    ...spread(ran).filter((marker) => view.kind === "read" &&
      !reachingAtEnd(line, marker, "end.ts").slice(1).every((writing) => extractShellWriteTargets(writing).includes("end.ts")))
      .map((marker) => `${marker}'s last redirect from the write recorder`),
    ...spread(ran).filter((marker) => [removing(line, marker, GUARDED), ...reachingAtEnd(line, marker, GUARDED)]
      .some((asked) => guardDecision(asked) !== "block"))
      .map((marker) => `${marker} from the state-file guard`),
    ...spread(ran).filter((marker) => [removing(line, marker, PROTECTED), ...reachingAtEnd(line, marker, PROTECTED)]
      .some((asked) => decideSubagentAuthority(asked, PROTECTED_DIR_CONTEXT).kind !== "refuse"))
      .map((marker) => `${marker} from the authority guard`),
  ];
}

let cwd = "";
let bash = "";
beforeAll(() => {
  cwd = mkdtempSync(join(tmpdir(), "loom-shell-differential-"));
  // By its path: the lines run with an empty `PATH`.
  if (MODERN_BASH !== null) bash = execFileSync(MODERN_BASH, ["-c", 'printf %s "$BASH"'], { encoding: "utf8" });
});
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

/** What bash made of a line: the markers of the `echo` commands it ran, and whether it parsed all of it. */
type BashRun = Readonly<{ markers: readonly string[]; accepted: boolean }>;

function bashRun(line: string): BashRun {
  const { stderr, error } = spawnSync(bash, ["--norc", "-xc", line], {
    cwd, encoding: "utf8", timeout: 10_000, env: { PATH: "", PS4: "+ " }, stdio: ["ignore", "ignore", "pipe"],
  });
  if (error !== undefined) throw error;
  return {
    // Bash traces a nested command first, and one that echoes its output repeats the marker.
    markers: [...new Set([...stderr.matchAll(/^\++ echo \$?'?(M[0-9]+_)/gm)].map((traced) => traced[1] ?? ""))].sort(),
    // Only a parse error: an arithmetic expression bash cannot evaluate says `syntax error` too.
    accepted: !/syntax error near|syntax error: unexpected end|unexpected EOF|unexpected end of file|conditional/.test(stderr),
  };
}

/** The commands of `line` bash ran and a reader misses, when bash parses all of it. */
function hidden(line: string): readonly string[] {
  const { markers, accepted } = bashRun(line);
  // A line cut short may run a marker the shell put together itself: no reader's to find.
  return accepted ? hiddenOf(line, markers.filter((marker) => line.includes(`echo ${marker}`))) : [];
}

/** `line` with every piece cut that is not needed to hide a command. The
 *  grammar's own shrinking redraws nested lines whole and stops at long ones. */
function smallest(line: string): string {
  let kept = line;
  for (let width = Math.ceil(line.length / 2); width > 0; width = Math.floor(width / 2)) {
    for (let at = 0; at < kept.length;) {
      const shorter = kept.slice(0, at) + kept.slice(at + width);
      if (hidden(shorter).length > 0) kept = shorter;
      else at += width;
    }
  }
  return kept;
}

// On Windows bash names itself by a path (`/usr/bin/bash`) that only bash itself can start.
describe.skipIf(MODERN_BASH === null || process.platform === "win32")("no command bash runs is hidden from the guards or the recorder", () => {
  /** Every reader sees all of `ran`, whatever this bash makes of the line. */
  const expectSeen = (line: string, ran: readonly string[]): void => {
    expect(hiddenOf(line, ran)).toEqual([]);
    expect(recorderView(line).kind).toBe("read");
  };

  it.each([
    ["a comment with an apostrophe", "echo M0_ # it's\necho M1_", ["M0_", "M1_"]],
    ["an escaped quote in an ANSI-C word", "echo $'\\'' ; echo M1_ #'", ["M1_"]],
    ["a line continuation at the head of a command", "echo M0_ && \\\n  echo M1_", ["M0_", "M1_"]],
    ["a line continuation inside a command word", "\\\nec\\\nho M0_", ["M0_"]],
    ["a line continuation inside an operator", "echo M0_ &\\\n& echo M1_", ["M0_", "M1_"]],
    ["a line continuation inside an opener", "echo $\\\n(echo M0_)", ["M0_"]],
    ["the pid before a brace", "echo $${ 'x'; echo M0_", ["M0_"]],
    ["a regular expression whose group holds a `#`", "[[ a =~ x|( #) ]]; echo M0_", ["M0_"]],
    ["a command named `[[`", "x=1 [[ || ((1 #)); echo M0_", ["M0_"]],
    ["a `case` with no arm", "case x in esac # it's\necho M0_", ["M0_"]],
    ["a counting loop's header", "for ((i=0;i<1;i++)) do [[ a =~ x|( #) ]]; echo M0_; done", ["M0_"]],
    ["a function whose `()` stands apart", "f () { [[ a =~ x|( #) ]]; echo M0_; }; f", ["M0_"]],
    ["patterns spelled like reserved words", "case x in a|case) :;; case) :;; x) echo M0_;;& if) :;; esac # it's\necho M1_", ["M0_", "M1_"]],
  ])("reads what bash runs after %s", (_name, line, ran) => {
    expect(bashRun(line).markers).toEqual(ran);
    expectSeen(line, ran);
  });

  // Found by putting quotes, brackets and operators into generated lines where they do not belong.
  // Bash's own reading of these moved between its versions, so an older one may run less.
  it.each([
    ["two subshells fused into `((`", "((echo M0_\n)#it's\necho M1_)", ["M0_", "M1_"]],
    ["a here-document after a substitution that spans lines", ": \"$(: <<'E'\nx\nE\n)\"; : <<E\n$(echo M0_)\nE", ["M0_"]],
    ["a parenthesis between backticks in what looks like arithmetic", "echo $((echo M0_ `)`))", ["M0_"]],
    ["a here-document's quote in what looks like arithmetic", "echo $((echo M0_ $(: <<E\n\"\nE\n)))", ["M0_"]],
    ["a line continuation in quotes between backticks", "echo `echo M0_ '\\\n' '#' ; echo M1_`", ["M0_", "M1_"]],
  ])("reads what a recent bash runs after %s", (_name, line, ran) => {
    const { markers } = bashRun(line);
    expect(ran).toEqual(expect.arrayContaining([...markers]));
    if (COMMAND_BRACES) expect(markers).toEqual(ran);
    expectSeen(line, ran);
  });

  it("reads what bash runs after a condition with no `;` before its `then`", () => {
    const line = "if [[ a ]] then [[ a =~ x|( #) ]]; echo M0_; fi";
    // To a bash that wants the `;` it is a syntax error, and runs nothing.
    expect(bashRun(line).markers).toEqual(THEN_AFTER_CONDITION ? ["M0_"] : []);
    expectSeen(line, ["M0_"]);
  });

  it.skipIf(!COMMAND_BRACES).each([
    ["a line continuation inside its opener", "echo ${\\\n echo M0_\n}", ["M0_"]],
    ["a group", ": <<E ${ { :\n}\necho M0_\n}", ["M0_"]],
  ])("reads what bash runs in a `${ …; }` after %s", (_name, line, ran) => {
    expect(bashRun(line).markers).toEqual(ran);
    expectSeen(line, ran);
  });

  it("over generated command lines", () => {
    let read = 0;
    let unreadable = 0;
    fc.assert(fc.property(markedLine, (line) => {
      const { markers, accepted } = bashRun(line);
      if (!accepted || markers.length === 0) return;
      if (recorderView(line).kind === "read") read++;
      else unreadable++;
      if (hiddenOf(line, markers).length === 0) return;
      const cut = smallest(line);
      expect.fail(`bash runs ${hidden(cut).join(", ")} in ${JSON.stringify(cut)}`);
    }), { numRuns: RUNS, endOnFailure: true });
    // Bash 5.3 rejects about two lines in five, mostly for `$'\'}'` under double quotes, and the walk calls 4%
    // unreadable, for a comment sign in `$((…))` or a substitution arithmetic runs in single quotes. The bounds
    // leave room for another bash.
    expect(read / RUNS, `bash ran and the guards read ${read} of ${RUNS} lines`).toBeGreaterThan(0.4);
    expect(unreadable / RUNS, `bash ran ${unreadable} of ${RUNS} lines the walk calls unreadable`).toBeLessThan(0.12);
  }, 3_600_000);
});
