/** Where a path of a Git tree leads once its symlinks are followed (loom#295). */
import { describe, expect, it } from "vitest";
import { followLinks } from "../../src/core/tree-links";

const following = (links: Readonly<Record<string, string>>) => (path: string) => followLinks(path, (at) => links[at] ?? null);
const to = (path: string) => ({ kind: "path", path });

describe("followLinks", () => {
  it("leaves a path without links as it is", () => {
    expect(following({ other: "x" })("a/b.ts")).toEqual(to("a/b.ts"));
  });

  it("reads a target from the directory its link is in, and follows links that lead to links", () => {
    const at = following({ "web/tsconfig.json": "../base/tsconfig.json", "base/tsconfig.json": "./shared//real.json" });
    expect(at("web/tsconfig.json")).toEqual(to("base/shared/real.json"));
  });

  it("follows a linked directory on the way, and goes up from where that leads", () => {
    const at = following({ web: "apps/web", "up.ts": "web/../a.ts" });
    expect(at("web/src/a.ts")).toEqual(to("apps/web/src/a.ts"));
    expect(at("up.ts")).toEqual(to("apps/a.ts"));
  });

  it("says when a link leaves the tree", () => {
    const at = following({ "a/up": "../../x", absolute: "/etc/hosts" });
    expect(at("a/up")).toEqual({ kind: "outside" });
    expect(at("absolute")).toEqual({ kind: "outside" });
  });

  it("follows forty links and no more, so a circle ends", () => {
    const chain = (length: number) => Object.fromEntries(Array.from({ length }, (_, index) => [`l${index}`, `l${index + 1}`]));
    expect(following(chain(40))("l0")).toEqual(to("l40"));
    expect(following(chain(41))("l0")).toEqual({ kind: "loop" });
    expect(following({ a: "b", b: "a" })("a")).toEqual({ kind: "loop" });
  });
});
