/**
 * The here-document layer of the shell grammar: which heredoc bodies are
 * inert data and which are executed (a body fed to an interpreter that reads
 * its program from stdin, or an unquoted body's live substitutions), and
 * whether an executed body is shell text or another interpreter's code
 * (`HeredocBody`).
 *
 *  - openerLineGroups — heredoc opener-line group cut at depth 0 on
 *    `; && || &` with compound tracking ({ }, ( ), if/fi, while…done,
 *    case…esac, [[ ]]); pipe members stay in ONE group.
 *  - splitHeredocs / scanHeredocBodySubstitutions — the heredoc pre-pass, over
 *    the comments and here-documents core/shell-line-lexer located; bodies are
 *    data unless the owning group EXECUTES stdin (commandsExecuteStdin, which
 *    recurses into inline `-c` programs because they inherit the command's
 *    stdin).
 *  - unquoted-heredoc bodies are scanned quote-INSENSITIVELY (only `\` escapes),
 *    because quote chars are literal data there.
 *
 * Pure. Extracted from core/guard-state-file (see its walker map) so every Bash
 * guard strips heredoc bodies the same way.
 */

import { match } from "ts-pattern";
import { closingBrace, closingParen, readShellText, type Heredoc, type HeredocLine } from "./shell-line-lexer";
import { CONTINUE, halt, lexShellQuotes, skip } from "./shell-quoting";
import { commandSubstitutionAt, scanSubstitutions } from "./shell-substitution";
import { OPERATOR_WALK_START, readShellOperator, splitCommandSegmentsWithOps, type ShellOperator } from "./shell-command";
import { analyzeCommandHead, headBase, resolvedCommand, resolvedInterpreter, unquote } from "./shell-command-head";
import { inlinePrograms, readInlinePrograms, SH_FAMILY_HEADS } from "./shell-inline-program";
import { OPAQUE_PART, renderWordParts } from "./shell-word-parts";

/** A substitution's output as the code an interpreter receives shows it: the
 *  opaque tag, any text. */
const OPAQUE_OUTPUT = renderWordParts([OPAQUE_PART]);

/** Substitution nesting deeper than this on a guarded line is nobody's
 *  legitimate command — fail closed rather than recurse further. */
export const MAX_SUBSTITUTION_DEPTH = 5;

/** A run that hands its stdin to another interpreter as its program. */
type CodeRun = Readonly<{ kind: "code"; interpreter: string }>;

/**
 * What a run of commands does with its stdin:
 *  - `data` — input, not a program;
 *  - `code` — another interpreter's program (`python3 - << 'EOF'`);
 *  - `shell` — shell text: a shell's script, `xargs` arguments, a reader +
 *    executor compound, or a route the scan cannot read (nesting too deep).
 * `shell` outranks `code`, which outranks `data` (`strongest`): a program read
 * as shell text is the fail-closed reading, so a body two members may run is
 * read as the stronger one.
 */
type StdinRun = Readonly<{ kind: "data" }> | CodeRun | Readonly<{ kind: "shell" }>;

/** What the commands that own a heredoc do with its body: their stdin run,
 *  a `code` run also keeping its `reader`, the opener's pipe-chain group. */
type HeredocFeed = Exclude<StdinRun, CodeRun> | (CodeRun & Readonly<{ reader: string }>);

const DATA_RUN: Readonly<{ kind: "data" }> = Object.freeze({ kind: "data" });
const SHELL_RUN: Readonly<{ kind: "shell" }> = Object.freeze({ kind: "shell" });

const RUN_RANK: Readonly<Record<StdinRun["kind"], number>> = { data: 0, code: 1, shell: 2 };

/** The stronger of two runs, by `StdinRun`'s order; `a` when they rank the
 *  same, so the first interpreter met is the one a code run names. */
const strongest = (a: StdinRun, b: StdinRun): StdinRun => (RUN_RANK[b.kind] > RUN_RANK[a.kind] ? b : a);

declare const HEREDOC_CODE: unique symbol;

/**
 * The program another interpreter (`interpreter`, in the command group
 * `reader`) reads from a here-document body. `text` is the body as written.
 * Under an unquoted delimiter the shell first runs the substitutions in it
 * (`substitutions`, shell text), and the interpreter receives `program`: the
 * body with each one replaced by its output, the opaque tag. Minted only by
 * `codeBody`, so `program` and `substitutions` are always `text`'s.
 */
