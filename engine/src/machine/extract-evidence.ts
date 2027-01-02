/**
 * Map a completed tool call (PostToolUse) to evidence events.
 *
 * Pure given its inputs: the harness adapters (`core/harness-tool-call.ts`)
 * normalize the raw call before it arrives, and the shell supplies report
 * lookup, so this module stays testable without IO. The Bash write targets
 * it mints come from `core/shell-write-targets.ts`.
 *
 * Command classification parses, it does not substring-match: the command
 * is split into simple-command segments (QUOTE-AWARE — a separator inside
 * `"…"`, `'…'`, or backticks does not split, so a runner name embedded in a
 * quoted argument can never become a segment head), comments stripped, env
 * prefixes removed, and a runner pattern must match at the HEAD of a
 * segment followed by a token boundary. That kills the prose spoofs
 * (`echo '...' # npm test --json`, `git grep "npm test"`) AND the quoted
 * forgeries (`true "; npx vitest --reporter=json "; echo '{...}'`) that
 * naive splitting allowed to mint trusted verdicts.
 */

import { match } from "ts-pattern";
import { editedFilePath, TEST_COMMAND_PATTERNS } from "../core/tool-vocabulary";
import { parseSandboxReceipt } from "../core/security-sandbox";
import type { BashToolOutcome, HarnessTool, HarnessToolCall, MintedEvidence } from "./harness-tool-call-types";
import {
  hasUnbalancedQuotes,
  splitCommandSegmentsWithOps,
  stripComment,
  stripEnvPrefix,
  type SegmentOp,
} from "../core/shell-command";
import { scriptArguments } from "../core/bun-root-start";
import { plainReading } from "../core/shell-line-lexer";
import { scanSubstitutions } from "../core/shell-substitution";
import { headBase, resolvedInterpreter, shellWords, unquote } from "../core/shell-command-head";
import { readInterpreter } from "../core/shell-inline-program";
import { extractShellWriteTargets } from "../core/shell-write-targets";
import { parseEngineTestRunReceipt } from "../core/engine-test-run";
import { parseProblemReportReceipt } from "../core/problem-report";
import { recordedComparisons } from "../core/testcase-comparison";
import { RECEIPT_HELPERS, type ReceiptHelper, type UnreadReceipt } from "../core/unread-receipt";
import { success, type DomainResult } from "../core/orchestration-contract/identity";
import { AGENT_COMMAND_ORIGIN, type Evidence, type FileWriteFact, type TestReportSummary } from "./types";

/** `npx --prefix <dir> vitest …` resolves the runner from `<dir>`'s own
 *  node_modules — the one npx form that runs a sub-project's pinned runner from
 *  outside it (a bare `npx vitest` where no runner is installed runs whatever
 *  the npx cache holds). The option says where the runner lives, not what runs,
 *  so the runner after it classifies. A quoted or substituted directory never
 *  matches (fail closed). */
