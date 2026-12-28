import { createEditTool, createWriteTool } from "@earendil-works/pi-coding-agent";
import fc from "fast-check";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { piWriteTargetPaths } from "../src/core/harness-tool-call";

const paths = (input: unknown): readonly string[] => {
  const parsed = piWriteTargetPaths(input);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
};

describe("piWriteTargetPaths — all-or-nothing scoped write parsing", () => {
  describe("fails closed with a typed parse error", () => {
    it.each([
      ["null", null],
      ["undefined", undefined],
      ["a string", "src/a.ts"],
      ["a number", 7],
      ["an array", ["src/a.ts"]],
      ["an empty object", {}],
      ["a path that is not a string", { path: 7 }],
      ["an empty path string", { path: "" }],
      ["an empty file_path string", { file_path: "" }],
      ["an edits value that is not an array", { edits: { path: "src/a.ts" } }],
      ["an empty edits array", { edits: [] }],
    ])("rejects %s", (_label, input) => {
      expect(piWriteTargetPaths(input)).toMatchObject({ ok: false, error: expect.any(String) });
    });
  });

  describe("a path Pi would read as another", () => {
    const REWRITTEN = ["@/main/src/a.ts", "@src/a.ts", "~", "~/a.ts", "file:///main/a.ts", "@~/a.ts", "@file:///main/a.ts", "src/a\u00A0b.ts", "src/a\u202Fb.ts"];

    it.each(REWRITTEN)("refuses %s, alone and in a batch", (path) => {
      const reason = { ok: false, error: expect.stringContaining("give a plain relative or absolute path") };
      expect(piWriteTargetPaths({ path })).toMatchObject(reason);
      expect(piWriteTargetPaths({ edits: [{ path: "src/a.ts" }, { path }] })).toMatchObject(reason);
    });

    it.each(["./@types/a.d.ts", "src/@scope/a.ts", "~backup/a.ts", "a~/b.ts", "file:a.ts", "a b.ts", "../a.ts"])("takes %s", (path) => {
      expect(paths({ path })).toEqual([path]);
    });

    it("leaves only paths that Pi's own tools open where Loom looks", async () => {
      const cwd = "/work/tree";
      let opened: string | null = null;
      const open = async (path: string): Promise<void> => { opened = path; };
      const write = createWriteTool(cwd, { operations: { writeFile: open, mkdir: async () => {} } });
      const edit = createEditTool(cwd, { operations: { access: async () => {}, readFile: async () => Buffer.from("x"), writeFile: open } });
      const piece = fc.constantFrom("@", "~", "/", "file://", "/main", "src", "a.ts", "..", ".", " ", "\u00A0", "\u3000", "%20", "é");
      await fc.assert(fc.asyncProperty(fc.array(piece, { minLength: 1, maxLength: 6 }).map((parts) => parts.join("")), async (path) => {
        if (!piWriteTargetPaths({ path }).ok) return;
        await write.execute("call", { path, content: "y" });
        expect(opened).toBe(resolve(cwd, path));
        opened = null;
        await edit.execute("call", { path, edits: [{ oldText: "x", newText: "y" }] });
        expect(opened).toBe(resolve(cwd, path));
      }), { numRuns: 500 });
    });
  });

  describe("single-target shapes", () => {
    it.each([
      ["path", { path: "src/a.ts" }],
      ["file_path", { file_path: "src/a.ts" }],
      ["filePath", { filePath: "src/a.ts" }],
    ])("reads %s", (_label, input) => {
      expect(paths(input)).toEqual(["src/a.ts"]);
    });

    it("preserves direct-path precedence when more than one spelling is present", () => {
      expect(paths({ path: "src/a.ts", file_path: "src/b.ts" })).toEqual(["src/a.ts"]);
    });
  });

  describe("multi_edit entries", () => {
    it("returns every distinct parsed target in order", () => {
      expect(paths({
        edits: [
          { path: "src/a.ts", old: "x", new: "y" },
          { file_path: "src/b.ts" },
          { filePath: "src/c.ts" },
          { path: "src/a.ts" },
        ],
      })).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
    });

    it("blocks the whole batch when any sibling is malformed", () => {
      const parsed = piWriteTargetPaths({
        edits: [{ path: "src/a.ts" }, { path: 7 }, { file_path: "../../etc/passwd" }],
      });
      expect(parsed).toEqual({
        ok: false,
        error: "write input.edits[1] must name one non-empty path, file_path, or filePath target",
      });
      expect(parsed).not.toHaveProperty("value");
    });

    it("returns every valid target so an out-of-scope sibling cannot hide", () => {
      expect(paths({ edits: [{ path: "src/a.ts" }, { file_path: "../../etc/passwd" }] }))
        .toEqual(["src/a.ts", "../../etc/passwd"]);
    });

    it("uses a direct path for the standard one-file multi-edit shape", () => {
      expect(paths({ path: "src/a.ts", edits: [{ oldText: "x", newText: "y" }] }))
        .toEqual(["src/a.ts"]);
    });

    it("a present target key commits the input to its own target, even when it holds null", () => {
      expect(piWriteTargetPaths({ path: null, edits: [{ path: "src/a.ts" }] })).toEqual({
        ok: false,
        error: "write input must name one non-empty path, file_path, or filePath target",
      });
    });

    it("a null target key defers to a later key that names the path", () => {
      expect(paths({ path: null, file_path: "src/b.ts", edits: [{ path: "src/a.ts" }] })).toEqual(["src/b.ts"]);
    });
  });
});
