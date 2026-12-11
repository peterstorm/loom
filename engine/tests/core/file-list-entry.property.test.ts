/**
 * The file-list entry rule (ADR-0142): a `file_list` entry is a repository
 * path, or it is a glob, a directory or malformed, and the parser says which.
 * A plain path is admitted unchanged; any glob syntax or a trailing `/` makes
 * it no path; a framework route parameter stays a literal path.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  describeNotARepositoryPath,
  fileListEntryRefusal,
  notPathEntries,
  observableEntries,
  parseFileListEntry,
  patternEntries,
  patternShapeOf,
  renderNotPathEntry,
  unobservableGlobOf,
  type GlobShape,
} from "../../src/core/file-list-entry";
import { parseReviewPath } from "../../src/core/review-path";

/** A plain path segment: letters, digits, `-`, `_` and `.`, never `.` or `..` alone. */
const segment = fc.stringMatching(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,11}$/);
const plainPath = fc.array(segment, { minLength: 1, maxLength: 5 }).map((segments) => segments.join("/"));

/** A Next.js, SvelteKit or Astro route parameter segment. */
const routeSegment = fc.oneof(
  fc.stringMatching(/^[a-z][a-zA-Z]{0,7}$/).map((name) => `[${name}]`),
  fc.stringMatching(/^[a-z][a-z]{1,5}-[a-z]{2,5}$/).map((name) => `[${name}]`),
  fc.stringMatching(/^[a-z][a-zA-Z]{0,7}$/).map((name) => `[...${name}]`),
  fc.stringMatching(/^[a-z][a-zA-Z]{0,7}$/).map((name) => `[[...${name}]]`),
  fc.stringMatching(/^[a-z][a-zA-Z]{0,7}$/).map((name) => `[${name}=integer]`),
);

/** A plain path with one glob construct spliced into a segment, and the shape it is. */
const globbed: fc.Arbitrary<Readonly<{ entry: string; shape: GlobShape }>> = fc.tuple(
  fc.array(segment, { minLength: 1, maxLength: 4 }),
  fc.nat(),
  fc.constantFrom<Readonly<{ text: string; shape: GlobShape }>>(
    { text: "*", shape: "star" },
    { text: "**", shape: "star" },
    { text: "?", shape: "question" },
    { text: "{a,b}", shape: "brace" },
    { text: "{garmin-x,instagram-y,learning}", shape: "brace" },
    { text: "{1..3}", shape: "brace" },
    { text: "[abc]", shape: "bracket-class" },
    { text: "[!a]", shape: "bracket-class" },
    { text: "[^a]", shape: "bracket-class" },
    { text: "[0-9]", shape: "bracket-class" },
    { text: "[a-z]", shape: "bracket-class" },
  ),
).map(([segments, at, { text, shape }]) => {
  const index = at % segments.length;
  const spliced = segments.map((value, position) => (position === index ? `${value}${text}` : value));
  return { entry: spliced.join("/"), shape };
});

