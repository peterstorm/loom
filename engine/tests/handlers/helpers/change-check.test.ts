/**
 * `helper change-check` (ADR-0162) over real repositories: a runner that
 * really executes the tests, the real linter and the real compiler. Faults and
 * mid-run edits come in through the ports.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KNOWN_HANDLERS } from "../../../src/handler-routes";
import { createChangeCheckHandler, type ChangeCheckPorts } from "../../../src/handlers/helpers/change-check";
import { MUTANT_CAP_PER_CHANGE } from "../../../src/core/owner-verification/mutation-plan";
import { runChangedLineMutation } from "../../../src/orchestration/task-mutation-runner";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";

const ENGINE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const REPORT = ".loom/completion-reports/affected.junit.xml";

/** Runs the cases of each test file it is given, and of the sibling test of each source file. */
const RUNNER = `import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
const tests = new Set(process.argv.slice(2).map((file) => file.endsWith(".test.mjs") ? file : file.replace(/\\.mjs$/, ".test.mjs")));
const results = [];
for (const file of tests) {
  if (!existsSync(file)) continue;
  let cases;
  try { ({ cases } = await import(pathToFileURL(resolve(file)).href)); } catch { results.push([file, file, true]); continue; }
  for (const [name, run] of Object.entries(cases)) {
    let failed = false;
    try { run(); } catch { failed = true; }
    results.push([file, name, failed]);
  }
}
mkdirSync(dirname("${REPORT}"), { recursive: true });
writeFileSync("${REPORT}", '<testsuites><testsuite name="s" tests="' + results.length + '">' + results.map(([file, name, failed]) =>
  '<testcase classname="' + file + '" name="' + name + '">' + (failed ? "<failure/>" : "") + "</testcase>").join("") + "</testsuite></testsuites>");
process.exit(results.some(([, , failed]) => failed) ? 1 : 0);
`;

const MANIFEST = JSON.stringify({
  schemaVersion: 2, kind: "loom-verification-manifest", checks: [], testFileSuffixes: [".test.mjs", ".test.ts"],
  affectedRunner: { executable: "node", args: ["runner.mjs", "{files}"], cwd: ".", timeoutMs: 30_000, report: { kind: "required-file", path: REPORT } },
});

const BUGGY = "export function debit(balance, amount) {\n  return balance - amount;\n}\n";
const FIXED = 'export function debit(balance, amount) {\n  if (amount <= 0) throw new RangeError("amount");\n  return balance - amount;\n}\n';

const ASSERT = `import { debit } from "./ledger.mjs";
const equal = (a, b) => { if (a !== b) throw new Error("not equal"); };
const throws = (run) => { try { run(); } catch { return; } throw new Error("did not throw"); };
`;
const WEAK_TEST = `${ASSERT}export const cases = { debits: () => equal(debit(10, 3), 7) };\n`;
const STRONG_TEST = `${ASSERT}export const cases = {
  debits: () => equal(debit(10, 3), 7),
  "refuses zero": () => throws(() => debit(10, 0)),
  "refuses a negative": () => throws(() => debit(10, -1)),
  "takes one": () => equal(debit(10, 1), 9),
};\n`;

const temporary: string[] = [];
const savedCache = process.env.LOOM_TYPE_DIAGNOSTICS_CACHE;

function tempDir(prefix: string): string {
  const directory = canonicalTempDir(prefix);
  temporary.push(directory);
  return directory;
}

beforeEach(() => {
  process.env.LOOM_TYPE_DIAGNOSTICS_CACHE = tempDir("loom-change-gate-cache-");
});
afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true });
  if (savedCache === undefined) delete process.env.LOOM_TYPE_DIAGNOSTICS_CACHE;
  else process.env.LOOM_TYPE_DIAGNOSTICS_CACHE = savedCache;
});

type Files = Readonly<Record<string, string>>;

