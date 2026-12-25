import { describe, expect, it } from "vitest";
import { present } from "./parse-result";

describe("present", () => {
  it("is the value, whatever it is, and names what is missing otherwise", () => {
    expect([present("a count", 0), present("a name", ""), present("a record", null)]).toEqual([0, "", null]);
    expect(() => present("the runner", undefined)).toThrow("the runner is missing");
  });
});
