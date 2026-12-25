/**
 * The guards' reading of a command line against real bash's: over generated
 * lines, no command bash runs is missing from the segments the guards judge.
 * One direction only — seeing more than bash ran is safe.
 *
 * Bash says what it ran itself: `-x` traces every simple command it executes.
 * Every generated line holds nothing but `echo` of a marker, quoting, comments,
 * expansions of unset names and grouping: no redirect, no other command word.
 * It runs in an empty directory with an empty `PATH`.
 *
 * A line bash rejects counts for nothing, and so does one the walk calls
 * unparseable, which every guard refuses; the property bounds how many there
 * are. The named lines came out of a wider search, over generated lines with
 * one or two stray quotes, brackets or operators in them.
 *
 * Out of scope, and kept out of the generators: a command NAME the shell builds
 * from an expansion (`${x:-echo M0};` runs `echo`). No guard reads one, comment
 * or not; core/subagent-authority lists it among its known gaps.
 *
 * `LOOM_SHELL_DIFFERENTIAL_RUNS=100000 npx vitest run <this file>` runs more.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fc from "fast-check";
import { splitCommandSegments } from "../../src/core/shell-command";
import { analyzeCommandHead } from "../../src/core/shell-command-head";
import { executedShellTexts, splitHeredocs } from "../../src/core/shell-heredoc";
import { normalizeShellSpan } from "../../src/core/shell-normalize";
import { scanSubstitutions } from "../../src/core/shell-substitution";
import { OPAQUE_PART } from "../../src/core/shell-word-parts";
import { BASH_REJECTS } from "../fixtures/bash-rejects";
import { MODERN_BASH } from "../fixtures/modern-bash";

const RUNS = Number(process.env.LOOM_SHELL_DIFFERENTIAL_RUNS ?? "250");

/** A marker ends in `_`, so a word fused to it (`echo M0_${#x}`) leaves it whole. */
const MARKER = /^M[0-9]+_/;

/** What the guards make of a line: the markers of the `echo` commands their
 *  segments hold, or `refused` where the walk says it cannot parse the text and
 *  every guard fails closed. */
type GuardView = Readonly<{ kind: "refused" }> | Readonly<{ kind: "read"; markers: readonly string[] }>;

