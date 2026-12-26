import { describe, expect, it } from "vitest";
import { printedBy } from "./printed";

describe("printedBy", () => {
  it("returns what ran and every chunk it wrote, accepting each write", async () => {
    expect(await printedBy(async () => [process.stdout.write("a\n"), process.stdout.write("b")])).toEqual({ result: [true, true], printed: "a\nb" });
  });

  it("restores stdout when the operation throws", async () => {
    const before = process.stdout.write;
    await expect(printedBy(async () => { throw new Error("refused"); })).rejects.toThrow("refused");
    expect(process.stdout.write).toBe(before);
  });
});