/** A repository whose `main` holds `base`, with `change` left uncommitted in the working tree. */
function repository(base: Files, change: Files) {
  const root = tempDir("loom-change-gate-");
  const git = (...args: string[]): string => execFileSync("git", ["-C", root, ...args], { encoding: "utf-8" }).trim();
  const write = (files: Files): void => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "loom-tests@example.invalid");
  git("config", "user.name", "Loom Tests");
  write({ ".gitignore": ".loom/completion-reports/\nnode_modules\n", ...base });
  git("add", "-A");
  git("commit", "-qm", "base");
  write(change);

  const receipts = join(tempDir("loom-change-gate-receipts-"), "receipts");
  const printed: string[] = [];
  const check = (args: readonly string[] = [], ports: Partial<ChangeCheckPorts> = {}) =>
    createChangeCheckHandler({ cwd: () => root, receiptDirectory: () => receipts, write: (text) => { printed.push(text); }, ...ports })("", [...args]);
  type Receipt = { outcome: string; mode: string; digest: string; startedAt: string; steps: { step: string; verdict: { kind: string }; durationMs: number }[] };
  // Oldest first by start: a receipt's name begins with the digest of the change, which says nothing of when it was written.
  const readReceipts = (): readonly Receipt[] =>
    readdirSync(receipts).map((name): Receipt => JSON.parse(readFileSync(join(receipts, name), "utf-8")))
      .sort((left, right) => left.startedAt.localeCompare(right.startedAt));
  const steps = (): Readonly<Record<string, string>> => {
    const latest = readReceipts().at(-1);
    if (latest === undefined) throw new Error("no receipt was written");
    return Object.fromEntries(latest.steps.map(({ step, verdict }) => [step, verdict.kind]));
  };
  return { root, git, write, check, printed, receipts, readReceipts, steps };
}

const LEDGER: Files = { ".loom/verification-manifest.json": MANIFEST, "runner.mjs": RUNNER, "ledger.mjs": BUGGY, "ledger.test.mjs": WEAK_TEST };
const ledger = (change: Files) => repository(LEDGER, change);

const STRICT = { strict: true, target: "esnext", module: "esnext", moduleResolution: "bundler", types: [], noEmit: true };
const tsconfig = (rest: object): string => JSON.stringify({ compilerOptions: STRICT, ...rest });

/** A repository whose TypeScript the engine's own pinned compiler checks. */
function typescriptRepository(base: Files, change: Files) {
  const repo = repository(base, change);
  mkdirSync(join(repo.root, "node_modules"));
  symlinkSync(join(ENGINE, "node_modules", "typescript"), join(repo.root, "node_modules", "typescript"), "dir");
  return repo;
}