export type HeredocCode = Readonly<{
  kind: "code";
  text: string;
  program: string;
  interpreter: string;
  reader: string;
  substitutions: readonly string[];
}> & { readonly [HEREDOC_CODE]: true };

/**
 * One heredoc body a judgment reads as a program:
 *  - `shell` — text a shell runs: a shell's script body, or a substitution
 *    live in an unquoted data body;
 *  - `code` — another interpreter's program (`HeredocCode`).
 */
export type HeredocBody = Readonly<{ kind: "shell"; text: string }> | HeredocCode;

/** Command heads whose heredoc stdin CAN be EXECUTED as a script (shell
 *  interpreters and language runtimes that read their program from stdin
 *  when no file/program argument is given). For these, a quoted delimiter
 *  does NOT make the body inert — the inner interpreter still runs it — so
 *  the body must be judged as command text, exactly like the
 *  pre-heredoc-aware guard did. Whether a particular invocation actually
 *  reads stdin as its PROGRAM is decided by interpreterExecutesStdin (a
 *  file argument or an inline program, core/shell-inline-program, makes stdin
 *  DATA: `bash script.sh << 'EOF'` feeds the script's stdin, not bash's
 *  program source). `awk`/`sed`/`jq` are intentionally absent: their stdin
 *  is DATA (scripts come from `-f`/`-e`).
 */
const HEREDOC_SCRIPT_HEADS = new Set([
  "bash", "sh", "zsh", "dash", "ksh", "ash", "fish", "csh", "tcsh",
  "python", "python3", "node", "bun", "deno", "perl", "ruby", "php",
  "lua", "luajit", "pwsh", "powershell", "tclsh", "groovy", "R",
  "Rscript", "octave", "busybox",
]);

/** Interpreter flags that take the PROGRAM FROM A FILE (`php -f`, `pwsh
 *  -File`) — stdin is then DATA. */
const FILE_PROGRAM_FLAGS: Readonly<Record<string, readonly string[]>> = {
  php: ["-f"], R: ["-f"], Rscript: ["-f"],
  pwsh: ["-File", "-f"], powershell: ["-File", "-f"],
};

/** Interpreter flags that consume the next token as a MODULE/preload, then
 *  still read the program from stdin (`perl -Mstrict`, `node -r ./pre.js`). */
const MODULE_CONTINUE_FLAGS: Readonly<Record<string, readonly string[]>> = {
  perl: ["-M", "-m"],
  lua: ["-l"], luajit: ["-l"],
  node: ["-r", "--require", "--import"], bun: ["-r", "--preload"],
  tclsh: ["-encoding"],
};

/** Interpreter flags that consume the next token as the ENTIRE program
 *  (`python -m json.tool`) — stdin is then DATA for that program. */
const MODULE_PROGRAM_FLAGS: Readonly<Record<string, readonly string[]>> = {
  python: ["-m"], python3: ["-m"], ruby: ["-S"],
};

/** Paths that resolve to an inherited file descriptor. A heredoc (like any
 *  redirect) binds a descriptor, so an interpreter reading its PROGRAM from
 *  one of these — or `source`/`.` reading commands from one — executes the
 *  redirected body even though the argument LOOKS like a named file.
 *  `/dev/stdin` and fd 0 are the default heredoc channel; `/dev/fd/N` and
 *  `/proc/{self,thread-self,<pid>}/fd/N` cover an explicitly numbered heredoc
 *  (`bash 3<<'EOF' … ` then `source /dev/fd/3`). Matching any descriptor path
 *  (not only fd 0) only ever errs fail-closed: a rare legitimate
 *  `python3 /dev/fd/5` reading real data is judged a script and blocked, which
 *  is the safe direction for a read-only guard. */
const FD_DEVICE_PATH =
  /^\/dev\/stdin$|^\/dev\/fd\/\d+$|^\/proc\/(?:self|thread-self|\d+)\/fd\/\d+$/;

const isFdDevicePath = (word: string): boolean => FD_DEVICE_PATH.test(unquote(word));

/** Shell-family program-source scan: `-c` takes the program inline (stdin
 *  = data, in any cluster: `bash -ec`), `-s` forces stdin as the program, a
 *  bare word is a script FILE (stdin = data) UNLESS that word is a bound
 *  descriptor (`bash /dev/stdin`), in which case the descriptor's content —
 *  the heredoc body — is the program. With no program source the shell reads
 *  its commands from stdin — the heredoc body is the script. */