const NPX_PREFIX_OPTION = /^npx\s+--prefix(?:=|\s+)[^\s'"`$\\]+\s+/;

/** The runner pattern must end at a token boundary: `npm testify` is not `npm test`. */
function headMatchesRunner(lowerSegment: string): boolean {
  const head = lowerSegment.replace(NPX_PREFIX_OPTION, "npx ");
  return (
    TEST_COMMAND_PATTERNS.some(
      (p) => head.startsWith(p) && (head.length === p.length || /\s/.test(head.charAt(p.length))),
    ) || headMatchesPackageRunScript(head)
  );
}

/** Package-manager script runners classify through their SCRIPT NAME, not the
 *  runner head — `npm run test:unit`, `yarn run e2e-tests`, `pnpm run
 *  verify:all` are test runs the plain patterns miss (the pattern boundary
 *  rule dies on the `:` of a scoped script name). The script token must be
 *  test-bearing with word boundaries (the Maven-goal guard's shape):
 *  `contest`, `pretestify`, `attestation` stay unclassified. */
const PACKAGE_RUN_HEADS = ["npm run ", "yarn run ", "pnpm run ", "bun run "] as const;
const TEST_BEARING_SCRIPT_TOKEN = /(?:^|[-_:.@])(?:test|tests|verify)(?:$|[-_:.@])/;

function headMatchesPackageRunScript(lowerSegment: string): boolean {
  const head = PACKAGE_RUN_HEADS.find((p) => lowerSegment.startsWith(p));
  if (head === undefined) return false;
  const scriptToken = lowerSegment.slice(head.length).split(/\s+/, 1)[0] ?? "";
  return scriptToken !== "" && TEST_BEARING_SCRIPT_TOKEN.test(scriptToken);
}

/**
 * Maven's runner patterns include the goal-less `mvn -pl <module> …` form —
 * only an actual test-executing goal makes the segment a test run
 * (`mvn -pl core install` compiles and installs; it proves nothing about
 * tests).
 */
const MVN_TEST_GOALS = new Set(["test", "verify", "integration-test"]);

function hasMavenTestGoal(lowerSegment: string): boolean {
  return lowerSegment
    .split(/\s+/)
    .some(
      (tok) =>
        MVN_TEST_GOALS.has(tok) ||
        tok.endsWith(":test") ||
        tok.endsWith(":verify") ||
        tok.endsWith(":integration-test"),
    );
}

function isMavenHead(lowerSegment: string): boolean {
  const head = lowerSegment.split(/\s+/, 1)[0] ?? "";
  return head === "mvn" || head === "mvnw" || head === "./mvnw";
}

/**
 * A classified test invocation with the position facts exit attribution
 * needs: whether the matched segment is the only command on the line,
 * whether it is the LAST command, and the operator that preceded it.
 */
export interface ClassifiedTestCommand {
  /** The head-matched simple-command segment (comment/env stripped). */
  readonly segment: string;
  readonly isSole: boolean;
  readonly isLast: boolean;
  readonly opBefore: SegmentOp | null;
  /** The operator immediately FOLLOWING the matched segment (null when none). */
  readonly opAfter: SegmentOp | null;
  /** Whether the complete pipe chain containing the test is terminated by `&`.
   *  Unlike opAfter, this catches `npm test | tee report.json &`. */
  readonly isBackgrounded: boolean;
}

/**
 * Like classifyTestCommand, but keeps the segment's position among the
 * line's commands. Blank and comment-only fragments are not commands and
 * do not count toward positions (a trailing `;` or comment does not demote
 * the test to "not last"); an env-assignment-only segment (`FOO=1`) IS a
 * command — the shell's exit would be the assignment's, not the test's.
 *
 * A test run counts only when the command as written and its plain spelling
 * (ADR-0179) show one in the same place: `npx vitest run # it's` and then `true`
 * is a sole test to a reader who takes the apostrophe for a quote.
 */
export function classifyTestCommandDetailed(command: string): ClassifiedTestCommand | null {
  const plain = plainReading(command);
  if (plain.kind !== "readable") return null;
  const written = classifyReading(command);
  if (written === null || plain.text === command) return written;
  const respelled = classifyReading(plain.text);
  return respelled !== null && samePlace(written, respelled) ? written : null;
}

/** Does the exit of the line say the same of both tests? */
const samePlace = (a: ClassifiedTestCommand, b: ClassifiedTestCommand): boolean =>
  a.isSole === b.isSole && a.isLast === b.isLast && a.opBefore === b.opBefore && a.opAfter === b.opAfter && a.isBackgrounded === b.isBackgrounded;

/** The test that one spelling of a line runs, placed among the commands that spelling shows. */
function classifyReading(command: string): ClassifiedTestCommand | null {
  const raw = splitCommandSegmentsWithOps(command);
  // The splitter does not know substitutions: a separator inside `$(…)` or
  // `<(…)` splits the line into "segments" bash never runs at top level, so
  // `echo $(true; npm test >/dev/null) '5 passed'` looked like a test that
  // owned `echo`'s exit and output. When emptying every substitution body
  // changes the segmentation (or a substitution never closes), no segment's
  // position can be trusted, and nothing classifies.
  const blanked = scanSubstitutions(command, () => []);
  if (blanked.unclosed || splitCommandSegmentsWithOps(blanked.rebuilt).length !== raw.length) return null;
  const segments = raw
    .map((s, rawIndex) => ({ text: stripComment(s.text).trim(), opBefore: s.opBefore, rawIndex }))
    .filter((s) => s.text !== "");

  for (let i = 0; i < segments.length; i++) {
    const segment = stripEnvPrefix(segments[i].text);
    if (segment === "") continue; // env-assignment-only: a command, never a test run
    if (hasUnbalancedQuotes(segment)) continue; // fail closed: never classify
    const lower = segment.toLowerCase();
    if (!headMatchesRunner(lower)) continue;
    if (isMavenHead(lower) && !hasMavenTestGoal(lower)) continue;
    const rawIndex = segments[i].rawIndex;
    let afterPipeChain = rawIndex + 1;
    while (raw[afterPipeChain]?.opBefore === "|") afterPipeChain++;
    return {
      segment,
      isSole: segments.length === 1,
      isLast: i === segments.length - 1,
      opBefore: segments[i].opBefore,
      opAfter: raw[rawIndex + 1]?.opBefore ?? null,
      isBackgrounded: raw[afterPipeChain]?.opBefore === "&",
    };
  }
  return null;
}

/**
 * The simple-command segment that a test-runner pattern matches at head
 * position, or null when the command is not a test invocation.
 */
export function classifyTestCommand(command: string): string | null {
  return classifyTestCommandDetailed(command)?.segment ?? null;
}

/**
 * Exit-status OWNERSHIP: the harness reports one exit for the whole command
 * line, but only some compositions let the classified test segment claim
 * it. Fail closed to null (= untrusted downstream) whenever ownership is
 * unprovable:
 * - sole segment: the exit is the test's — attribute as-is
 * - not the last segment: the line's exit belongs to a LATER command
 *   (`false && npx vitest …; true` exits 0 without vitest ever running,
 *   `npm test || true` launders a red run) — never attribute
 * - last segment, exit 0: attributable after any operator except `||` —
 *   `&&`, `;`, `|`, and `&` all mean the test ran and the line's exit 0 is
 *   its own, but after `||` exit 0 can mean the guard succeeded and the
 *   test never ran
 * - last segment, nonzero exit: attributable only after `;` or `&` (both
 *   sequence unconditionally — the test definitely ran) — after `&&` the
 *   nonzero exit may be the guard's, with the test never executed
 *   (a wrongly-attributed nonzero would mint a false trusted-fail)
 * - BACKGROUNDED segment (`npx vitest &`): the shell reports exit 0 without
 *   waiting for the test — the line's exit is never the test's, whatever
 *   the position. Always null.
 */
export function attributeExit(exit: number | null, classified: ClassifiedTestCommand): number | null {
  if (exit === null) return null;
  if (classified.isBackgrounded) return null;
  if (classified.isSole) return exit;
  if (!classified.isLast) return null;
  if (exit === 0) return classified.opBefore === "||" ? null : exit;
  return classified.opBefore === ";" || classified.opBefore === "&" ? exit : null;
}

/**
 * One finished test run as the shell observed it: the output the harness
 * captured, and the exit Loom attributes to the classified test segment
 * (`attributeExit`: null when unknown, or when the line's exit is not the
 * segment's). Report discovery reads console facts (Bun's collection errors)
 * only from a run whose non-zero exit is the segment's own.
 */
export type TestRunOutput = Readonly<{ output: string; exit: number | null }>;

/**
 * Report discovery for one classified test segment, supplied by the shell.
 * `currentCallWrites` are the write targets of THIS command line (raw,
 * unresolved): the lookup must veto them too, because a one-call
 * `printf '{…}' > r.json; npx vitest --outputFile=r.json` stages an artifact
 * the persisted ledger cannot know about yet.
 */
export type FindReportForSegment = (
  segment: string,
  run: TestRunOutput,
  currentCallWrites: readonly string[],
) => TestReportSummary | null;

/**
 * Whether a script word names THIS Loom package's CLI (`engine/src/cli.ts`),
 * supplied by the shell, which resolves the word against the call's cwd and
 * compares real paths. Only an invocation of the engine's own CLI can carry
 * an engine-run receipt: a look-alike script elsewhere prints text, not facts.
 */
export type IsEngineCli = (scriptWord: string) => boolean;

/** No engine CLI: nothing mints an engine-run TestRun. */
export const NO_ENGINE_CLI: IsEngineCli = () => false;

/** The minting result of a call that made no helper receipt. */
const minted = (events: readonly Evidence[]): MintedEvidence => ({ events, unreadReceipts: [] });

/** Nothing recorded and nothing lost: a call that mints no fact. */
export const NOTHING_MINTED: MintedEvidence = Object.freeze({ events: Object.freeze([]), unreadReceipts: Object.freeze([]) });

/**
 * The text of ONE simple command, every character of it accounted for: plain
 * characters, an escaped character, a single-quoted span, a double-quoted span
 * and a plain variable read. It is a grammar of its own, not a reading of the
 * shell lexer's cut, so a construct that lexer does not know cannot hide a
 * second command here: a separator, a redirect, a group, a substitution, an
 * unquoted newline before the end, a continued line, a comment, `$'…'` or `$"…"` outside single
 * quotes, an expansion that nests quotes (`${X:-…}`) and an unclosed quote are
 * all outside it.
 *
 * The alternatives begin with different characters, so matching is linear.
 */
const ONE_SIMPLE_COMMAND = new RegExp(`^(?:${[
  /[^'"\\$`;&|<>()#\n]/,
  /(?<!\s)#/, // inside a word: a comment starts only where a word would
  /\\[^\n]/, // a continued line joins what stands around it: `$\⏎(` is a substitution
  /'[^']*'/,
  /"(?:[^"\\$`]|\\[^\n]|\$\{\w+\}|\$(?!['"({[]))*"/,
  /\$\{\w+\}|\$(?!['"({[])/,
].map(({ source }) => source).join("|")})*(?:\\n\\s*)?$`);

