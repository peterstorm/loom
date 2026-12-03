import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";

const ENGINE = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

/**
 * A branded type is cast to in its minting module and in no other production
 * module (`engine/src`, `pi/`): the cast is the one way to forge the brand, so
 * the minter is the only place it may appear. `minter` is relative to
 * `engine/`. Test fixtures are outside the scan, so a fake stand-in for a
 * scripted port stays possible.
 */
export function expectBrandMintedOnlyBy(brand: string, minter: string): void {
  const minterPath = join(ENGINE, minter);
  // `as X`, or a prefix `<X>value` cast; a generic argument (`Port<X>`) follows an identifier.
  const cast = new RegExp(`\\bas\\s+${brand}\\b|(?<![\\w$])<${brand}>`);
  const sources = [join(ENGINE, "src"), join(ENGINE, "..", "pi")].flatMap((directory) =>
    readdirSync(directory, { recursive: true, encoding: "utf8" })
      .filter((path) => path.endsWith(".ts"))
      .map((path) => join(directory, path)));
  const casting = sources.filter((path) => path !== minterPath && cast.test(readFileSync(path, "utf8")));

  expect(sources).toContain(minterPath);
  expect(cast.test(readFileSync(minterPath, "utf8"))).toBe(true);
  expect(casting.map((path) => relative(ENGINE, path))).toEqual([]);
}