function shFamilyExecutesStdin(head: string, args: readonly string[]): boolean {
  if (readInlinePrograms(head, args).programOption) return false;
  for (let i = 0; i < args.length; i++) {
    const a = unquote(args[i]);
    if (a === "-s") return true;
    if (a === "--") {
      // `bash -- file` = file; `bash -- /dev/stdin` = the bound body; `bash --` = stdin.
      if (i === args.length - 1) return true;
      return isFdDevicePath(args[i + 1]);
    }
    if (a === "-") return true;
    if (a.startsWith("-")) continue;
    return isFdDevicePath(a); // script-file word — unless it is a bound descriptor
  }
  return true;
}

/** busybox applets: only the sh-family applets read stdin as a program;
 *  `busybox` alone is an interactive shell reading stdin; every other
 *  applet (`busybox cat`, `busybox awk`) treats stdin as data. */
function busyboxExecutesStdin(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = unquote(args[i]);
    if (a === "--") break;
    if (a.startsWith("-")) continue;
    const applet = headBase(a);
    if (SH_FAMILY_HEADS.has(applet)) return shFamilyExecutesStdin(applet, args.slice(i + 1));
    return false;
  }
  return true;
}

/** Does this interpreter read its PROGRAM from stdin (so a heredoc body is
 *  a script), or from an inline/file/module argument (so the body is input
 *  DATA)? Argless invocations default to stdin: that is the interpreter
 *  contract that makes `bash << 'EOF'` a script. */
function interpreterExecutesStdin(head: string, args: readonly string[]): boolean {
  if (head === "busybox") return busyboxExecutesStdin(args);
  if (SH_FAMILY_HEADS.has(head)) return shFamilyExecutesStdin(head, args);
  if (readInlinePrograms(head, args).programOption) return false;
  const file = FILE_PROGRAM_FLAGS[head] ?? [];
  const continueFlags = MODULE_CONTINUE_FLAGS[head] ?? [];
  const programFlags = MODULE_PROGRAM_FLAGS[head] ?? [];
  for (let i = 0; i < args.length; i++) {
    const a = unquote(args[i]);
    if (a === "-") return true;
    // A file program supplied via a bound descriptor — `php -f /dev/stdin`,
    // `pwsh -File /dev/stdin` — reads the heredoc body as its program. Only the
    // heads in FILE_PROGRAM_FLAGS reach this branch; anything else takes the
    // generic fallback below.
    if (file.includes(a)) return isFdDevicePath(args[i + 1] ?? "");
    if (programFlags.includes(a)) {
      if (isFdDevicePath(args[i + 1] ?? "")) return true;
      i++; return false;
    }
    if (continueFlags.includes(a)) { i++; continue; }
    if (a.startsWith("-")) continue;
    return isFdDevicePath(a); // bare script-file word — unless a bound descriptor
  }
  return true;
}

/** A command resolved through its wrapper chain (resolvedInterpreter). */
type ResolvedCommand = Readonly<{ head: string; args: readonly string[] }>;

/** What an ALREADY-RESOLVED command's head does with its stdin, or null when
 *  it is not an interpreter — callers unwrap the wrapper chain once and judge
 *  the command it lands on. `shell`: a shell without its own program source,
 *  or xargs, which turns stdin lines into command arguments (a busybox that
 *  runs its stdin runs it under one of its shell applets); `code`: another
 *  interpreter's program; `data`: input data. */
function ownStdinRun(resolved: ResolvedCommand): StdinRun | null {
  if (resolved.head === "xargs") return SHELL_RUN;
  if (!HEREDOC_SCRIPT_HEADS.has(resolved.head)) return null;
  if (!interpreterExecutesStdin(resolved.head, resolved.args)) return DATA_RUN;
  return SH_FAMILY_HEADS.has(resolved.head) || resolved.head === "busybox"
    ? SHELL_RUN
    : { kind: "code", interpreter: resolved.head };
}

/** Does this simple command run an INTERPRETER that reads its program from
 *  stdin (so a pipe, here-string or input redirect feeding it is a script)?
 *  The same judgment the heredoc pre-pass makes, for every stdin channel.
 *  `xargs` is not an interpreter here: its stdin becomes arguments, which the
 *  guards treat as an executed program of their own. */
