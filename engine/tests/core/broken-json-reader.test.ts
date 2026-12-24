/** How the reader of a broken answer keeps its objects apart (loom#433). What it reads of a whole answer is in rejected-attempt-findings.test.ts. */
import { describe, expect, it } from "vitest";
import { looseObjects } from "../../src/core/broken-json-reader";

/** The objects of `text`; the first holds what stands outside every other. */
const read = (text: string) => looseObjects(text).map((object) => Object.fromEntries(object));

describe("looseObjects", () => {
  it("keeps an escaped quote in its string, even one a key or a colon follows", () => {
    expect(read(String.raw`{"claim":"say \": then","line":1}`)).toEqual([{}, { claim: 'say ": then', line: 1 }]);
  });

  it("reads a string cut off by the end as a value, whatever the text begins with", () => {
    expect(read(':{"claim":"cut off')).toEqual([{}, { claim: "cut off" }]);
  });

  it("gives a value without a key to no object", () => {
    expect(read('{"a":1, 2, "loose"}')).toEqual([{}, { a: 1 }]);
    expect(read('{"a":{"b":1} 5}')).toEqual([{}, {}, { b: 1 }]);
  });

  it("starts another object at a repeated key, and closes both with one bracket", () => {
    expect(read('[{"a":1,"b":1 "a":2},"c":3]')).toEqual([{ c: 3 }, { a: 1, b: 1 }, { a: 2 }]);
  });

  it("keeps a nested object's members, and those after it, where they belong", () => {
    expect(read('{"a":1,"b":{"a":2},"c":3}')).toEqual([{}, { a: 1, c: 3 }, { a: 2 }]);
  });

  it("reads numbers, booleans and null as themselves", () => {
    expect(read('{"n":-1.5e2,"yes":true,"no":false,"none":null}')).toEqual([{}, { n: -150, yes: true, no: false, none: null }]);
  });

  it.each([["whitespace after a quote", `{"a":"b"${" ".repeat(160_000)}x`], ["digits", `{"a":${"1".repeat(160_000)}`]])("reads a long run of %s in time that follows its length", (_run, text) => {
    // Quadratic time takes several seconds here, and minutes for an answer of the greatest size.
    const started = performance.now();
    looseObjects(text);
    expect(performance.now() - started).toBeLessThan(1_500);
  });
});