/**
 * Whether `command` is exactly one bare `bun --cwd=/ <engine cli> helper <helper> …`
 * invocation, or the same without the option (`scriptArguments`): one simple
 * command (`ONE_SIMPLE_COMMAND`) that starts with `bun`, so nothing is before
 * it, not even an environment prefix (which could point the helper at another
 * TaskGraph). Anything composed around it could print its own last line.
 */
function isSoleReceiptInvocation(helper: ReceiptHelper, command: string, isEngineCli: IsEngineCli): boolean {
  const text = command.trimStart();
  if (!ONE_SIMPLE_COMMAND.test(text)) return false;
  const [head, ...args] = shellWords(text).map(unquote);
  const [cli, kind, name] = scriptArguments(args);
  return head === "bun" && cli !== undefined && isEngineCli(cli) && kind === "helper" && name === helper;
}

/**
 * Whether `command` is the bare engine test run the recorder mints an
 * engine-run TestRun from (`isSoleReceiptInvocation`). The attesting Bash guard
 * (ADR-0127) admits exactly this form, so the run it lets through is the run
 * that counts.
 */
export const isEngineTestRunCommand = (command: string, isEngineCli: IsEngineCli): boolean =>
  isSoleReceiptInvocation("run-tests", command, isEngineCli);

/** Whether `command` is the bare `helper report-problem` the recorder mints a ProblemReport from (ADR-0178); the attesting Bash guard admits it too. */
export const isProblemReportCommand = (command: string, isEngineCli: IsEngineCli): boolean =>
  isSoleReceiptInvocation("report-problem", command, isEngineCli);