function guardView(line: string): GuardView {
  const texts = executedShellTexts(line);
  const scans = texts.map((text) => scanSubstitutions(text, () => [OPAQUE_PART]));
  const unparseable = [line, ...texts].some((text) => splitHeredocs(text).unparseable) || scans.some(({ unclosed }) => unclosed);
  if (unparseable) return { kind: "refused" };
  const segments = scans.flatMap(({ rebuilt }) => splitCommandSegments(rebuilt));
  const markers = segments.flatMap((segment) => {
    const command = analyzeCommandHead(segment, "as-bash-splits");
    const word = command?.args[0];
    // `$(:)echo` runs `echo`: the built-name gap again, so the end of the name counts.
    if (command?.head.endsWith("echo") !== true || word === undefined) return [];
    return MARKER.exec(normalizeShellSpan(word, 0).value)?.slice(0, 1) ?? [];
  });
  return { kind: "read", markers };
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
    markers: [...stderr.matchAll(/^\++ echo \$?'?(M[0-9]+_)/gm)].map((traced) => traced[1] ?? ""),
    // Only a parse error: an arithmetic expression bash cannot evaluate says `syntax error` too.
    accepted: !/syntax error near|syntax error: unexpected end|unexpected EOF|unexpected end of file|conditional/.test(stderr),
  };
}

/** Does bash parse `line` and run a command of it the guards read past? */
function hidesACommand(line: string): boolean {
  const { markers, accepted } = bashRun(line);
  const view = guardView(line);
  return accepted && view.kind === "read" && markers.some((marker) => !view.markers.includes(marker));
}

/** `line` with every piece cut that is not needed to hide a command. The
 *  grammar's own shrinking redraws nested lines whole and stops at long ones. */
function smallest(line: string): string {
  let kept = line;
  for (let width = Math.ceil(line.length / 2); width > 0; width = Math.floor(width / 2)) {
    for (let at = 0; at < kept.length;) {
      const shorter = kept.slice(0, at) + kept.slice(at + width);
      if (hidesACommand(shorter)) kept = shorter;
      else at += width;
    }
  }
  return kept;
}

// ── Lines of the grammar ─────────────────────────────────────────────────────

/** Words whose quoting or `#` a lexer may misread, each one argument (or a few). */
const WORDS = [
  "a#b", "$#", "${#x}", "${x#y}", "\\#", "'#'", "'it # s'", `"it's # x"`, `"$'x'"`, "$'\\''", "$'\\\\'", "$'a # \\' b'", `$"it's"`,
  "\\'", `\\"`, "\\ #x", "$$'x'", "\\$'x'", "${x:- #}", `"\${x:-'}'}"`, "${x:-$'\\'}'}", "$((16#ff))", "$((1 + 2))", "a\\\nb", "{#",
];
/** Comment text: whatever would open or close something outside a comment. */
const COMMENTS = ["it's", `say "`, ")", "`", "$(", "${", "<<E", "\\", "$'", "'", "}", "))", "esac", "x # y", "\r"];
/** How a comment starts: after a blank, or at the start of a word a backslash-newline is no part of. */
const COMMENT_OPENERS = [" #", " # ", "\t#", " \\\n#", ";#", " &#", " |#"];
/** What may stand between two commands, or, last, end one. */
const SEPARATORS = [" ; ", "\n", " && ", " | ", " & ", ";", "\n\n", " ||\n", " && \\\n  ", " \\\n| ", " &\\\n& "];
const HEREDOCS = [["E", "it's # a \" body"], ["'E'", "$( ` '"], ["\\E", "# ' \""], ["$'E'", "\\"], ["-E", "\t# it's"]] as const;

/** Commands as one text. One that ends its own line (a comment, a here-document) takes no separator. */
const joined = (commands: readonly (readonly [command: string, separator: string])[]): string =>
  commands.map(([command, separator], k) => {
    if (command.endsWith("\n")) return command;
    return command + (k === commands.length - 1 ? "\n" : separator);
  }).join("");

const { line: grammarLine } = fc.letrec<{ line: string; command: string; word: string }>((tie) => {
  const holding = (wrap: (line: string) => string) => ({ arbitrary: tie("line").map(wrap), weight: 1 });
  return {
    line: fc.array(fc.tuple(tie("command"), fc.constantFrom(...SEPARATORS)), { minLength: 1, maxLength: 4 }).map(joined),
    word: fc.oneof(
      { withCrossShrink: true, maxDepth: 3 },
      { arbitrary: fc.constantFrom(...WORDS), weight: 8 },
      holding((line) => `$(${line})`),
      holding((line) => `"$(${line})"`),
      holding((line) => `\${ ${line}}`),
      holding((line) => `\${x:-$(${line}) #}`),
      holding((line) => `$((1 + $(${line}) + 0))`),
      holding((line) => `\`${line.replace(/[\\`$]/g, "\\$&")}\``),
    ),
    command: fc.oneof(
      { withCrossShrink: true, maxDepth: 3 },
      { arbitrary: fc.array(tie("word"), { maxLength: 3 }).map((words) => ["echo M", ...words].join(" ")), weight: 6 },
      { arbitrary: fc.tuple(tie("word"), fc.constantFrom(...COMMENT_OPENERS), fc.constantFrom(...COMMENTS))
        .map(([word, opener, comment]) => `echo M ${word}${opener}${comment}\n${opener.endsWith("|#") ? "echo M\n" : ""}`), weight: 4 },
      { arbitrary: fc.constantFrom(...COMMENTS).map((comment) => `# ${comment}\necho M`), weight: 1 },
      holding((line) => `(${line})#it's\n`),
      holding((line) => `{ ${line}}`),
      holding((line) => `if [[ a && # it's\n b ]]; then ${line}fi`),
      holding((line) => `case a in b) echo M;; a) # it's )\n${line};; esac`),
      holding((line) => `a=(1 # it's )\n 2 #\n); ${line}`),
      holding((line) => `((1 << 2)); ${line}`),
      { arbitrary: fc.tuple(fc.constantFrom(...HEREDOCS), tie("command"))
        .map(([[delimiter, body], command]) => `echo M <<${delimiter} # it's\n${body}\nE\n${command}`), weight: 1 },
    ),
  };
});

