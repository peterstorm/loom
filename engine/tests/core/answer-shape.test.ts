/** The compact notation an agent reads its answer's shape in, walked from the schema its parser runs. */
import { describe, expect, it } from "vitest";
import { z } from "zod/v4";
import { answerShape, wireForm } from "../../src/core/answer-shape";

const custom = () => z.custom<string>((value) => typeof value === "string");

describe("answerShape", () => {
  it.each([
    ["a string", z.string().min(1), "string"],
    ["a boolean", z.boolean(), "boolean"],
    ["null", z.null(), "null"],
    ["a number", z.number(), "number"],
    ["an unbounded integer", z.number().int(), "integer"],
    ["an integer with both bounds", z.number().int().min(0).max(10), "integer 0..10"],
    ["an integer with one bound", z.number().int().min(1), "integer"],
    ["a literal", z.literal(1), "1"],
    ["an enum", z.enum(["upheld", "refuted"]), '"upheld"|"refuted"'],
    ["a nullable field", z.string().nullable(), "string|null"],
    ["a list", z.array(z.string()).readonly(), "string[]"],
    ["a list of alternatives", z.array(z.enum(["a", "b"])), '("a"|"b")[]'],
    ["a list of nullable entries", z.array(z.string().nullable()), "(string|null)[]"],
    ["alternatives", z.union([z.string(), z.null()]), "string|null"],
    ["a value transformed after it is read", z.string().transform((text) => text.length), "string"],
    ["a value prepared before it is read", z.preprocess((raw) => raw, z.boolean()), "boolean"],
  ])("writes %s", (_label, schema, expected) => {
    expect(answerShape(schema)).toBe(expected);
  });

  it("quotes every key and marks the ones an answer may leave out", () => {
    const schema = z.strictObject({ id: z.string(), note: z.string().optional(), stop: z.boolean().default(false) }).readonly();
    expect(answerShape(schema)).toBe('{"id": string, "note"?: string, "stop"?: boolean}');
  });

  it("writes a custom check by the wire form it was given, through every wrapper and refinement", () => {
    const text = wireForm("string", custom());
    expect(answerShape(z.array(text.nullable()).readonly())).toBe("(string|null)[]");
    expect(answerShape(text.refine((value) => value !== ""))).toBe("string");
    expect(answerShape(text.transform((value) => value.length))).toBe("string");
  });

  it("hands back the schema it names, and leaves its JSON Schema bytes alone", () => {
    const schema = z.string().min(1);
    const before = JSON.stringify(z.toJSONSchema(schema));
    expect(wireForm("string", schema)).toBe(schema);
    expect(JSON.stringify(z.toJSONSchema(schema))).toBe(before);
  });

  it("refuses a field it cannot describe instead of leaving a hole in the request", () => {
    expect(() => answerShape(z.strictObject({ id: custom() }))).toThrow("a custom field has no wire form");
    expect(() => answerShape(z.unknown())).toThrow("a unknown field has no wire form");
  });
});
