/**
 * Records the guard differential golden (loom#286) from the CURRENT
 * implementation:
 *
 *   bun tests/fixtures/guard-differential/record.ts [captured.jsonl]
 *
 * With no argument it re-records the golden's own commands; with a file of
 * JSON-encoded command lines (one per line, as captured from the guard test
 * suites) it rebuilds the corpus from those plus the generated half. Machine-
 * specific paths in captured commands are rewritten to the fixture's fixed
 * Loom package path. Re-recording is how an INTENDED verdict change is
 * accepted: review the diff of golden.json line by line.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generatedCorpus } from "./corpus";
import { guardVerdicts, LOOM, type GoldenEntry } from "./verdicts";

const HERE = dirname(fileURLToPath(import.meta.url));
const GOLDEN = join(HERE, "golden.json");
const CHECKOUT = resolve(HERE, "../../../..");

const normalized = (command: string): string =>
  command.split(CHECKOUT).join(LOOM).replace(/\/tmp\/loom-vitest-run-[A-Za-z0-9]+/g, "/tmp/loom-vitest-run");

const capturedCommands = (file: string): readonly string[] =>
  readFileSync(file, "utf8").split("\n").filter((line) => line !== "").map((line) => {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== "string") throw new Error(`not a command line: ${line}`);
    return normalized(parsed);
  });

const goldenCommands = (): readonly string[] => {
  const raw: unknown = JSON.parse(readFileSync(GOLDEN, "utf8"));
  if (!Array.isArray(raw)) throw new Error("golden.json is not an array");
  return raw.map((entry: unknown) => {
    if (typeof entry !== "object" || entry === null || typeof (entry as { command?: unknown }).command !== "string") {
      throw new Error("golden entry without a command");
    }
    return (entry as { command: string }).command;
  });
};

const captured = process.argv[2];
const commands = captured === undefined
  ? goldenCommands()
  : [...new Set([...capturedCommands(captured), ...generatedCorpus()])];
const entries: GoldenEntry[] = commands.map((command) => ({ command, ...guardVerdicts(command) }));
writeFileSync(GOLDEN, `[\n${entries.map((entry) => JSON.stringify(entry)).join(",\n")}\n]\n`);
process.stdout.write(`recorded ${entries.length} commands into ${GOLDEN}\n`);