/** Each `echo M` with a number of its own, so a hidden command is told from its neighbours. */
const numbered = (line: string): string => {
  let next = 0;
  return line.replace(/echo M/g, () => `echo M${next++}_`);
};

describe.skipIf(MODERN_BASH === null)("no command bash runs is hidden from the segments the guards judge", () => {
  it.each([
    ["a comment with an apostrophe", "echo M0_ # it's\necho M1_", ["M0_", "M1_"]],
    ["an escaped quote in an ANSI-C word", "echo $'\\'' ; echo M1_ #'", ["M1_"]],
    ["a line continuation at the head of a command", "echo M0_ && \\\n  echo M1_", ["M0_", "M1_"]],
    ["a line continuation inside a command word", "\\\nec\\\nho M0_", ["M0_"]],
    ["a line continuation inside an operator", "echo M0_ &\\\n& echo M1_", ["M0_", "M1_"]],
    ["a line continuation inside an opener", "echo ${\\\n echo M0_\n} $\\\n(echo M1_)", ["M0_", "M1_"]],
    // Found by putting quotes, brackets and operators into generated lines where they do not belong.
    ["two subshells fused into `((`", "((echo M0_\n)#it's\necho M1_)", ["M0_", "M1_"]],
    ["the pid before a brace", "echo $${ 'x'; echo M0_", ["M0_"]],
    ["a here-document after a substitution that spans lines", ": \"$(: <<'E'\nx\nE\n)\"; : <<E\n$(echo M0_)\nE", ["M0_"]],
    ["a parenthesis between backticks in what looks like arithmetic", "echo $((echo M0_ `)`))", ["M0_"]],
    ["a here-document's quote in what looks like arithmetic", "echo $((echo M0_ $(: <<E\n\"\nE\n)))", ["M0_"]],
    ["a group inside `${ …; }`", ": <<E ${ { :\n}\necho M0_\n}", ["M0_"]],
    ["a line continuation in quotes between backticks", "echo `echo M0_ '\\\n' '#' ; echo M1_`", ["M0_", "M1_"]],
  ])("reads what bash runs after %s", (_name, line, ran) => {
    // Bash traces a nested command first, and one that echoes its output repeats the marker.
    expect([...new Set(bashRun(line).markers)].sort()).toEqual(ran);
    expect(guardView(line)).toEqual({ kind: "read", markers: expect.arrayContaining(ran) });
  });

  // `-n` reads without running anything.
  it.each(BASH_REJECTS)("bash does not parse the golden's line %j, whose block ADR-0179 dropped", (line) => {
    const { status, stderr } = spawnSync(bash, ["--norc", "-nc", line], { cwd, encoding: "utf8", timeout: 10_000, env: { PATH: "" } });
    expect(status).not.toBe(0);
    expect(stderr).toMatch(/syntax error near unexpected token `do'/);
  });

  it("over generated command lines", () => {
    let read = 0;
    let refused = 0;
    fc.assert(fc.property(grammarLine.map(numbered), (line) => {
      const { markers, accepted } = bashRun(line);
      if (!accepted || markers.length === 0) return;
      const view = guardView(line);
      if (view.kind === "refused") {
        refused++;
        return;
      }
      read++;
      if (markers.some((marker) => !view.markers.includes(marker))) expect.fail(`bash runs a hidden command of ${JSON.stringify(smallest(line))}`);
    }), { numRuns: RUNS, endOnFailure: true });
    // Of 1500 lines 79% were read and 0.5% refused (a here-document closed on its opener's line inside `$(…)`,
    // a comment's `)` inside a `$((`); bash rejects the rest, mostly for `$'\'}'` under double quotes.
    expect(read / RUNS, `bash ran and the guards read ${read} of ${RUNS} lines`).toBeGreaterThan(0.65);
    expect(refused / RUNS, `bash ran and the guards refused ${refused} of ${RUNS} lines`).toBeLessThan(0.04);
  }, 3_600_000);
});
