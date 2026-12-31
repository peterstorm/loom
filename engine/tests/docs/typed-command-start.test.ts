/**
 * Every Loom command the documentation gives for another repository starts bun in
 * `/` (ADR-0230): what a person or an Agent copies from it must not run that
 * repository's bunfig.toml. A command with a relative script is one for Loom's own
 * checkout, and cannot start there. ADRs and plans are records. The headers and
 * messages of the sources give commands too.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ROOT_START } from "../../src/core/bun-root-start";
import { LOOM_PACKAGE_ROOT } from "../../src/utils/loom-package-root";

const documents = execFileSync("git", ["ls-files", "*.md", "engine/src/*.ts", "scripts"], { cwd: LOOM_PACKAGE_ROOT, encoding: "utf8" }).trim().split("\n")
  .filter((path) => !/^(?:\.claude|docs\/adr|engine\/tests)\//.test(path));

/** `bun`, its options, and a script of a package named by a path before it. */
const OF_A_PACKAGE = /\bbun ((?:--\S+ )*)["']?(?!engine\/|scripts\/|src\/)[^\s`]+\/(?:engine\/src|scripts)\/[\w-]+\.ts/g;

it("starts bun in / wherever it names the package", () => {
  const found = documents.flatMap((path) =>
    [...readFileSync(join(LOOM_PACKAGE_ROOT, path), "utf8").matchAll(OF_A_PACKAGE)].map(([command, options]) => ({ path, command, options })));
  expect(found.length).toBeGreaterThan(150);
  expect(found.filter(({ options }) => options !== `${ROOT_START} `)).toEqual([]);
});
