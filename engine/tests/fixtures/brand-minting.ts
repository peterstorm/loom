import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";

const ENGINE = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

/** The production modules (`engine/src`, `pi/`) whose text `pattern` matches, sorted, relative to `engine/`. */
export const productionSourcesMatching = (pattern: RegExp): readonly string[] =>
  [join(ENGINE, "src"), join(ENGINE, "..", "pi")].flatMap((directory) =>
    readdirSync(directory, { recursive: true, encoding: "utf8" })
      .filter((path) => path.endsWith(".ts"))
      .map((path) => join(directory, path)))
    .filter((path) => pattern.test(readFileSync(path, "utf8")))
    .map((path) => relative(ENGINE, path))
    .sort();

/**
 * A branded type is cast to in its minting module and in no other production
 * module (`engine/src`, `pi/`): the cast is the one way to forge the brand, so
 * the minter is the only place it may appear. `minter` is relative to
 * `engine/`. Test fixtures are outside the scan, so a fake stand-in for a
 * scripted port stays possible.
 */
export function expectBrandMintedOnlyBy(brand: string, minter: string): void {
  // `as X`, or a prefix `<X>value` cast; a generic argument (`Port<X>`) follows an identifier.
  const cast = new RegExp(`\\bas\\s+${brand}\\b|(?<![\\w$])<${brand}>`);
  expect(productionSourcesMatching(cast)).toEqual([minter]);
}
