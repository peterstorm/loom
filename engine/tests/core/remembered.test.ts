/** An answer kept per key, whatever it is. */
import { describe, expect, it } from "vitest";
import { remembered } from "../../src/core/remembered";

describe("remembered", () => {
  it("asks once per key, also when the answer is undefined", () => {
    const asked: string[] = [];
    const answer = remembered((key) => { asked.push(key); return key === "none" ? undefined : key.length; });
    expect([answer("ab"), answer("none"), answer("ab"), answer("none"), answer("abc")]).toEqual([2, undefined, 2, undefined, 3]);
    expect(asked).toEqual(["ab", "none", "abc"]);
  });
});
