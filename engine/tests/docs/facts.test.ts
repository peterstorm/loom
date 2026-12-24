import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { escapeRegExp } from "../../src/core/shell-command-head";

// Derived-and-verified doc facts: every volatile count docs/feature-guard-map.md
// states is derived here from the tree at test time, so a change that moves a
// number breaks this test instead of waiting for the next human audit.
// The sizes nearly every change moves (source and test files, their lines) are
// stated as "about" and hold within a tenth: written exactly, any two open
// changes conflicted in the same lines of the map.
// Counts use the newline convention (wc -l) so the stamped figures stay
// comparable with the earlier recorded verdicts.

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

function walk(relDir: string): string[] {
  const out: string[] = [];
  const step = (absDir: string): void => {
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      const abs = join(absDir, entry.name);
      if (entry.isDirectory()) step(abs);
      else out.push(abs);
    }
  };
  step(join(repoRoot, relDir));
  return out.map((abs) => posix.relative(repoRoot, abs).split("\\").join("/"));
}

const lineCount = (repoPath: string): number =>
  (readFileSync(join(repoRoot, repoPath), "utf8").match(/\n/g) ?? []).length;

const sumLines = (paths: readonly string[]): number => paths.reduce((n, f) => n + lineCount(f), 0);

const srcFiles = walk("engine/src").filter((f) => f.endsWith(".ts"));
const srcLines = sumLines(srcFiles);

const testTs = walk("engine/tests").filter((f) => f.endsWith(".ts"));
const testTsLines = sumLines(testTs);
const engineTestFiles = testTs.filter((f) => f.endsWith(".test.ts"));
const calProbes = [...walk("calibration"), ...walk("probes")].filter((f) => /\.test\.(ts|mjs)$/.test(f));
const executed = engineTestFiles.length + calProbes.length;

/** The directories of `engine/tests/` whose test files §7 counts. */
const suiteDirectories = ["core", "handlers", "pi", "linter", "orchestration", "utils", "machine", "acceptance", "security"];
const testFilesIn = (dir: string): number => walk(join("engine/tests", dir)).filter((f) => f.endsWith(".test.ts")).length;

const docsMd = walk("docs").filter((f) => f.endsWith(".md"));
const adrCount = docsMd.filter((f) => f.startsWith("docs/adr/ADR-")).length;
const commandsMd = walk("commands").filter((f) => f.endsWith(".md"));
const waveModules = readdirSync(join(repoRoot, "engine/src/core")).filter((f) => f.startsWith("wave-"));
const extLines = lineCount("pi/extension.ts");
const rulesLines = readdirSync(join(repoRoot, "rules"))
  .filter((f) => f.endsWith(".md"))
  .reduce((n, f) => n + lineCount(posix.join("rules", f)), 0);

const guardMap = readFileSync(join(repoRoot, "docs/feature-guard-map.md"), "utf8");
const guardMapRows = guardMap.split("\n");
const layoutRow = (label: string): string => {
  const line = guardMapRows.find((l) => l.startsWith(`| \`${label}/\` |`));
  expect(line, `layout row for ${label}`).toBeDefined();
  return line as string;
};

/** The number each `#` of `phrase` stands for in `text`, where the phrase stands once. */
function stated(text: string, phrase: string): readonly number[] {
  const pattern = phrase.split("#").map(escapeRegExp).join("(\\d+)");
  const found = [...text.matchAll(new RegExp(pattern, "g"))];
  expect(found, phrase).toHaveLength(1);
  return found.flatMap((match) => match.slice(1).map(Number));
}

const isAbout = (said: number, actual: number): boolean => Math.abs(said - actual) <= actual / 10;

/** `text` states each actual size, in the order of the `#` in `phrase`, to within a tenth. */
function expectAbout(text: string, phrase: string, actual: readonly number[]): void {
  const said = stated(text, phrase);
  expect(said).toHaveLength(actual.length);
  const off = said.flatMap((number, index) => (isAbout(number, actual[index] ?? Number.NaN) ? [] : [`${number} for ${actual[index]}`]));
  expect(off, phrase).toEqual([]);
}