/** The fact each helper's receipt states, read from the last line of its output. */
const RECEIPT_FACT: Readonly<Record<ReceiptHelper, (command: string, stdout: string) => DomainResult<Evidence, string>>> = Object.freeze({
  "run-tests": (command, stdout) => {
    const receipt = parseEngineTestRunReceipt(stdout);
    if (!receipt.ok) return receipt;
    const { repositoryRoot, manifestDigest, exit, report, testcases, scope } = receipt.value;
    return success({
      kind: "TestRun",
      origin: Object.freeze({ kind: "engine-run", repositoryRoot, manifestDigest, scope }),
      command,
      exit,
      report,
      ...(testcases === undefined ? {} : { testcases: recordedComparisons(testcases) }),
    });
  },
  "report-problem": (_command, stdout) => {
    const receipt = parseProblemReportReceipt(stdout);
    return receipt.ok ? success({ kind: "ProblemReport", reported: receipt.value }) : receipt;
  },
});

/**
 * What a call of one receipt helper minted: nothing unless it is a sole bare
 * invocation of the engine's own CLI that finished. A helper that refused
 * printed no receipt and said so itself, and a killed one is seen to be killed,
 * so only one that is known to have succeeded, or that went to the background,
 * can have lost its receipt without a word.
 */
function receiptEvidence(helper: ReceiptHelper, command: string, outcome: BashToolOutcome, isEngineCli: IsEngineCli): MintedEvidence {
  if (outcome.kind === "interrupted" || !isSoleReceiptInvocation(helper, command, isEngineCli)) return NOTHING_MINTED;
  if (outcome.kind === "backgrounded") return { events: [], unreadReceipts: [{ helper, cause: { kind: "background" } }] };
  const fact = RECEIPT_FACT[helper](command, outcome.stdout);
  if (fact.ok) return minted([fact.value]);
  return succeeded(outcome) ? { events: [], unreadReceipts: [{ helper, cause: { kind: "unparsed", error: fact.error } }] } : NOTHING_MINTED;
}

