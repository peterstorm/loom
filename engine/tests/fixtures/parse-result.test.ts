import { describe, expect, it } from "vitest";
import { narrowed, present } from "./parse-result";

describe("narrowed", () => {
  it("is the candidate itself when it is the arm asked for, and names the arm otherwise", () => {
    const arm: { kind: "a"; only: 1 } | { kind: "b" } = { kind: "a", only: 1 };
    const isA = (candidate: { kind: "a"; only: 1 } | { kind: "b" }) => candidate.kind === "a";
    expect(narrowed("an a", arm, isA)).toBe(arm);
    expect(() => narrowed("an a", { kind: "b" }, isA)).toThrow("expected an a");
  });
});

describe("present", () => {
  it("is the value, whatever it is, and names what is missing otherwise", () => {
    expect([present("a count", 0), present("a name", ""), present("a record", null)]).toEqual([0, "", null]);
    expect(() => present("the runner", undefined)).toThrow("the runner is missing");
  });
});
