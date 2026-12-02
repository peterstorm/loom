/**
 * Records the guard differential golden (loom#286) from the CURRENT
 * implementation:
 *
 *   bun tests/fixtures/guard-differential/record.ts [captured.jsonl]
 *
 * With no argument it re-records the golden's own commands; with a file of
 * JSON-encoded command lines (one per line, as captured from the guard test
 * suites) it rebuilds the corpus from those plus the generated half. Either
 * way the directory-change half (`directoryChangeCorpus`) is added. Machine-
 * specific paths in captured commands are rewritten to the fixture's fixed
 * Loom package path. Re-recording is how an INTENDED verdict change is
 * accepted: review the diff of golden.json line by line.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { directoryChangeCorpus, generatedCorpus } from "./corpus";
import { GOLDEN_PATH, golden, guardVerdicts, LOOM, type GoldenEntry } from "./verdicts";

const CHECKOUT = resolve(dirname(GOLDEN_PATH), "../../../..");

const normalized = (command: string): string =>
  command.split(CHECKOUT).join(LOOM).replace(/\/tmp\/loom-vitest-run-[A-Za-z0-9]+/g, "/tmp/loom-vitest-run");

const capturedCommands = (file: string): readonly string[] =>
  readFileSync(file, "utf8").split("\n").filter((line) => line !== "").map((line) => {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== "string") throw new Error(`not a command line: ${line}`);
    return normalized(parsed);
  });

const goldenCommands = (): readonly string[] => golden().map((entry) => entry.command);

const captured = process.argv[2];
const commands = [...new Set([
  ...(captured === undefined ? goldenCommands() : [...capturedCommands(captured), ...generatedCorpus()]),
  ...directoryChangeCorpus(),
])];
const entries: GoldenEntry[] = commands.map((command) => ({ command, ...guardVerdicts(command) }));
writeFileSync(GOLDEN_PATH, `[\n${entries.map((entry) => JSON.stringify(entry)).join(",\n")}\n]\n`);
process.stdout.write(`recorded ${entries.length} commands into ${GOLDEN_PATH}\n`);
