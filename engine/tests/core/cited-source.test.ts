import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { citedFiles, unseenCitation } from "../../src/core/cited-source";

const among = (...paths: readonly string[]) => (path: string): boolean => paths.includes(path);

describe("the files a packet section cites", () => {
  it("are every `file` in it, each once, however deep", () => {
    const section = { findings: [{ id: "a", file: "src/b.ts", line: 3 }, { id: "b", file: null }, { evidence: [{ file: "src/a.ts" }, { file: "src/b.ts" }] }] };
    expect(citedFiles(JSON.stringify(section))).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("are none in text that is not JSON, and reading them never throws", () => {
    expect(citedFiles("file: src/a.ts")).toEqual([]);
    fc.assert(fc.property(fc.oneof(fc.string(), fc.json()), (text) => { citedFiles(text); }));
  });

  it("are found whatever stands around them", () => {
    fc.assert(fc.property(fc.jsonValue(), fc.stringMatching(/^[a-z]{1,8}\.ts$/), (around, file) => {
      expect(citedFiles(JSON.stringify([around, { deep: [{ file }] }]))).toContain(file);
    }));
  });
});

describe("whether a worker sees what it must judge", () => {
  it("does when every cited file that is there is shown to it, also beside one that is gone", () => {
    expect(unseenCitation(["a.ts", "deleted.ts"], { inRepository: among("a.ts"), shown: among("a.ts") })).toBeNull();
    expect(unseenCitation([], { inRepository: among(), shown: among() })).toBeNull();
  });

  it("does not when one is kept from it", () => {
    expect(unseenCitation(["a.ts", "AGENTS.md"], { inRepository: among("a.ts", "AGENTS.md"), shown: among("a.ts") })).toContain("AGENTS.md, which this worker is not shown");
  });

  it("does not when none is there: this is another repository", () => {
    expect(unseenCitation(["a.ts", "b.ts"], { inRepository: among(), shown: among() })).toContain("a.ts, which is not in this repository");
  });
});
