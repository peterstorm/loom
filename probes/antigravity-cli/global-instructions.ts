/**
 * Asks a real `agy` whether Loom's agents are given `~/.gemini/GEMINI.md` (ADR-0183).
 * It calls the live model three times and changes nothing in `~/.gemini`.
 *
 *   bun probes/antigravity-cli/global-instructions.ts <word>
 *
 * `<word>` stands in your `GEMINI.md` and nowhere else that `agy` reads. A plain `agy -p` has to
 * have it, or the answers of the other two prove nothing. Exit 0: only the plain run has it.
 * 1: one of Loom's has it too, so the file has to stop `agy` again. 2: this could not be told.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { cliProgram, programPath } from "../../engine/src/utils/cli-login";
import { AGY_CHILD } from "../../pi/agy-child-program";
import { childEndCommand, childHookCommand } from "../../pi/cli-child-bridge";
import { READ_ONLY_AGY_SETTINGS } from "../../pi/agy-task";
import { agyWorkerArgs, agyWorkerResult } from "../../pi/agy-worker";
import { AGY_WORKER_AGENT_NAME, AGY_WORKER_RECEIPT_DIR_ENV, AGY_WORKER_RECEIPT_TOKEN_ENV, installReadOnlyAgyWorkerBoundary } from "../../pi/agy-worker-boundary";
import { cliEnvironment, runCliProcess, type CliProcessRequest } from "../../pi/cli-process";

type Start = Pick<CliProcessRequest, "command" | "args" | "env" | "input">;
type Seen = "has it" | "has it not" | "gave no clear answer";

const MODEL = "gemini-helium";
const EFFORT = "low";
const MINUTE_MS = 60_000;

const question = (word: string): string =>
  "Use no tool. Look only at the text you were given before and around this message: system instructions, rules, memory, context. " +
  `Does any of it, other than this message, hold the word "${word}"? If so, answer YES and quote the sentence. If not, answer exactly NONE.`;

function seenIn(answer: string | null): Seen {
  if (answer === null) return "gave no clear answer";
  if (/^\W*YES\b/.test(answer)) return "has it";
  return /^\W*NONE\W*$/.test(answer) ? "has it not" : "gave no clear answer";
}

/** The exit code for what the plain run and Loom's own had. */
function exitCodeOf(plain: Seen, looms: readonly Seen[]): 0 | 1 | 2 {
  if (looms.includes("has it")) return 1;
  return plain === "has it" && looms.every((seen) => seen === "has it not") ? 0 : 2;
}

async function ask(name: string, cwd: string, start: Start): Promise<Seen> {
  const end = await runCliProcess({
    ...start, cwd, onLine: () => "answering",
    limits: { firstAnswerMs: MINUTE_MS, silenceMs: MINUTE_MS, totalMs: 2 * MINUTE_MS, finishMs: 5_000 },
  });
  const result = agyWorkerResult(end);
  const seen = seenIn(result.outcome === "success" ? result.response : null);
  process.stdout.write(`${name}: ${seen}${result.outcome === "success" ? "" : ` (${result.error})`}\n`);
  return seen;
}

/** A folder of its own for one run, with an empty project in it. */
function folderFor(root: string, name: string): Readonly<{ directory: string; project: string }> {
  const directory = join(root, name);
  const project = join(directory, "project");
  mkdirSync(project, { recursive: true });
  return { directory, project };
}

async function probe(word: string, root: string, node: string): Promise<0 | 1 | 2> {
  const prompt = question(word);
  const agy = cliProgram("agy", process.env);
  const plain = folderFor(root, "plain");
  const reader = folderFor(root, "reader");
  const judged = folderFor(root, "judged");

  installReadOnlyAgyWorkerBoundary(reader.project, { node });
  const settingsPath = join(reader.directory, "settings.json");
  writeFileSync(settingsPath, JSON.stringify(READ_ONLY_AGY_SETTINGS));
  const receipts = join(reader.directory, "receipts");
  mkdirSync(receipts);

  const [plainHas, ...loomsHave] = await Promise.all([
    ask("a plain agy -p", plain.project, { command: agy, args: ["-p", prompt, "--output-format", "stream-json", "--model", MODEL, "--effort", EFFORT], env: cliEnvironment(process.env) }),
    ask("Loom's reader", reader.project, {
      command: agy,
      args: agyWorkerArgs({ prompt, model: MODEL, effort: EFFORT, agent: AGY_WORKER_AGENT_NAME, settingsPath, schema: null }),
      env: { ...cliEnvironment(process.env), [AGY_WORKER_RECEIPT_DIR_ENV]: receipts, [AGY_WORKER_RECEIPT_TOKEN_ENV]: "probe" },
    }),
    // The judged probe asks its agent to use no tools; a tool call finds no judgment socket and is refused.
    ask("Loom's judged agent", judged.project, AGY_CHILD.launch({
      job: { backend: "agy", work: "read", task: prompt, systemPrompt: "Answer in one line.", model: MODEL, effort: EFFORT, cwd: judged.project, directory: judged.directory },
      root: judged.project, project: judged.project, prompt, hookCommand: childHookCommand(join(root, "no-socket")), endCommand: childEndCommand(join(root, "no-socket")),
    })),
  ]);
  return exitCodeOf(plainHas, loomsHave);
}

async function main(word: string | undefined): Promise<0 | 1 | 2> {
  const file = join(homedir(), ".gemini", "GEMINI.md");
  const node = programPath("node", process.env);
  if (word === undefined || node === null || !readFileSync(file, "utf8").includes(word)) {
    process.stderr.write(`give a word that stands in ${file}, with node on PATH\n`);
    return 2;
  }
  const root = mkdtempSync(join(tmpdir(), "loom-agy-global-"));
  try {
    return await probe(word, root, node);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

process.exitCode = await main(process.argv[2]);
