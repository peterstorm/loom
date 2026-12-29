/** Which files of a change import each other, and of which files that is unknown (loom#295, ADR-0217). */
import { describe, expect, it } from "vitest";
import { importsAmong, type ChangeFiles, type ImportingFile } from "../../src/core/change-imports";

/** A repository of these texts; null is a file the filesystem refuses. */
const reading = (texts: Readonly<Record<string, string | null>>): ChangeFiles => ({
  holds: (path) => texts[path] !== undefined,
  read: (path): ImportingFile => {
    const text = texts[path];
    if (text === undefined) return { kind: "absent" };
    return text === null
      ? { kind: "unreadable", failure: { detail: `${path} cannot be read: EACCES` } }
      : { kind: "text", text };
  },
});
/** The imports among every file of `texts` but its configs and manifests, each as `from > to`. */
const among = (texts: Readonly<Record<string, string | null>>, paths = Object.keys(texts).filter((path) => !/(?:config|package)\.json$/.test(path))) => {
  const { between, unknown } = importsAmong(paths, reading(texts));
  return { between: between.map(({ from, to }) => `${from} > ${to}`), unknown };
};

describe("importsAmong TypeScript and JavaScript files", () => {
  it("finds imports, re-exports and type-only imports, each pair once", () => {
    expect(among({
      "src/a.ts": 'import { b } from "./b";\nexport { b } from "./b.js";\nimport type { C } from "./c";\nawait import("../lib/d.mjs");\n',
      "src/b.ts": 'export * from "./c";\n',
      "src/c.ts": "export type C = 1;\n",
      "lib/d.mjs": "export {};\n",
    })).toEqual({ between: ["src/a.ts > src/b.ts", "src/a.ts > src/c.ts", "src/a.ts > lib/d.mjs", "src/b.ts > src/c.ts"], unknown: [] });
  });

  it("says what each import takes, joined over every way the file spells the other", () => {
    expect(importsAmong(["src/a.ts", "src/b.ts", "src/c.ts"], reading({
      "src/a.ts": 'import { b } from "./b";\nimport type { B, b as again } from "./b.js";\nimport "./c";\n', "src/b.ts": "", "src/c.ts": "",
    })).between).toEqual([{ from: "src/a.ts", to: "src/b.ts", names: ["b", "B"] }, { from: "src/a.ts", to: "src/c.ts", names: [] }]);
  });

  it("leaves out what is outside the change, and a file's import of itself", () => {
    expect(among({ "a.ts": 'import "./a";\nimport "./unchanged";\nimport "node:fs";\n', "unchanged.ts": "" }, ["a.ts"])).toEqual({ between: [], unknown: [] });
  });

  it("takes the file the repository resolves an import to, not the next one that is in the change", () => {
    const texts = { "a.ts": 'import "./b";\nimport "@/b";\n', "b.ts": "", "b/index.ts": "", "tsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["./*"] } } }' };
    expect(among(texts, ["a.ts", "b/index.ts"])).toEqual({ between: [], unknown: [] });
    expect(among(texts, ["a.ts", "b.ts", "b/index.ts"]).between).toEqual(["a.ts > b.ts"]);
  });

  it("does not know what a relative import names that no file answers to, and blames no manifest for it", () => {
    expect(among({ "package.json": "{", "a.ts": 'import "./gone";\nimport "./b";\n', "b.ts": "" })).toEqual({
      between: ["a.ts > b.ts"], unknown: [{ kind: "not-read", path: "a.ts", why: 'Loom cannot tell what it imports as "./gone"' }],
    });
  });

  it("writes a name it cannot place on one line, whatever the name holds", () => {
    expect(among({ "a.ts": 'import "x\\n## y";\n' }).unknown).toEqual([{ kind: "not-read", path: "a.ts", why: 'Loom cannot tell what it imports as "x\\n## y"' }]);
  });

  it("follows the path aliases of the nearest config", () => {
    expect(among({
      "web/tsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } } // aliases',
      "web/app/page.tsx": 'import { pay } from "@/pay";\n',
      "web/src/pay.ts": "export const pay = 1;\n",
    })).toEqual({ between: ["web/app/page.tsx > web/src/pay.ts"], unknown: [] });
  });

  it.each(["tsconfig.json", "jsconfig.json"])("follows the baseUrl of a %s, and its aliases before that", (config) => {
    expect(among({
      [`web/${config}`]: '{ "compilerOptions": { "baseUrl": "src", "paths": { "@/*": ["*"] } } }',
      "web/app/page.js": 'import "@/pay";\nimport "ledger/book";\n',
      "web/src/pay.js": "",
      "web/src/ledger/book.js": "",
    })).toEqual({ between: ["web/app/page.js > web/src/pay.js", "web/app/page.js > web/src/ledger/book.js"], unknown: [] });
  });

  it("knows an import that names a file the change leaves alone", () => {
    expect(among({
      "tsconfig.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }',
      "a.ts": 'import "@/unchanged";\nimport "src/unreadable";\n', "src/unchanged.ts": "", "src/unreadable.ts": null,
    }, ["a.ts"])).toEqual({ between: [], unknown: [] });
  });

  it("does not know what an import names that is neither in the repository nor from outside it", () => {
    // A solution's tsconfig.json leaves the aliases to the configs it refers to.
    expect(among({
      "tsconfig.json": '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }',
      "package.json": '{ "dependencies": { "react": "19" } }',
      "a.ts": 'import "./b";\nimport "react";\nimport "@/b";\nimport "@/c";\nimport "pay/ledger";\n',
      "b.ts": 'import "@/a";\n',
      "c.ts": 'import "react/jsx-runtime";\n',
    })).toEqual({
      between: ["a.ts > b.ts"],
      unknown: [
        { kind: "not-read", path: "a.ts", why: 'Loom cannot tell what it imports as "@/b" and 2 more names' },
        { kind: "not-read", path: "b.ts", why: 'Loom cannot tell what it imports as "@/a"' },
      ],
    });
    // An alias that matches says where the file would be, and it is not there.
    expect(among({ "tsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }', "a.ts": 'import "@/generated";\n' }).unknown)
      .toEqual([{ kind: "not-read", path: "a.ts", why: 'Loom cannot tell what it imports as "@/generated"' }]);
    expect(among({ "a.ts": 'import "x";\nimport "y";\n' }).unknown).toEqual([{ kind: "not-read", path: "a.ts", why: 'Loom cannot tell what it imports as "x" and 1 more name' }]);
  });

  it("names the package.json that would have told", () => {
    expect(among({ "web/package.json": "{", "package.json": null, "web/a.ts": 'import "react";\n' }).unknown).toEqual([{
      kind: "not-read", path: "web/a.ts",
      why: expect.stringMatching(/^Loom cannot tell what it imports as "react": web\/package\.json does not parse: .+, package\.json cannot be read: EACCES$/),
    }]);
  });

  it("needs no config or manifest where every import is relative", () => {
    expect(among({ "tsconfig.json": "{", "package.json": "{", "a.ts": 'import "./b";\n', "b.ts": "" })).toEqual({ between: ["a.ts > b.ts"], unknown: [] });
  });

  it("keeps the relative imports where the aliases are unknown, and says that the rest is", () => {
    const { between, unknown } = among({
      "tsconfig.json": '{ "extends": "./gone.json" }',
      "a.ts": 'import "./b";\nimport "@/c";\n',
      "b.ts": 'import "./a";\n',
    });
    expect(between).toEqual(["a.ts > b.ts", "b.ts > a.ts"]);
    expect(unknown).toEqual([{ kind: "not-read", path: "a.ts", why: expect.stringMatching(/^its import aliases are unknown: .*gone\.json/) }]);
  });

  it("says which config could not be read", () => {
    expect(among({ "tsconfig.json": null, "a.ts": 'import "@/c";\n' }).unknown)
      .toEqual([{ kind: "not-read", path: "a.ts", why: "its import aliases are unknown: tsconfig.json cannot be read: EACCES" }]);
  });

  it("knows nothing of a file that does not parse, though others may import it", () => {
    expect(among({ "a.ts": 'import "./b";\nconst = ;\n', "b.ts": 'import "./a";\n' })).toEqual({
      between: ["b.ts > a.ts"], unknown: [{ kind: "not-read", path: "a.ts", why: expect.stringMatching(/^it does not parse: 2:7 /) }],
    });
  });
});

describe("importsAmong Java files", () => {
  const main = "app/src/main/java";
  it("finds a class named by an import, by its own package or in full, and none for a class not named", () => {
    expect(among({
      [`${main}/p/Lease.java`]: "package p;\nimport q.Key;\nclass Lease { Key key; Store store; }\n",
      [`${main}/p/Store.java`]: "package p;\nclass Store { r.Clock clock; }\n",
      [`${main}/q/Key.java`]: "package q;\npublic class Key {}\n",
      [`${main}/r/Clock.java`]: "package r;\npublic class Clock {}\n",
      "app/src/test/java/p/LeaseTest.java": "package p;\nclass LeaseTest { Lease lease; }\n",
    })).toEqual({
      between: [
        `${main}/p/Lease.java > ${main}/p/Store.java`, `${main}/p/Lease.java > ${main}/q/Key.java`,
        `${main}/p/Store.java > ${main}/r/Clock.java`, `app/src/test/java/p/LeaseTest.java > ${main}/p/Lease.java`,
      ],
      unknown: [],
    });
  });

  it("says no names: the file is the class", () => {
    const texts = { [`${main}/p/One.java`]: "package p;\nclass One { Two two; }\n", [`${main}/p/Two.java`]: "package p;\nclass Two {}\n" };
    expect(importsAmong(Object.keys(texts), reading(texts)).between).toEqual([{ from: `${main}/p/One.java`, to: `${main}/p/Two.java`, names: [] }]);
  });

  it("does not count a class's use of its own name", () => {
    expect(among({ [`${main}/p/One.java`]: "package p;\nclass One { One next; }\n" })).toEqual({ between: [], unknown: [] });
  });

  it("knows nothing of a file that does not parse", () => {
    expect(among({ [`${main}/p/Bad.java`]: "package p;\nclass Bad {\n", [`${main}/p/Good.java`]: "package p;\nclass Good { Bad bad; }\n" })).toEqual({
      between: [`${main}/p/Good.java > ${main}/p/Bad.java`],
      unknown: [{ kind: "not-read", path: `${main}/p/Bad.java`, why: expect.stringMatching(/^it does not parse: /) }],
    });
  });
});

describe("importsAmong other files", () => {
  it("has no reader for another language, or for Java outside a source root", () => {
    expect(among({ "README.md": "", "a.rs": "use b;", "scripts/Run.java": "class Run {}", "a.d.ts": 'import "./b";', "b.ts": "" })).toEqual({
      between: [], unknown: ["README.md", "a.rs", "scripts/Run.java", "a.d.ts"].map((path) => ({ kind: "no-reader", path })),
    });
  });

  it("reads each file of a mixed change in its own language", () => {
    expect(among({
      "web/a.ts": 'import "./b";\n', "web/b.ts": "",
      "src/main/java/p/A.java": "package p;\nclass A { B b; }\n", "src/main/java/p/B.java": "package p;\nclass B {}\n",
    })).toEqual({ between: ["web/a.ts > web/b.ts", "src/main/java/p/A.java > src/main/java/p/B.java"], unknown: [] });
  });

  it("lets a file it can read name one it cannot", () => {
    expect(among({ "a.ts": 'import rows from "./rows.json";\n', "rows.json": "[]" }).between).toEqual(["a.ts > rows.json"]);
  });

  it("takes a deleted file for one that imports nothing and that nothing imports", () => {
    expect(among({ "a.ts": 'import "./b";\n', "b/index.ts": "" }, ["a.ts", "b.ts", "b/index.ts", "gone.md"])).toEqual({ between: ["a.ts > b/index.ts"], unknown: [] });
  });

  it("reads only files whose imports it knows how to read, and asks of any other whether it is there", () => {
    const files = reading({ "a.ts": 'import "./b.json";\nimport "./unchanged";\n', "b.json": "{}", "README.md": "", "unchanged.ts": "" });
    const read: string[] = [];
    const { between, unknown } = importsAmong(["a.ts", "b.json", "README.md", "gone.ts"], { ...files, read: (path) => { read.push(path); return files.read(path); } });
    expect(between).toEqual([{ from: "a.ts", to: "b.json", names: [] }]);
    expect(unknown).toEqual([{ kind: "no-reader", path: "b.json" }, { kind: "no-reader", path: "README.md" }]);
    expect(read.filter((path) => path !== "package.json")).toEqual(["a.ts"]);
  });

  it("knows nothing of a file that goes before it is read", () => {
    expect(importsAmong(["a.ts"], { holds: () => true, read: () => ({ kind: "absent" }) }).unknown).toEqual([{ kind: "not-read", path: "a.ts", why: "it was removed while Loom read the change" }]);
  });

  it("knows nothing of a file it cannot read", () => {
    expect(among({ "a.ts": null, "b.ts": 'import "./a";\n' })).toEqual({
      between: ["b.ts > a.ts"], unknown: [{ kind: "not-read", path: "a.ts", why: "a.ts cannot be read: EACCES" }],
    });
  });
});