export const readsProgramFromStdin = (head: string, args: readonly string[]): boolean => {
  const resolved = resolvedInterpreter(head, args);
  if (resolved === null || resolved.head === "xargs") return false;
  const run = ownStdinRun(resolved);
  return run !== null && run.kind !== "data";
};

/** Is an inline program a VARIABLE reference (`bash -c "$l"`)? In a
 *  reader+executor compound, a variable-fed inline program executes the very
 *  lines a preceding `read` pulled from the heredoc body — the inner
 *  interpreter runs the body even though its own stdin is not the program.
 *
 *  A variable-fed program is only ONE way an inline program can execute the
 *  body. A LITERAL inline program inherits the command's stdin and may read
 *  it as ITS OWN program source (`bash -c 'sh'`, `bash -c 'python3'`) or
 *  read+exec it (`bash -c 'eval "$(cat)"'`) — commandsExecuteStdin recurses
 *  into the inline program text for those cases, so `bash -c 'echo hi'`
 *  stays data while `bash -c 'sh'` is a script. */
const inlineProgramIsVariable = (head: string, args: readonly string[]): boolean =>
  inlinePrograms(head, args).some((program) => program.text.startsWith("$"));

/** Command heads that pull stdin into a variable (the body lines become
 *  data a LATER command can execute). */
const READER_HEADS = new Set(["read", "mapfile", "readarray"]);

/** Command heads whose stdin, when read inside a $() substitution, becomes
 *  the substitution's OUTPUT — which an executor (`eval "$(cat)"`) then
 *  runs. The same class as READER_HEADS, but reached through a command
 *  substitution instead of a variable. */
const SUBSTITUTION_READER_HEADS = new Set([
  "cat", "head", "tail", "sed", "awk", "tee", "tr", "read", "mapfile", "readarray",
]);

/** Command heads that execute their ARGUMENT as shell code (the body lines,
 *  once read). `sh -c "$l"` is caught by the inlineProgramIsVariable rule and
 *  `bash -c 'eval "$(cat)"'` by the inline-program recursion in
 *  commandsExecuteStdin. */
const EXECUTOR_HEADS = new Set(["eval", "source", "."]);

/** One pipe-chain of an opener line: text between depth-0 separators
 *  (`;` `&&` `||` `&` newline). `|` links members WITHIN one group — the
 *  shell evaluates the group as one trust unit. */
interface OpenerGroup { readonly start: number; readonly end: number; }

/** Quote/substitution/compound-aware walk of an opener line, yielding the
 *  pipe-chain groups that own heredoc positions. Compound internals
 *  (`{ …; }`, `( …; )`, `if …; then …; fi`, `while …; do …; done`,
 *  `case …;; esac`) never cut a group: their `;`/`&&` bind inside the
 *  compound, so a heredoc inside one can still feed a LATER pipeline member
 *  (`{ cat << 'EOF'; } | bash` executes the body). Unparseable spans
 *  (unclosed `$(…)`, backticks, `${…}`) fail closed: the opener line is
 *  judged as one group (conservative — script bodies block on guarded
 *  mentions, data bodies are still judged by the normal machinery). */
function openerLineGroups(line: string): readonly OpenerGroup[] {
  const groups: OpenerGroup[] = [];
  let groupStart = 0;
  const compound: string[] = [];
  let walk = OPERATOR_WALK_START;
  const { halted: unclosed } = lexShellQuotes<true>(line, 0, (token) => {
    if (token.kind !== "text" || token.quote !== null) return CONTINUE;
    const i = token.index;
    const pastSpan = pastSubstitutionSpan(line, i);
    if (pastSpan === -1) return halt(true); // fail closed: one group
    if (pastSpan !== null) return skip(pastSpan);
    const pastCompound = pastCompoundSyntax(line, i, compound);
    if (pastCompound !== null) return skip(pastCompound);
    const read = readShellOperator(line, i, walk);
    walk = read.walk;
    const { operator } = read;
    if (operator === null) return CONTINUE;
    if (cutsGroup(operator) && compound.length === 0) {
      groups.push({ start: groupStart, end: i });
      groupStart = i + operator.width;
    }
    return skip(i + operator.width);
  });
  const last = { start: groupStart, end: line.length };
  return unclosed === null ? [...groups, last] : [last];
}