const succeeded = (outcome: BashToolOutcome): boolean => outcome.kind === "exited" && outcome.exit === 0;

/**
 * The receipt a call lost because recording it failed with `error`: that of a
 * helper known to have succeeded. One that went to the background would have
 * been recorded by no recorder, so that stays its cause.
 */
export function unstoredReceipts(call: HarnessToolCall, error: string, isEngineCli: IsEngineCli): readonly UnreadReceipt[] {
  if (call.tool !== "Bash") return [];
  const { outcome } = call;
  const backgrounded = outcome.kind === "backgrounded";
  if (!backgrounded && !succeeded(outcome)) return [];
  return RECEIPT_HELPERS
    .filter((helper) => isSoleReceiptInvocation(helper, bashCommand(call.input), isEngineCli))
    .map((helper) => ({ helper, cause: backgrounded ? { kind: "background" } : { kind: "not-stored", error } }));
}

/**
 * Evidence for one normalized tool call — facts only; judgments happen at
 * fold time. This is the ONE minting rule for both harnesses (INV-4): each
 * harness adapter (`core/harness-tool-call.ts`) normalizes its own event into
 * a `HarnessToolCall`, and the shared shell (`tool-evidence-recorder.ts`) is
 * its only production caller. `Other` tools mint nothing (the vocabulary is
 * closed on purpose).
 *
 * FileRead/FileWrite facts mean "the tool SUCCEEDED" — a `failed` file tool
 * mints nothing, so a machine guard can never be satisfied by an attempt.
 * The path is the input's `file_path` (Claude Code) or `path` (Pi). Bash
 * always mints: its exit status IS the ground truth (a failing test run is a
 * trusted failure, not a non-event), and an unknown exit yields `exit: null`,
 * which downstream never trusts as success.
 *
 * A helper that succeeded and whose receipt cannot be read, or that went to the
 * background, mints no fact either; the result names it, so that the harness
 * can tell the agent.
 */
export function extractEvidence(
  call: HarnessToolCall,
  findReportForSegment: FindReportForSegment,
  isEngineCli: IsEngineCli = NO_ENGINE_CLI,
): MintedEvidence {
  if (call.tool === "Other") return NOTHING_MINTED;
  if (call.tool === "Bash") return bashEvidence(call.input, call.outcome, findReportForSegment, isEngineCli);
  if (call.outcome.kind === "failed") return NOTHING_MINTED;
  if (call.tool !== "Read") return minted(writeFactsOf(call));
  const path = editedFilePath(call.input);
  return path === null ? NOTHING_MINTED : minted([{ kind: "FileRead", path }]);
}

/**
 * The FileWrite facts a call mints from its input alone: a file tool's target
 * (`via: "tool"`, minted only when the call succeeds), or a Bash command's
 * static shell write targets (`via: "shell"`, minted in every outcome, ahead
 * of the call's other facts). Read and `Other` mint none. The one reading of a
 * call's writes, so a guard that judges a call before it runs
 * (`pendingWriteFacts`, ADR-0124) sees the facts minting would append.
 */
export function writeFactsOf(call: Pick<HarnessToolCall, "tool" | "input">): FileWriteFact[] {
  return match(call.tool)
    .returnType<FileWriteFact[]>()
    .with("Write", "Edit", "MultiEdit", () => {
      const path = editedFilePath(call.input);
      return path === null ? [] : [{ kind: "FileWrite", path, via: "tool" }];
    })
    .with("Bash", () => shellWriteFacts(extractShellWriteTargets(bashCommand(call.input))))
    .with("Read", "Other", () => [])
    .exhaustive();
}

/**
 * Whether minting can append a FileWrite or a TestRun for a call of `tool`:
 * the calls whose facts can move an implementation attempt's red-then-green
 * order (ADR-0124). A file tool mints its write (`writeFactsOf`), Bash its
 * shell writes and its test runs (`bashEvidence`); Read mints only a FileRead
 * and `Other` nothing.
 */
