/**
 * The lens index: which attack classes and lens blocks a coverage unit may name.
 *
 *   INV-X1  the index is exactly what the vendored lens documents define;
 *   INV-X2  a reference parses only when the index holds it, in the field that
 *           takes that lens;
 *   INV-X3  a refusal says what to write instead.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseWire } from "../../src/core/security-audit-contract";
import {
  ATTACK_CLASSES,
  LENS_CLASSES,
  baseBlockSchema,
  classifiedRefsSchema,
  companionBlockSchema,
  lensBlockSchema,
} from "../../src/core/security-lens-index";
import { SECURITY_LENSES } from "../../src/core/security-lenses";
import { aRefs } from "./fixtures";

const LENS_DIR = join(__dirname, "../../../references/security-lenses");

/** A class heading: a `## …` section, or a bold entry of the base list, that a
 *  hunter is assigned (`subagent_type`). */
const CLASS_HEADING = /^(?:## (.+?)|\*\*(.+?)\*\*) \(subagent_type: `general`\)/gm;
const slug = (heading: string): string => heading.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const definedClasses = (lens: string): readonly string[] =>
  [...readFileSync(join(LENS_DIR, lens), "utf8").matchAll(CLASS_HEADING)].map((found) => slug(found[1] ?? found[2] ?? ""));

const refusal = (schema: Parameters<typeof parseWire>[0], raw: unknown): string => {
  const parsed = parseWire(schema, raw, "block");
  if (parsed.ok) throw new Error(`${JSON.stringify(raw)} parsed`);
  expect(parsed.error).toHaveLength(1);
  return `${parsed.error[0]!.path}: ${parsed.error[0]!.message}`;
};

const everyBlock = SECURITY_LENSES.flatMap((lens) => LENS_CLASSES[lens].map((section) => ({ lens, block: `${lens}#${section}` })));

describe("INV-X1: the index is the vendored documents'", () => {
  it.each(SECURITY_LENSES)("lists every class %s defines, in its order", (lens) => {
    expect(LENS_CLASSES[lens]).toEqual(definedClasses(lens));
    expect(LENS_CLASSES[lens].length).toBeGreaterThan(0);
  });

  it("names each class once across all lenses, so a class says which lens defines it", () => {
    expect(ATTACK_CLASSES).toEqual(SECURITY_LENSES.flatMap(definedClasses));
    expect(new Set(ATTACK_CLASSES).size).toBe(ATTACK_CLASSES.length);
  });
});

describe("INV-X2: only an indexed reference parses", () => {
  it("takes every block in the one field that takes its lens, and in an exclusion", () => {
    for (const { lens, block } of everyBlock) {
      const base = lens === "ATTACK-CLASSES.md";
      expect(parseWire(lensBlockSchema, block), block).toEqual({ ok: true, value: block });
      expect(parseWire(baseBlockSchema, block).ok, block).toBe(base);
      expect(parseWire(companionBlockSchema, block).ok, block).toBe(!base);
    }
  });

  it("takes every class as a unit's attack class", () => {
    for (const attackClass of ATTACK_CLASSES) {
      const refs = aRefs({ attack_class: attackClass });
      expect(parseWire(classifiedRefsSchema, refs), attackClass).toEqual({ ok: true, value: refs });
    }
  });

  it("refuses any other text, whatever it looks like", () => {
    const known = new Set(everyBlock.map(({ block }) => block));
    const near = fc.constantFrom(...everyBlock).chain(({ block }) =>
      fc.oneof(fc.constant(`${block}s`), fc.constant(block.toUpperCase()), fc.constant(` ${block}`), fc.constant(block.replace("#", "")), fc.constant(`${block}#x`)));
    fc.assert(fc.property(fc.oneof(fc.string(), near, fc.jsonValue()), (raw) => {
      fc.pre(typeof raw !== "string" || !known.has(raw));
      expect(parseWire(lensBlockSchema, raw).ok).toBe(false);
    }));
  });

  it("does not read an inherited object key as a lens", () => {
    expect(parseWire(lensBlockSchema, "constructor#name").ok).toBe(false);
    expect(parseWire(lensBlockSchema, "CLIENT-SIDE.md#length").ok).toBe(false);
  });
});

describe("INV-X3: a refusal says what to write", () => {
  it("lists a known lens's sections when the section is wrong", () => {
    expect(refusal(companionBlockSchema, "SUPPLY-CHAIN-AND-RELEASE.md#dependencies")).toBe(
      'block: SUPPLY-CHAIN-AND-RELEASE.md has no class section "dependencies"; write SUPPLY-CHAIN-AND-RELEASE.md# and one of ' +
      "dependency-and-build-input-attack-classes, ci-and-automation-attack-classes, release-and-update-attack-classes");
  });

  it("lists the lenses the field takes when the lens is wrong, or there is none", () => {
    expect(refusal(baseBlockSchema, "Injection: untrusted input.")).toBe(
      'block: "Injection: untrusted input." names no block; write <lens>#<class-section>, the lens one of ATTACK-CLASSES.md');
    const companion = refusal(companionBlockSchema, "ATTACK-CLASSES.md#injection");
    expect(companion).toContain('"ATTACK-CLASSES.md#injection" names no block');
    expect(companion).toContain("CLIENT-SIDE.md");
    expect(companion.split("the lens one of ")[1]).not.toContain("ATTACK-CLASSES.md");
    expect(refusal(lensBlockSchema, "BROWSER.md#dom").split("the lens one of ")[1]).toBe(SECURITY_LENSES.join(", "));
    expect(refusal(lensBlockSchema, 42)).toContain("42 names no block");
    expect(refusal(lensBlockSchema, undefined)).toBe("block: required");
  });

  it("names the base classes when an attack class is unknown, at the class itself", () => {
    expect(refusal(classifiedRefsSchema, aRefs({ attack_class: "injektion" }))).toBe(
      'block.attack_class: no vendored lens defines the attack class "injektion"; write one of ' +
      `${LENS_CLASSES["ATTACK-CLASSES.md"].join(", ")}, or the class section of a companion lens (the part of its block after #)`);
  });

  it("leaves a malformed tuple to the canonical-reference rule", () => {
    expect(refusal(classifiedRefsSchema, { surface: "s" })).toContain("canonical_refs must hold exactly");
  });
});