/** Past a `${…}`, `$(…)` or `<(…)`/`>(…)` span opening at the unquoted `i`:
 *  the index just after its close, -1 when it never closes, or null when no
 *  such span opens at `i`. */
function pastSubstitutionSpan(line: string, i: number): number | null {
  const c = line[i];
  const next = line[i + 1];
  let close: number;
  if (c === "$" && next === "{") close = closingBrace(line, i + 2);
  else if ((c === "$" || c === "<" || c === ">") && next === "(") close = closingParen(line, i + 2);
  else return null;
  return close === -1 ? -1 : close + 1;
}

/** Is `pos` outside the line or a word-boundary character? */
const isWordBoundary = (line: string, pos: number): boolean =>
  pos < 0 || pos >= line.length || /\s/.test(line[pos]) || ";&|(){}".includes(line[pos]);

/** Close the innermost open compound of `kind` and everything nested in it. */
function popCompoundUntil(compound: string[], kind: string): void {
  for (let k = compound.length - 1; k >= 0; k--) {
    if (compound[k] === kind) { compound.length = k; return; }
  }
}

/** Past the compound syntax at `i` — braces, parens, `[[ ]]`, or a word that
 *  opens/closes `if`/loop/`case` — pushing or popping `compound` (the
 *  caller's open-compound stack); null when `i` starts none of them. */
function pastCompoundSyntax(line: string, i: number, compound: string[]): number | null {
  const c = line[i];
  const top = compound[compound.length - 1];
  if (c === "{") { compound.push("{"); return i + 1; }
  if (c === "}") { if (top === "{") compound.pop(); return i + 1; }
  if (c === "(") { compound.push("("); return i + 1; }
  // A `)` closes a subshell ONLY when a `(` is open; in `case x in a)` it
  // terminates a PATTERN and must not uncut the case compound.
  if (c === ")") { if (top === "(") compound.pop(); return i + 1; }
  // `[[ … ]]` test brackets: `&&` inside is a test operator, not a chain cut.
  if (c === "[" && line[i + 1] === "[") { compound.push("[["); return i + 2; }
  if (c === "]" && line[i + 1] === "]") { popCompoundUntil(compound, "[["); return i + 2; }
  if (!/[A-Za-z]/.test(c)) return null;
  const m = line.slice(i).match(/^[A-Za-z][A-Za-z0-9_-]*/);
  if (m !== null && isWordBoundary(line, i - 1) && isWordBoundary(line, i + m[0].length)) {
    const word = m[0];
    if (word === "if") compound.push("if");
    else if (word === "while" || word === "until" || word === "for") compound.push("loop");
    else if (word === "case") compound.push("case");
    else if (word === "fi") popCompoundUntil(compound, "if");
    else if (word === "done") popCompoundUntil(compound, "loop");
    else if (word === "esac") popCompoundUntil(compound, "case");
  }
  return i + (m?.[0].length ?? 1);
}

/** Does this operator cut an opener-line group at depth 0? Every separator
 *  does (`;` `&` `&&` `||` newline) EXCEPT a pipe: `|`/`|&` link members of
 *  one group, which share the body's fate. A binding `&` (redirect, fd dup)
 *  cuts nothing. The operator table and the walk that reads it are
 *  readShellOperator's, shared with the segment splitter so the two cannot
 *  disagree on what separates. */
const cutsGroup = (operator: ShellOperator): boolean =>
  operator.separator !== null && operator.separator !== "|";

/** Does any `$(…)`/backtick substitution in `text` start with a command
 *  that READS stdin? `eval "$(cat)" << 'EOF'` executes the body through the
 *  substitution's stdin channel, so the executor pair must see it as a
 *  reader. One nesting level — recursion re-enters for deeper spans. */
function textReadsStdinViaSubstitution(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") { i++; continue; }
    const span = commandSubstitutionAt(text, i, false);
    if (span === null) continue;
    const { body, close } = span;
    if (close === -1) return false;
    const analyzed = analyzeCommandHead(body, "head-judgment");
    if (analyzed !== null && SUBSTITUTION_READER_HEADS.has(analyzed.head)) return true;
    if (textReadsStdinViaSubstitution(body)) return true;
    i = close;
  }
  return false;
}