export function mintsOrderFacts(tool: HarnessTool): boolean {
  return match(tool)
    .with("Write", "Edit", "MultiEdit", "Bash", () => true)
    .with("Read", "Other", () => false)
    .exhaustive();
}

const bashCommand = (input: Readonly<Record<string, unknown>>): string =>
  typeof input.command === "string" ? input.command : "";

const shellWriteFacts = (targets: readonly string[]): FileWriteFact[] =>
  targets.map((path) => ({ kind: "FileWrite", path, via: "shell" }));

/** The reading of a Bash outcome that minting needs: an exit (null when
 *  unknown or not reached), the stdout, and whether the command ended within
 *  the call: not when the harness killed it or let it run in the background. */
type BashRun = Readonly<{ exit: number | null; stdout: string; ended: boolean }>;

function bashRun(outcome: BashToolOutcome): BashRun {
  return match(outcome)
    .with({ kind: "exited" }, ({ exit, stdout }) => ({ exit, stdout, ended: true }))
    .with({ kind: "exit-unknown" }, ({ stdout }) => ({ exit: null, stdout, ended: true }))
    .with({ kind: "interrupted" }, { kind: "backgrounded" }, () => ({ exit: null, stdout: "", ended: false }))
    .exhaustive();
}

/** The one executor (ADR-0066), by file name: any path prefix qualifies
 *  (`scripts/…`, `./scripts/…`, an absolute path), but the name must be the
 *  whole last path segment, so `my-security-sandbox.sh` is not it. */
const SANDBOX_SCRIPT = "security-sandbox.sh";

/** The nonce grammar the script and the receipt share. */
const SANDBOX_NONCE_WORD = /^[0-9a-f]{16,64}$/;

/**
 * The option words of the sandbox script a segment RUNS — its head, behind any
 * wrapper, or the one script a shell head runs — or null when the
 * segment runs something else. `echo scripts/security-sandbox.sh --nonce …`
 * runs `echo`, so it is no invocation.
 */
function sandboxScriptArgs(words: readonly string[]): readonly string[] | null {
  const [head, ...rest] = words;
  if (head === undefined) return null;
  const resolved = resolvedInterpreter(head, rest);
  if (resolved === null) return null;
  if (resolved.head === SANDBOX_SCRIPT) return resolved.args;
  // `bash [-x …] scripts/security-sandbox.sh …`: the script must be the one
  // program the shell may run. Where shells differ, or stdin may be a program
  // too, the script is not shown to run.
  const reading = readInterpreter(resolved.head, resolved.args);
  if (reading?.family !== "shell" || reading.sources.length !== 1) return null;
  const [source] = reading.sources;
  if (source.kind !== "file" || headBase(unquote(source.word)) !== SANDBOX_SCRIPT) return null;
  return resolved.args.slice(resolved.args.indexOf(source.word) + 1);
}

/**
 * The script's own `--nonce`, from the option words of ONE invocation (every
 * script option takes one value; `--` ends them and starts the wrapped
 * command, so a `--nonce` after it belongs to that command). Null unless
 * exactly one well-formed nonce: a missing, repeated or malformed nonce leaves
 * the invocation unbound. Read from the same segment that runs the script, so
 * a nonce cannot come from anywhere but the invocation that names it.
 */
function scriptNonce(args: readonly string[]): string | null {
  const nonces: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const word = unquote(args[index]);
    if (word === "--") break;
    if (word.startsWith("--nonce=")) nonces.push(unquote(word.slice("--nonce=".length)));
    else if (word === "--nonce") nonces.push(unquote(args[++index] ?? ""));
    else if (word.startsWith("--") && !word.includes("=")) index++; // the option's value
  }
  return nonces.length === 1 && SANDBOX_NONCE_WORD.test(nonces[0]) ? nonces[0] : null;
}

/** The nonce of every bound sandbox-script invocation a command line makes,
 *  one per segment that runs the script with exactly one well-formed nonce. */
function sandboxNonces(command: string): readonly string[] {
  return splitCommandSegmentsWithOps(command).flatMap(({ text }): readonly string[] => {
    const args = sandboxScriptArgs(shellWords(stripEnvPrefix(stripComment(text).trim())));
    const nonce = args === null ? null : scriptNonce(args);
    return nonce === null ? [] : [nonce];
  });
}