describe("a size stated as about", () => {
  it("holds within a tenth, and not beyond", () => {
    expect([90, 100, 110].map((said) => isAbout(said, 100))).toEqual([true, true, true]);
    expect([89, 111, Number.NaN].map((said) => isAbout(said, 100))).toEqual([false, false, false]);
  });

  it("is read from its phrase, which stands in the text once", () => {
    expect(stated("about 12 files (a+b), 3k lines", "about # files (a+b), #k lines")).toEqual([12, 3]);
    expect(() => stated("about 1 file, about 2 file", "about # file")).toThrow();
    expect(() => stated("no size", "about # file")).toThrow();
  });

  it("is refused when any one number is off, each held to its own actual size", () => {
    const check = (...actual: readonly number[]) => () => expectAbout("about 12 files, 3k lines", "about # files, #k lines", actual);
    expect(check(12, 3)).not.toThrow();
    expect(check(12, 5)).toThrow();
    expect(check(3, 12)).toThrow();
    expect(check(12)).toThrow();
  });
});

describe("feature-guard-map derived facts", () => {
  it("the §2 layout table's size cells match the tree", () => {
    expect(layoutRow("agents")).toContain(`| ${walk("agents").filter((f) => f.endsWith(".md")).length} files |`);
    expect(layoutRow("skills")).toContain(`| ${walk("skills").length} files |`);
    expect(layoutRow("commands")).toContain(`| ${commandsMd.length} files |`);
    expect(layoutRow("rules")).toContain(`| ${rulesLines} lines |`);
    expect(layoutRow("references")).toContain(`| ${walk("references").length} files |`);
    expect(layoutRow("lint-rules")).toContain(`| ${walk("lint-rules").length} files |`);
    expect(layoutRow("machines")).toContain(`| ${walk("machines").length} files |`);
    expect(layoutRow("hooks")).toContain(`| ${walk("hooks").length} files |`);
    expect(layoutRow("probes")).toContain(`| ${walk("probes").length} files |`);
    expect(layoutRow("scripts")).toContain(`| ${readdirSync(join(repoRoot, "scripts")).length} files |`);
    expect(layoutRow("calibration")).toContain(`| ${walk("calibration").length} files |`);
    expect(layoutRow("artifacts/tests")).toContain(
      `| ${readdirSync(join(repoRoot, "artifacts/tests")).filter((f) => f.endsWith(".sh")).length} scripts |`,
    );
    expect(layoutRow("docs")).toContain(`${docsMd.length} docs incl. **${adrCount} ADRs**`);
  });

  it("the engine row is about the tree's size", () => {
    expectAbout(layoutRow("engine"), "about # src files / #k lines TS", [srcFiles.length, srcLines / 1000]);
    expectAbout(layoutRow("engine"), "about # TS files / #k lines", [testTs.length, testTsLines / 1000]);
  });

  it("the pi row is about the tree's size", () => {
    const piFiles = walk("pi").filter((f) => f.endsWith(".ts"));
    expectAbout(layoutRow("pi"), "about # modules / #k lines", [piFiles.length, sumLines(piFiles) / 1000]);
  });

  it("§7's suite inventory is about the tree's, and exact for what rarely changes", () => {
    const flattened = guardMap.split("\n").map((l) => l.trim()).join(" ");
    expectAbout(flattened, "About # executed test files** (#k lines of TS under `engine/tests/`, fixtures and helpers included)", [executed, testTsLines / 1000]);
    expectAbout(flattened, `by directory, about: ${suiteDirectories.map((dir) => `${dir} #`).join(", ")}`, suiteDirectories.map(testFilesIn));
    expect(flattened).toContain(`and ${calProbes.length} under \`calibration/\` and \`probes/\``);
  });

  it("§9 and the catalog cite the derived ADR and wave-module counts", () => {
    expect(guardMap).toContain(`the ADR index table (${adrCount} ADRs)`);
    expect(guardMap).toContain(`wave-* (${waveModules.length} modules)`);
  });

  it("Appendix C says about how long extension.ts is", () => {
    expectAbout(guardMap, "extension.ts (registration shell, about # ln)", [extLines]);
  });
});