/** Who the commands of a heredoc opener's group have run the body: the
 *  strongest of their runs (`strongest`: shell over code over data). Shell: a shell head
 *  consuming stdin as its program; xargs (body lines become command
 *  arguments); or a compound that reads stdin into a variable — or through a
 *  substitution — and then executes it (`while read l; do eval "$l"; done`,
 *  `read x; sh -c "$x"`, `eval "$(cat)"`). Code: another interpreter head
 *  consuming stdin as its program, on no shell route. Every simple command in
 *  the group is examined — including INSIDE braces/parens/loops, because a
 *  `;` there is a compound internal, not a group cut.
 *
 *  Documented residual: a reader on the OPENER line whose executor appears
 *  AFTER the terminator on a later line (`read x << 'EOF' … EOF` then
 *  `eval "$x"`) — the executor is not on the opener line the group scan
 *  sees, and tracking variable flow across the body is out of scope.
 */
function commandsExecuteStdin(text: string, depth: number): StdinRun {
  if (depth > MAX_SUBSTITUTION_DEPTH) return SHELL_RUN; // recursion bound: fail closed
  const commands = splitCommandSegmentsWithOps(text)
    .map((s) => s.text)
    .filter((t) => t.trim() !== "");
  let readsStdin = false;
  let executesVar = false;
  let run: StdinRun = DATA_RUN;
  for (const raw of commands) {
    if (textReadsStdinViaSubstitution(raw)) readsStdin = true;
    const analyzed = analyzeCommandHead(raw, "head-judgment");
    if (analyzed === null) continue;
    const { head, args } = analyzed;
    if (READER_HEADS.has(head)) { readsStdin = true; continue; }
    if (EXECUTOR_HEADS.has(head)) {
      // `source`/`.` reading commands from a bound descriptor (`source
      // /dev/stdin` under a heredoc) read AND execute the body in one command,
      // so the pair's readsStdin/executesVar handshake never applies — it is a
      // script feed on its own. (`eval` takes a string argument, not a file,
      // and reaches stdin only through the substitution path handled above.)
      if ((head === "source" || head === ".") && args.some((a) => isFdDevicePath(a))) {
        return SHELL_RUN;
      }
      executesVar = true; continue;
    }
    // The wrapper chain is unwrapped ONCE: the verdict and the INLINE program
    // checks both bind to the RESOLVED interpreter — a wrapper front
    // (`sudo bash -c 'sh'`, `env -S 'bash -c "sh"'`) must not hide the
    // interpreter the stdin actually reaches.
    const resolved = resolvedCommand(analyzed);
    if (resolved === null) continue;
    const own = ownStdinRun(resolved);
    if (own === null) continue;
    // An interpreter whose own stdin is data may still run it through its inline program.
    const runs = own.kind === "data" ? inlineProgramRun(resolved, depth) : own;
    if (runs === "executes-variable") { executesVar = true; continue; }
    run = strongest(run, runs);
    if (run.kind === "shell") return run;
  }
  return readsStdin && executesVar ? SHELL_RUN : run;
}

/** What an interpreter whose own stdin is data runs of that stdin through its
 *  inline programs: each program is judged, and the strongest run wins
 *  (`strongest`). A variable-fed program joins the reader+executor compound
 *  (`while read l; do sh -c "$l"; done`). A LITERAL program inherits the
 *  command's stdin and is recursed into: if it is itself a stdin-reading
 *  interpreter (`bash -c 'sh'`, `bash -c 'python3'`) or a reader+executor pair
 *  (`bash -c 'eval "$(cat)"'`), the heredoc body is a program even though the
 *  OUTER interpreter's stdin is data (`bash -c 'sh file.sh'` feeds the
 *  script's stdin and stays data). Verified against real bash: each such
 *  recurrence executes the body. */
function inlineProgramRun(resolved: ResolvedCommand, depth: number): StdinRun | "executes-variable" {
  if (inlineProgramIsVariable(resolved.head, resolved.args)) return "executes-variable";
  return inlinePrograms(resolved.head, resolved.args)
    .reduce<StdinRun>((run, program) => strongest(run, commandsExecuteStdin(readShellText(program.text).text, depth + 1)), DATA_RUN);
}

/** Who runs the body of the heredoc opener at `openerPos`: its pipe-chain
 *  group's stdin run. Pipe-linked members share the body's fate
 *  (`cat << 'X' | bash` really runs the body under bash); `&&`/`;`/`&` at
 *  depth 0 cut the group (`cat << 'A' && bash << 'B'` — A is data, B is a
 *  script), but compound internals never do (`{ cat << 'X'; } | bash` and
 *  `while read l; do eval \"$l\"; done << 'X'` still execute).
 *  Quote/substitution-aware so `echo "a|bash"` never classifies. */