function bashEvidence(
  input: Readonly<Record<string, unknown>>,
  bashOutcome: BashToolOutcome,
  findReportForSegment: FindReportForSegment,
  isEngineCli: IsEngineCli,
): MintedEvidence {
  const command = bashCommand(input);
  const events: Evidence[] = [];
  // Bash-authored writes (redirects, tee) mint FileWrite regardless of the
  // tool_response shape: the shell opens/truncates a redirect target BEFORE
  // the command runs, so even a failing call wrote the file — and
  // over-minting only ever vetoes or demotes downstream, never vouches.
  // Minted with via: "shell": the PreToolUse gate cannot enforce Bash, so
  // a shell write must never advance a guard the gate is supposed to own
  // (tokensFor skips them) — it still feeds the artifact veto and the
  // modified-after-pass demotion. Ordered BEFORE any TestRun from the same
  // call, so a test command's own `| tee log` / `> log` redirect does not
  // read as "files modified AFTER the pass" and self-demote a trusted
  // verdict.
  const shellWrites = extractShellWriteTargets(command);
  events.push(...shellWriteFacts(shellWrites));
  const run = bashRun(bashOutcome);
  // A sandboxed execution mints its receipt as a fact of its own. The command
  // must RUN the script (sandboxNonces) and the receipt must parse: a
  // hunter's prose about reproducing a bug is not evidence, so a script call
  // whose output lost the receipt mints nothing and its finding stays a lead.
  // A call that did not end is excluded outright: any receipt in what it had
  // printed so far describes a run that never finished.
  // The receipt must carry the nonce THAT invocation passed: without it the
  // receipt is a line of text the call could have printed itself.
  if (run.ended) {
    const nonces = new Set(sandboxNonces(command));
    for (const nonce of nonces) {
      const receipt = parseSandboxReceipt(run.stdout, nonce);
      if (receipt.ok) events.push({ kind: "SandboxRun", receipt: receipt.value });
    }
  }
  // An engine run (`helper run-tests`) is its own fact: the engine chose the
  // runner and the report path and printed the receipt last; the agent only
  // named the test files.
  const receipts = RECEIPT_HELPERS.map((helper) => receiptEvidence(helper, command, bashOutcome, isEngineCli));
  events.push(...receipts.flatMap((receipt) => receipt.events));
  const classified = classifyTestCommandDetailed(command);
  if (classified !== null) {
    // The line's exit is attributed to the test segment only when the
    // composition proves ownership (attributeExit) — `false && npx vitest
    // …; true` exits 0 without vitest running, and must not classify as a
    // passing run.
    const exit = attributeExit(run.exit, classified);
    const report = findReportForSegment(classified.segment, { output: run.stdout, exit }, shellWrites);
    //
    // A BACKGROUNDED test segment (`mvn test &`) drops its report too, not
    // just its exit. `judgeTestRun` treats an unknown exit beside a green
    // report as trustworthy — deliberately, because some harnesses report no
    // exit code at all — but that reasoning assumes the report describes a
    // FINISHED run. The shell returns from `&` immediately, so the runner is
    // still writing: surefire has per-class XML for the suites that happen to
    // have completed, every mtime postdates the call, and the merged summary
    // reads `total > 0, failed = 0`. That minted `trusted-pass` on a suite
    // still running, and a downstream resolution could refuse to let any later
    // evidence correct it. `findReport`'s guards bound STALENESS;
    // nothing bounds completeness, so the only honest answer here is no
    // evidence at all.
    //
    // A call that did not END (a harness timeout or abort, or the harness's
    // own background) breaks the same precondition by the same mechanism —
    // the runner was killed mid-write or still writes, so the classes that
    // finished first left a partial-but-green report — and it too arrives
    // here as `exit: null`. Every unfinished case drops the report; only a
    // run that actually ended may pair one with an exit.
    const unfinished = classified.isBackgrounded || !run.ended;
    events.push({
      kind: "TestRun",
      origin: AGENT_COMMAND_ORIGIN,
      command,
      exit,
      report: unfinished ? null : report,
    });
  }
  return { events, unreadReceipts: receipts.flatMap((receipt) => receipt.unreadReceipts) };
}