describe("parseFileListEntry (ADR-0142)", () => {
  it("property: a plain repository path is admitted unchanged", () => {
    fc.assert(fc.property(plainPath, (path) => {
      expect(parseFileListEntry(path)).toEqual({ ok: true, value: path });
    }));
  });

  it("property: a path with route-parameter segments is admitted unchanged", () => {
    fc.assert(fc.property(plainPath, routeSegment, plainPath, (before, route, after) => {
      const path = `${before}/${route}/${after}`;
      expect(parseFileListEntry(path)).toEqual({ ok: true, value: path });
    }));
  });

  it("property: any glob construct makes the entry a glob of that shape", () => {
    fc.assert(fc.property(globbed, ({ entry, shape }) => {
      const parsed = parseFileListEntry(entry);
      expect(parsed.ok).toBe(false);
      if (parsed.ok) return;
      expect(parsed.error.kind).toBe("glob");
      if (parsed.error.kind === "glob") expect(parsed.error.shapes).toContain(shape);
    }));
  });

  it("property: a trailing slash makes any entry a directory", () => {
    fc.assert(fc.property(fc.oneof(plainPath, globbed.map(({ entry }) => entry)), (path) => {
      expect(parseFileListEntry(`${path}/`)).toEqual({ ok: false, error: { kind: "directory" } });
    }));
  });

  it("property: admission refines parseReviewPath, and an admitted entry holds no glob metacharacter", () => {
    fc.assert(fc.property(fc.oneof(fc.string(), plainPath, globbed.map(({ entry }) => entry)), (raw) => {
      const parsed = parseFileListEntry(raw);
      if (!parsed.ok) return;
      expect(parseReviewPath(raw).ok).toBe(true);
      expect(raw).not.toMatch(/[*?]/);
      expect(raw).not.toMatch(/\{[^{}]*(?:,|\.\.)[^{}]*\}/);
    }));
  });

  it("property: idempotent: an admitted value parses to itself", () => {
    fc.assert(fc.property(fc.oneof(fc.string(), plainPath), (raw) => {
      const once = parseFileListEntry(raw);
      if (once.ok) expect(parseFileListEntry(once.value)).toEqual(once);
    }));
  });

  it("property: total: any value parses or is refused with a reason, never throws", () => {
    fc.assert(fc.property(fc.anything(), (raw) => {
      const parsed = parseFileListEntry(raw);
      if (!parsed.ok) expect(describeNotARepositoryPath(parsed.error).length).toBeGreaterThan(0);
    }));
  });

  it("property: on a stored entry (one parseReviewPath admits) the authoring rule's lexical half agrees with the parser", () => {
    fc.assert(fc.property(fc.oneof(fc.string(), plainPath, globbed.map(({ entry }) => entry)), (raw) => {
      if (!parseReviewPath(raw).ok) return;
      const parsed = parseFileListEntry(raw);
      expect(parsed.ok ? null : parsed.error).toEqual(patternShapeOf(raw));
    }));
  });

  it("property: an entry the readers never observe is one the parser refuses as a glob with a brace, star or question shape", () => {
    fc.assert(fc.property(fc.oneof(fc.string(), plainPath, globbed.map(({ entry }) => entry)), (raw) => {
      const glob = unobservableGlobOf(raw);
      const parsed = parseFileListEntry(raw);
      if (glob !== null && parseReviewPath(raw).ok) expect(parsed).toEqual({ ok: false, error: glob });
      if (parsed.ok) expect(glob).toBeNull();
      const shape = patternShapeOf(raw);
      const unobservable = shape?.kind === "glob" && shape.shapes.some((s) => s !== "bracket-class");
      expect(glob !== null).toBe(unobservable);
    }));
  });

  it("property: observableEntries and notPathEntries partition a file list, in order", () => {
    fc.assert(fc.property(fc.array(fc.oneof(plainPath, globbed.map(({ entry }) => entry))), (fileList) => {
      const observed = observableEntries(fileList);
      const notPaths = notPathEntries([{ id: "T1", file_list: fileList }]).map(({ entry }) => entry);
      expect(observed.length + notPaths.length).toBe(fileList.length);
      expect(observed).toEqual(fileList.filter((entry) => !notPaths.includes(entry)));
    }));
  });

  it("observes a bracket class or a directory an older graph stored, as it always was; authoring still refuses both", () => {
    const fileList = ["calibration/run/x[1]", "src/infra/backends/", "scripts/*", "src/a.ts"];
    expect(observableEntries(fileList)).toEqual(["calibration/run/x[1]", "src/infra/backends/", "src/a.ts"]);
    expect(notPathEntries([{ id: "T9", file_list: fileList }])).toEqual([
      { taskId: "T9", entry: "scripts/*", reason: { kind: "glob", shapes: ["star"] } },
    ]);
    expect(patternEntries([{ id: "T9", file_list: fileList }]).map(({ entry, reason }) => [entry, reason.kind])).toEqual([
      ["calibration/run/x[1]", "glob"],
      ["src/infra/backends/", "directory"],
      ["scripts/*", "glob"],
    ]);
  });

  it("refuses the live run's entries, each naming its shapes", () => {
    const shapesOf = (entry: string): readonly GlobShape[] | string => {
      const parsed = parseFileListEntry(entry);
      return parsed.ok ? "admitted" : parsed.error.kind === "glob" ? parsed.error.shapes : parsed.error.kind;
    };
    expect(shapesOf("src/core/{garmin-*,instagram-*,learning-*}.ts")).toEqual(["brace", "star"]);
    expect(shapesOf("src/core/__fixtures__/{instagram,learning}.ts")).toEqual(["brace"]);
    expect(shapesOf("src/infra/{agent-backends/,apify-*,notebooklm-*}")).toEqual(["brace", "star"]);
    expect(shapesOf("src/orchestration/{garmin.ts,__fixtures__/research.ts}")).toEqual(["brace"]);
    expect(shapesOf("scripts/*")).toEqual(["star"]);
    expect(shapesOf("src/file[abc].ts")).toEqual(["bracket-class"]);
    expect(shapesOf("src/infra/agent-backends/")).toBe("directory");
  });

  it("keeps literal spellings neither bash nor minimatch expands", () => {
    for (const path of [
      "{{cookiecutter.project_slug}}/setup.py",
      "src/{single}.ts",
      "src/a{b.ts",
      "src/a]b.ts",
      "app/[locale]/[...slug]/page.tsx",
      "pages/[[...slug]].tsx",
      "src/routes/[slug=integer]/+page.svelte",
      "app/[post-id]/page.tsx",
      "src/routes/[from]-[to]/+page.svelte",
    ]) {
      expect(parseFileListEntry(path), path).toEqual({ ok: true, value: path });
    }
  });

  it("refuses a malformed entry with parseReviewPath's reason", () => {
    expect(parseFileListEntry("../escape.ts")).toEqual({
      ok: false,
      error: { kind: "malformed", errors: ["entry must be canonical and must not contain traversal segments"] },
    });
  });

  it("renders the refusal and the non-blocking status line", () => {
    const parsed = parseFileListEntry("scripts/*");
    if (parsed.ok) throw new Error("expected a refusal");
    expect(fileListEntryRefusal("T3", "scripts/*", parsed.error)).toBe(
      "Task T3: file_list entry 'scripts/*' is not a repository path (a glob: star); list each file it names as its own file_list entry",
    );
    const shape = unobservableGlobOf("scripts/*");
    if (shape === null) throw new Error("expected an unobservable glob");
    expect(renderNotPathEntry({ taskId: "T9", entry: "scripts/*", reason: shape })).toBe(
      "T9 scripts/*: not a repository path (a glob: star), not observed",
    );
  });
});