function heredocFeed(line: string, openerPos: number): HeredocFeed {
  for (const group of openerLineGroups(line)) {
    if (openerPos < group.start || openerPos > group.end) continue;
    // Depth 0: the group slice is the TOP of the stdin-execution check —
    // pipe members share the body's fate, and recursion into inline `-c`
    // programs starts from here (see commandsExecuteStdin).
    const reader = line.slice(group.start, group.end);
    const run = commandsExecuteStdin(reader, 0);
    return run.kind === "code" ? { ...run, reader: reader.trim() } : run;
  }
  return DATA_RUN;
}

/**
 * Heredoc-aware pre-pass: strips every here-document BODY (and the `<<`
 * constructs themselves) out of the command text before any other parsing,
 * so inert prose inside a heredoc can never look like live command text.
 *
 * Why this is sound: a heredoc body is STDIN DATA. For a quoted delimiter
 * (`<< 'EOF'`) bash performs NO expansion in the body at all, so the body is
 * opaque and contributes nothing to the judgment. For an unquoted delimiter
 * (`<< EOF`) substitutions (`$(…)`, backticks) DO execute — judged via
 * `bodies` — but quote characters are literal data (verified against bash:
 * `'$(x)'` still expands, `\$(x)` does not) and no line inside the body is a
 * command. The only file-write a heredoc performs is its own stdin redirect,
 * which lives on the OPENER line (`cat > /tmp/x << 'EOF'`) and stays in
 * `stripped` for normal judging.
 *
 * This is where a command text enters the guards' grammar, so its comments and
 * line continuations go here too (`readShellText`): `stripped` holds neither,
 * and nothing that reads it looks for one.
 *
 * The returned `stripped` text keeps the opener line (minus the heredoc
 * constructs) and every newline outside bodies, so later chain/segment
 * splitting sees the command as bash would after consuming the heredocs.
 * `unparseable` marks spans the scanner could not parse (unclosed
 * `$(…)`/backtick, or an unclosed substitution inside an unquoted body) —
 * the caller fails closed on those exactly as flattenSubstitutions does.
 */
export function splitHeredocs(command: string): HeredocSplit {
  const { text, heredocLines, unclosed } = readShellText(command);
  const bodies: HeredocBody[] = [];
  let stripped = "";
  let unparseable = unclosed;
  let from = 0;
  for (const line of heredocLines) {
    stripped += withoutOperators(text, from, line) + text.slice(line.end, line.end + 1);
    from = line.next;
    for (const harvest of lineBodies(text, line)) {
      bodies.push(...harvest.bodies);
      if (harvest.unclosed) unparseable = true;
    }
  }
  return Object.freeze({ stripped: stripped + text.slice(from), bodies: Object.freeze(bodies), unparseable });
}

/**
 * Every shell text one command line runs, each with its comments and its
 * here-documents taken out: the line itself, the here-document bodies a shell
 * reads, and the substitutions of all of those, to any depth. What a recorder
 * scans for writes and invocations, so data is never read as a command and a
 * command is never read as data. A nested text is always shorter than the one
 * it is cut from, so the walk ends.
 */
export function executedShellTexts(command: string): readonly string[] {
  const texts: string[] = [];
  const waiting = [command];
  for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
    const { stripped, bodies } = splitHeredocs(next);
    texts.push(stripped);
    waiting.push(
      ...bodies.flatMap((body) => (body.kind === "shell" ? [body.text] : body.substitutions)),
      ...scanSubstitutions(stripped, () => [OPAQUE_PART]).bodies,
    );
  }
  return texts;
}

interface HeredocSplit {
  /** The command text with every heredoc body and `<<` construct removed. */
  readonly stripped: string;
  /** The bodies still judged as programs: shell and code script bodies, and
   *  the live substitutions of unquoted data bodies. */
  readonly bodies: readonly HeredocBody[];
  /** An unclosed span was met — the caller fails closed. */
  readonly unparseable: boolean;
}

/** A line's text from `from` to its end with every `<<` construct cut out. */
function withoutOperators(text: string, from: number, { end, heredocs }: HeredocLine): string {
  let kept = "";
  let last = from;
  for (const heredoc of heredocs) {
    kept += text.slice(last, heredoc.start);
    last = heredoc.end;
  }
  return kept + text.slice(last, end);
}