describe("helper change-check", () => {
  it("is a helper route the CLI knows", () => {
    expect(KNOWN_HANDLERS.helper?.has("change-check")).toBe(true);
  });

  it("passes a fix whose tests kill its mutants and fail without it, and leaves the workspace alone", async () => {
    const repo = ledger({ "ledger.mjs": FIXED, "ledger.test.mjs": STRONG_TEST });
    const before = repo.git("status", "--porcelain");
    expect(await repo.check(["--fix"])).toEqual({ kind: "passthrough" });
    expect(repo.steps()).toEqual({ lint: "passed", typecheck: "not-owed", "affected-tests": "passed", mutation: "passed", "fix-proof": "passed" });
    expect(repo.readReceipts()).toMatchObject([{ outcome: "passed", mode: "fix" }]);
    expect(repo.printed.join("")).toContain("Change Gate: passed");
    expect(repo.git("status", "--porcelain")).toBe(before);
    expect(repo.git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  });

  it("loom#322: judges its own toolchain's files whole, and leaves the steps undecided over another's", async () => {
    const affectedRunner = { executable: "node", args: ["tools/runner.mjs", "{files}"], cwd: ".", timeoutMs: 30_000, report: { kind: "required-file", path: ".loom/completion-reports/tools.xml" } };
    const declared = JSON.stringify({ ...JSON.parse(MANIFEST), toolchains: [{ directory: "tools", testFileSuffixes: [".test.mjs"], affectedRunner }] });
    const repo = repository(
      { ...LEDGER, ".loom/verification-manifest.json": declared },
      { "ledger.mjs": FIXED, "ledger.test.mjs": STRONG_TEST, "tools/ledger.mjs": FIXED, "tools/ledger.test.mjs": STRONG_TEST },
    );
    const mutated: unknown[] = [];
    const checked = await repo.check(["--fix"], { mutate: (input) => { mutated.push([input.mutable, input.tests]); return runChangedLineMutation(input); } });
    // The mutants still ran: the affected runner's own tests passed.
    expect(mutated).toEqual([[["ledger.mjs"], ["ledger.test.mjs"]]]);
    expect(repo.steps()).toEqual({ lint: "passed", typecheck: "not-owed", "affected-tests": "undecided", mutation: "undecided", "fix-proof": "passed" });
    expect(JSON.stringify(checked)).toContain("another toolchain owns tools/ledger.mjs, tools/ledger.test.mjs");
    repo.write({ "ledger.test.mjs": WEAK_TEST });
    await repo.check(["--fix"]);
    expect(repo.steps()).toMatchObject({ mutation: "failed", "fix-proof": "undecided" });
  });

  it("asks the changed tests about each mutant first, the wider run only about survivors, and gives one run five minutes and the change its own cap", async () => {
    const log = join(tempDir("loom-change-gate-log-"), "runs");
    const logged = `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ") + "\\n");\n${RUNNER}`;
    const runsOver = async (test: string) => {
      writeFileSync(log, "");
      const limits: unknown[] = [];
      const repo = repository({ ...LEDGER, "runner.mjs": logged }, { "ledger.mjs": FIXED, "ledger.test.mjs": test });
      await repo.check([], { mutate: (input) => { limits.push([input.longestRunMs, input.mutantCap]); return runChangedLineMutation(input); } });
      expect(limits).toEqual([[5 * 60_000, MUTANT_CAP_PER_CHANGE]]);
      return readFileSync(log, "utf-8").trim().split("\n");
    };
    const [narrow, wide] = ["ledger.test.mjs", "ledger.mjs ledger.test.mjs"];
    // The affected-tests step, then the baseline and four mutants, each killed by the changed tests alone.
    expect(await runsOver(STRONG_TEST)).toEqual([wide, narrow, narrow, narrow, narrow, narrow]);
    // Whatever the weaker tests let live meets the wide run, after a baseline of its own.
    const weak = await runsOver(`${WEAK_TEST}// changed\n`);
    expect(weak.slice(0, 6)).toEqual([wide, narrow, narrow, narrow, narrow, narrow]);
    expect(weak.slice(6).length).toBeGreaterThan(1);
    expect(new Set(weak.slice(6))).toEqual(new Set([wide]));
  });

  it("asks an unchanged test that imports the changed file before the wider run, and the receipt names it (loom#559)", async () => {
    const log = join(tempDir("loom-change-gate-log-"), "runs");
    // Runs what it is given, and every test that imports it, as a related-tests runner does.
    const related = `import { appendFileSync, readdirSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ") + "\\n");
const given = process.argv.slice(2);
process.argv.push(...readdirSync(".").filter((file) => file.endsWith(".test.mjs") && given.some((path) => readFileSync(file, "utf8").includes('"./' + path + '"'))));
${RUNNER}`;
    const repo = repository({ ...LEDGER, "runner.mjs": related, "rules.test.mjs": STRONG_TEST }, { "ledger.mjs": FIXED });
    expect(await repo.check()).toEqual({ kind: "passthrough" });
    // The affected-tests step; the weak test named after the file, alone and over four mutants; the strong one, alone and over the two that let live (guard-removal, boundary-shift). No wider run.
    expect(readFileSync(log, "utf-8").trim().split("\n")).toEqual(["ledger.mjs", ...Array.from({ length: 5 }, () => "ledger.test.mjs"), "rules.test.mjs", "rules.test.mjs", "rules.test.mjs"]);
    expect(repo.printed.join("")).toMatch(/mutation .* passed: 4 mutant\(s\) killed.*; killed by one test file run alone: .*rules\.test\.mjs \(ledger\.mjs:2:3, ledger\.mjs:2:14\)/);
  });

  it("asks the changed tests with the acceptance runner, which runs exactly the file it is given", async () => {
    const log = join(tempDir("loom-change-gate-log-"), "runs");
    const report = ".loom/completion-reports/acceptance.junit.xml";
    const exact = `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ") + "\\n");\n${RUNNER.replaceAll(REPORT, report)}`;
    const acceptanceRunner = { executable: "node", args: ["exact.mjs", "{files}"], cwd: ".", timeoutMs: 30_000, report: { kind: "required-file", path: report } };
    const declared = JSON.stringify({ ...JSON.parse(MANIFEST), acceptanceRunner });
    const repo = repository({ ...LEDGER, ".loom/verification-manifest.json": declared, "exact.mjs": exact }, { "ledger.mjs": FIXED, "ledger.test.mjs": STRONG_TEST });
    expect(await repo.check()).toEqual({ kind: "passthrough" });
    // The trial, then the four mutants.
    expect(readFileSync(log, "utf-8").trim().split("\n")).toEqual(Array.from({ length: 5 }, () => "ledger.test.mjs"));
  });

  it("fails a guard its tests never exercise, naming the surviving mutant", async () => {
    const repo = ledger({ "ledger.mjs": FIXED });
    expect(await repo.check()).toMatchObject({ kind: "block", message: expect.stringContaining("ledger.mjs:2:3 guard-removal") });
    expect(repo.steps()).toMatchObject({ "affected-tests": "passed", mutation: "failed", "fix-proof": "not-owed" });
  });

  it("fails a fix whose changed test also passes without it", async () => {
    const repo = ledger({ "ledger.mjs": FIXED, "ledger.test.mjs": `${WEAK_TEST}// touched\n` });
    expect(await repo.check(["--fix"])).toMatchObject({ kind: "block" });
    expect(repo.steps()).toMatchObject({ "fix-proof": "failed" });
  });

  it("asks for a fix proof exactly when the title declares a fix", async () => {
    const repo = ledger({ "ledger.mjs": FIXED, "ledger.test.mjs": STRONG_TEST });
    await repo.check(["--title", "feat: fix later"]);
    expect(repo.steps()).toMatchObject({ "fix-proof": "not-owed" });
    await repo.check(["--title", "fix(1): refuse zero"]);
    expect(repo.readReceipts().map(({ mode }) => mode).sort()).toEqual(["change", "fix"]);
  });

  it("cannot decide a fix proof whose test only fails to load without the new module", async () => {
    const repo = ledger({ "fee.mjs": "export const fee = (n) => n + 1;\n", "fee.test.mjs": 'import { fee } from "./fee.mjs";\nexport const cases = { adds: () => { if (fee(1) !== 2) throw new Error(); } };\n' });
    expect(await repo.check(["--fix"])).toMatchObject({ kind: "error", message: expect.stringContaining("only failed to load") });
    expect(repo.steps()).toMatchObject({ "affected-tests": "passed", "fix-proof": "undecided" });
  });

  it("fails on a failing affected test, and then judges no mutant", async () => {
    const repo = ledger({ "ledger.mjs": BUGGY.replace("-", "+") });
    expect(await repo.check()).toMatchObject({ kind: "block", message: expect.stringContaining("'debits'") });
    expect(repo.steps()).toMatchObject({ "affected-tests": "failed", mutation: "undecided" });
  });

  it("runs the affected tests past the manifest's limit, which is sized for the stop hook", async () => {
    const repo = ledger({ ".loom/verification-manifest.json": MANIFEST.replace("30000", "1"), "ledger.test.mjs": STRONG_TEST.replace(/ {2}"refuses.*\n/g, "") });
    expect(await repo.check()).toEqual({ kind: "passthrough" });
    expect(repo.steps()).toMatchObject({ "affected-tests": "passed", mutation: "not-owed" });
  });

  it("judges committed work too, against the merge base of the named ref", async () => {
    const repo = ledger({ "ledger.mjs": FIXED });
    repo.git("switch", "-qc", "topic");
    repo.git("commit", "-qam", "guard");
    expect(await repo.check(["--base", "main"])).toMatchObject({ kind: "block" });
    expect(await repo.check(["--base", "topic"])).toEqual({ kind: "passthrough" });
    expect(repo.printed.join("")).toContain("nothing differs from");
  });

  describe("an exception in the newest commit", () => {
    const EXCEPTION = "Change-Gate-Exception: mutation: The guard is unreachable: every caller\n  checks the amount first.";
    const committed = (message: string) => {
      const repo = ledger({ "ledger.mjs": FIXED, "ledger.test.mjs": `${WEAK_TEST}// changed\n` });
      repo.git("switch", "-qc", "topic");
      repo.git("commit", "-qam", message);
      return repo;
    };

    it("lets a surviving mutant stand, says so, and leaves the receipt failed", async () => {
      const repo = committed(`guard\n\n${EXCEPTION}\nCo-Authored-By: Loom Tests <loom-tests@example.invalid>`);
      expect(await repo.check(["--base", "main"])).toEqual({ kind: "passthrough" });
      expect(repo.printed.join("")).toMatch(/Excepted by commit [0-9a-f]{12}: mutation: The guard is unreachable: every caller checks the amount first\./);
      expect(repo.readReceipts()).toMatchObject([{ outcome: "failed" }]);
    });

    it("ends with a later commit, and does not cover uncommitted edits", async () => {
      const later = committed(`guard\n\n${EXCEPTION}`);
      later.git("commit", "-q", "--allow-empty", "-m", "more");
      expect((await later.check(["--base", "main"])).kind).toBe("block");
      const edited = committed(`guard\n\n${EXCEPTION}`);
      edited.write({ "notes.txt": "uncommitted\n" });
      expect(await edited.check(["--base", "main"])).toMatchObject({ kind: "block", message: expect.stringMatching(/Exceptions of commit [0-9a-f]{12} do not count: the working tree holds uncommitted edits \(notes\.txt\)/) });
    });

    it("lets a step that could not decide stand, and leaves the receipt undecided", async () => {
      const repo = ledger({ "fee.mjs": "export const fee = (n) => n + 1;\n", "fee.test.mjs": 'import { fee } from "./fee.mjs";\nexport const cases = { adds: () => { if (fee(1) !== 2) throw new Error(); } };\n' });
      repo.git("switch", "-qc", "topic");
      repo.git("add", "-A");
      repo.git("commit", "-qm", "fee\n\nChange-Gate-Exception: fix-proof: The module is new, so no test can load without it.");
      expect(await repo.check(["--base", "main", "--title", "fix: add the fee"])).toEqual({ kind: "passthrough" });
      expect(repo.readReceipts()).toMatchObject([{ outcome: "undecided", mode: "fix" }]);
    });

    it("still speaks when only a merge of the base came after it", async () => {
      const repo = committed(`guard\n\n${EXCEPTION}`);
      repo.git("switch", "-q", "main");
      repo.write({ "other.txt": "from main\n" });
      repo.git("add", "-A");
      repo.git("commit", "-qm", "main moved on");
      repo.git("switch", "-q", "topic");
      repo.git("merge", "-q", "--no-edit", "main");
      expect(await repo.check(["--base", "main"])).toEqual({ kind: "passthrough" });
    });

    it("covers no failed test, and names a trailer it cannot read", async () => {
      const repo = committed("guard\n\nChange-Gate-Exception: affected-tests: flaky\nChange-Gate-Exception: mutant 3 is fine");
      repo.write({ "ledger.test.mjs": `${ASSERT}export const cases = { debits: () => equal(debit(10, 3), 8) };\n` });
      repo.git("commit", "-qa", "--amend", "--no-edit");
      const result = await repo.check(["--base", "main"]);
      expect(result.kind).toBe("block");
      expect(result).toMatchObject({ message: expect.stringContaining('not a trailer "<step>: <reason>" for a step named once: mutant 3 is fine') });
    });
  });

  it("fails on an unchanged caller the change broke", async () => {
    const repo = typescriptRepository({
      "tsconfig.json": tsconfig({ include: ["src"] }),
      "src/price.ts": "export const price = (amount: number, rate: number): number => amount * rate;\n",
      "src/total.ts": 'import { price } from "./price";\nexport const total = price(10, 2);\n',
    }, { "src/price.ts": "export const price = (amount: number): number => amount;\n" });
    expect(await repo.check()).toMatchObject({ kind: "block", message: expect.stringMatching(/src\/total\.ts:2:\d+ TS2554/) });
    expect(repo.steps()).toMatchObject({ typecheck: "failed", "affected-tests": "not-owed", mutation: "not-owed" });
  }, 60_000);

  const BROKEN = "export const one: string = 1;\n";
  const TYPE_ERROR = { kind: "block", message: expect.stringContaining("TS2322") };

  it("checks the project that compiles the file, not a nearest tsconfig that only references it", async () => {
    const repo = typescriptRepository({
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./lib" }, { path: "./tsconfig.app.json" }] }),
      "lib/tsconfig.json": tsconfig({ compilerOptions: { ...STRICT, composite: true }, include: ["*.ts"] }), "lib/kept.ts": "export const kept = 1;\n",
      "tsconfig.app.json": tsconfig({ compilerOptions: { ...STRICT, composite: true }, include: ["src"] }),
      "src/one.ts": "export const one = 1;\n",
    }, { "src/one.ts": BROKEN });
    expect(await repo.check()).toMatchObject(TYPE_ERROR);
  }, 60_000);

  it("cannot decide on a file its tsconfig leaves out, and finds it in a config further up", async () => {
    const files = { "pkg/tsconfig.json": tsconfig({ include: ["src"] }), "pkg/src/a.ts": "export const a = 1;\n" };
    const alone = typescriptRepository(files, { "pkg/one.ts": BROKEN });
    expect(await alone.check()).toMatchObject({ kind: "error", message: expect.stringContaining("no tsconfig.json compiles pkg/one.ts") });
    const covered = typescriptRepository({ ...files, "tsconfig.json": tsconfig({ include: ["pkg"] }) }, { "pkg/one.ts": BROKEN });
    expect(await covered.check()).toMatchObject(TYPE_ERROR);
  }, 60_000);

  it("compiles the project around a changed tsconfig and around a deleted module", async () => {
    const base = {
      "tsconfig.json": tsconfig({ compilerOptions: { ...STRICT, strict: false }, include: ["src"] }),
      "src/one.ts": "export const one = (n) => n;\n", "src/two.ts": 'export { one } from "./one";\n',
    };
    const stricter = typescriptRepository(base, { "tsconfig.json": tsconfig({ include: ["src"] }) });
    expect(await stricter.check()).toMatchObject({ kind: "block", message: expect.stringContaining("TS7006") });
    const removed = typescriptRepository(base, {});
    rmSync(join(removed.root, "src/one.ts"));
    expect(await removed.check()).toMatchObject({ kind: "block", message: expect.stringContaining("TS2307") });
  }, 60_000);

  it("uses the tsconfig at the runner's cwd for a file no tsconfig sits above", async () => {
    const repo = typescriptRepository({
      ".loom/verification-manifest.json": MANIFEST.replace('"cwd":"."', '"cwd":"engine"'), "engine/runner.mjs": RUNNER,
      "engine/tsconfig.json": tsconfig({ include: ["../tools"] }), "tools/one.ts": "export const one = 1;\n",
    }, { "tools/one.ts": BROKEN });
    expect(await repo.check()).toMatchObject(TYPE_ERROR);
  }, 60_000);

  it("cannot decide for a TypeScript project with no compiler installed", async () => {
    const repo = repository({ "tsconfig.json": tsconfig({ include: ["src"] }) }, { "src/one.ts": BROKEN });
    expect(await repo.check()).toMatchObject({ kind: "error", message: expect.stringContaining("no node_modules/typescript installed") });
  });

  it("fails a deletion that breaks an unchanged test, which no runner could be asked about", async () => {
    const repo = ledger({});
    rmSync(join(repo.root, "ledger.mjs"));
    expect(await repo.check()).toMatchObject({ kind: "block" });
    expect(repo.steps()).toMatchObject({ "affected-tests": "failed" });
  });

  it("proves a fix that moved a module, by putting the old one back and taking the new one away", async () => {
    const old = { "old/ledger.mjs": BUGGY, "ledger.test.mjs": WEAK_TEST.replace("./ledger.mjs", "./old/ledger.mjs") };
    const repo = repository({ ".loom/verification-manifest.json": MANIFEST, "runner.mjs": RUNNER, ...old }, {
      "ledger.mjs": FIXED,
      // Reads whichever module is there, so it loads against the base too.
      "ledger.test.mjs": STRONG_TEST.replace('import { debit } from "./ledger.mjs";', 'const { debit } = await import("./ledger.mjs").catch(() => import("./old/ledger.mjs"));'),
    });
    rmSync(join(repo.root, "old"), { recursive: true });
    await repo.check(["--fix"]);
    expect(repo.steps()).toMatchObject({ "affected-tests": "passed", "fix-proof": "passed" });
  });

  it("cannot decide when the runner fails though every test it reported passed", async () => {
    const repo = ledger({ "ledger.mjs": FIXED, "ledger.test.mjs": STRONG_TEST, "runner.mjs": RUNNER.replace("? 1 : 0", "? 1 : 3") });
    expect(await repo.check()).toMatchObject({ kind: "error", message: expect.stringContaining("exited with code 3") });
    expect(repo.steps()).toMatchObject({ "affected-tests": "undecided", mutation: "undecided" });
  });

  it("reports a step that throws as undecided and still runs the others", async () => {
    const repo = ledger({ "ledger.mjs": FIXED, "ledger.test.mjs": STRONG_TEST });
    const result = await repo.check([], { lint: () => { throw new Error("rules exploded"); } });
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("rules exploded") });
    expect(repo.steps()).toMatchObject({ lint: "undecided", "affected-tests": "passed", mutation: "passed" });
  });

  it("judges against the merge base, not the tip a named ref has moved on to", async () => {
    const repo = ledger({});
    repo.git("switch", "-qc", "topic");
    repo.git("switch", "-q", "main");
    repo.write({ "ledger.test.mjs": `${WEAK_TEST}// main moved on\n` });
    repo.git("commit", "-qam", "later");
    repo.git("switch", "-q", "topic");
    expect(await repo.check(["--base", "main"])).toEqual({ kind: "passthrough" });
    expect(repo.printed.join("")).toContain("nothing differs from");
  });

  it("without --base, prefers origin's main to a local one", async () => {
    const repo = ledger({ "ledger.mjs": FIXED });
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    repo.git("commit", "-qam", "unpushed, on main itself");
    expect(await repo.check()).toMatchObject({ kind: "block" });
  });

  it("keeps a failure a failure, and a pass no pass, when the receipt cannot be written", async () => {
    const repo = ledger({ "ledger.mjs": FIXED });
    const blocked = join(repo.root, "ledger.mjs", "receipts");
    const unwritable = { receiptDirectory: () => blocked };
    expect(await repo.check([], unwritable)).toMatchObject({ kind: "block", message: expect.stringMatching(/guard-removal[^]*Receipt: not written/) });
    repo.write({ "ledger.test.mjs": STRONG_TEST });
    expect(await repo.check([], unwritable)).toMatchObject({ kind: "error", message: expect.stringMatching(/Change Gate: passed[^]*Receipt: not written/) });
  });

  it("writes no receipt for a change edited while the gate ran", async () => {
    const repo = ledger({ "ledger.mjs": FIXED });
    const result = await repo.check([], {
      lint: () => {
        repo.write({ "ledger.mjs": BUGGY });
        return { kind: "passed", detail: "" };
      },
    });
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("edited while the gate ran") });
    expect(() => readdirSync(repo.receipts)).toThrow();
  });

  it("keeps one receipt per run and times every step", async () => {
    const repo = ledger({ "ledger.mjs": FIXED, "ledger.test.mjs": STRONG_TEST });
    let clock = Date.UTC(2026, 11, 21);
    const now = () => (clock += 10);
    await repo.check([], { now });
    await repo.check([], { now });
    const [first, second, ...rest] = repo.readReceipts();
    expect(rest).toEqual([]);
    expect(second?.digest).toBe(first?.digest);
    expect(first?.steps.every(({ durationMs }) => durationMs > 0)).toBe(true);
  });

  it.each([
    [["--base"], "--base needs a ref"],
    [["--title"], "--title needs a text"],
    [["--fast"], "--fast"],
    [["--base", "no-such-ref"], "no-such-ref"],
  ])("refuses %j", async (args, message) => {
    expect(await ledger({}).check(args)).toMatchObject({ kind: "error", message: expect.stringContaining(message) });
  });

  it("refuses a manifest it cannot parse, and a directory outside Git", async () => {
    const repo = ledger({ ".loom/verification-manifest.json": "{" });
    expect(await repo.check()).toMatchObject({ kind: "error", message: expect.stringContaining("verification-manifest.json") });
    const outside = tempDir("loom-change-gate-outside-");
    expect(await repo.check([], { cwd: () => outside })).toMatchObject({ kind: "error", message: expect.stringContaining("no Git repository was found") });
  });
});