/** What each here-document of one line contributes. A `<<` with no delimiter
 *  word is a syntax error to bash; its body is then the rest of the text, read
 *  as an unquoted one (fail closed). */
const lineBodies = (text: string, { start, end, heredocs }: HeredocLine): readonly BodyHarvest[] => {
  const line = text.slice(start, end);
  return heredocs.map((heredoc: Heredoc) =>
    heredocBodyContribution(text.slice(heredoc.body.start, heredoc.body.end), {
      feed: heredocFeed(line, heredoc.start - start),
      quoted: heredoc.word?.quoted ?? false,
    }));
};

type BodyHarvest = Readonly<{ bodies: readonly HeredocBody[]; unclosed: boolean }>;

/** The substitution bodies live in a heredoc body, whether one never closes,
 *  and the body with each replaced by its output (`opaque`). */
type BodySubstitutions = Readonly<{ bodies: readonly string[]; unclosed: boolean; opaque: string }>;

const shellBody = (text: string): HeredocBody => ({ kind: "shell", text });

/** The substitutions the shell runs in a body before its reader gets it, and
 *  the body as the reader receives it (`opaque`). A quoted delimiter leaves
 *  none live and the text as written. */
const liveSubstitutions = (body: string, quoted: boolean): BodySubstitutions =>
  quoted ? { bodies: [], unclosed: false, opaque: body } : scanHeredocBodySubstitutions(body);

/** The one mint of `HeredocCode`: the program an interpreter reads from
 *  `text`, its live substitutions and what it receives both derived from the
 *  text and its quoting. `unclosed` marks a substitution that never closes. */
function codeBody(
  text: string,
  quoted: boolean,
  { interpreter, reader }: Readonly<{ interpreter: string; reader: string }>,
): BodyHarvest {
  const live = liveSubstitutions(text, quoted);
  const fields: Omit<HeredocCode, typeof HEREDOC_CODE> = {
    kind: "code", text, program: live.opaque, interpreter, reader, substitutions: live.bodies,
  };
  return { bodies: [fields as HeredocCode], unclosed: live.unclosed };
}

/** What one heredoc body contributes to judging. The body is data — BUT a
 *  body a shell runs is full shell text and gets judged wholesale, never
 *  scanned; a body another interpreter runs is that interpreter's program
 *  (`codeBody`); and an UNQUOTED data body still runs its substitutions (live
 *  commands). Quoted data bodies are opaque. */
function heredocBodyContribution(
  body: string,
  { feed, quoted }: Readonly<{ feed: HeredocFeed; quoted: boolean }>,
): BodyHarvest {
  if (body === "") return { bodies: [], unclosed: false };
  return match(feed)
    .returnType<BodyHarvest>()
    .with({ kind: "shell" }, () => ({ bodies: [shellBody(body)], unclosed: false }))
    .with({ kind: "code" }, (code) => codeBody(body, quoted, code))
    .with({ kind: "data" }, () => {
      const live = liveSubstitutions(body, quoted);
      return { bodies: live.bodies.map(shellBody), unclosed: live.unclosed };
    })
    .exhaustive();
}

/** Substitution bodies inside an UNQUOTED heredoc body. Quote characters are
 *  literal data there, so openers are found quote-INSENSITIVELY (only `\`
 *  escapes `$` and `` ` `` — verified against bash); the closing `)`/backtick
 *  is still found with the quote-aware closers because the inside of a
 *  substitution is a real command context again. `opaque` is the body as the
 *  reading program receives it: each substitution replaced by its output. */
function scanHeredocBodySubstitutions(body: string): BodySubstitutions {
  const found: string[] = [];
  let opaque = "";
  let from = 0;
  for (let i = 0; i < body.length; i++) {
    // An escape, and `$$` (the pid): the character after opens nothing.
    if (body[i] === "\\" || body.startsWith("$$", i)) { i++; continue; }
    const span = commandSubstitutionAt(body, i, false);
    if (span === null) continue;
    if (span.close === -1) return { bodies: found, unclosed: true, opaque: opaque + body.slice(from) };
    found.push(span.body);
    opaque += body.slice(from, i) + OPAQUE_OUTPUT;
    from = span.close + 1;
    i = span.close;
  }
  return { bodies: found, unclosed: false, opaque: opaque + body.slice(from) };
}
