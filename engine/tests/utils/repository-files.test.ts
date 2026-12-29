/**
 * The one observation of the repository (loom#349): one listing, each file read
 * at most once, over a real directory inside and outside Git, with one
 * fail-closed policy for a file that cannot be read.
 */

import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { NOTHING_NEEDED, NOTHING_SEEN, type RepositoryQuestion, type RepositoryView } from "../../src/core/repository-view";
import {
  isWalkSkippedDirectory,
  MAX_SCANNED_FILE_BYTES,
  observeRepository,
  WALK_SKIPPED_DIRECTORIES,
  type RepositoryAnswer,
  type RepositoryDisk,
  type RepositoryFile,
} from "../../src/utils/repository-files";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

let dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs) {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
  dirs = [];
});

function tree(files: Readonly<Record<string, string | Buffer>>, git: boolean): string {
  const root = canonicalTempDir("loom-repository-files-");
  dirs.push(root);
  if (git) execFileSync("git", ["init", "--quiet"], { cwd: root });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** A question that needs these files and answers with the view it was given. */
const needing = (reads: (path: string) => boolean, presence: readonly string[] = []): RepositoryQuestion<RepositoryView> =>
  ({ need: { kind: "files", reads, presence }, answer: (view) => view });
const isSource = (path: string): boolean => path.endsWith(".ts");
const SOURCES = needing(isSource);

const textsOf = (seen: RepositoryAnswer<RepositoryView>): Readonly<Record<string, string>> | string =>
  (seen.ok ? Object.fromEntries(seen.value.texts) : seen.error);

const FILES = { "src/a.ts": "a\n", "src/b.ts": "b\n", "docs/notes.md": "notes\n" };

describe("observeRepository", () => {
  it.each([true, false])("lists every file, reads those the need names, and says which asked paths exist (git: %s)", (git) => {
    const root = tree({ ...FILES, "node_modules/pkg/index.ts": "p\n" }, git);
    if (git) writeFileSync(join(root, ".git/info/exclude"), "node_modules/\n");

    const seen = observeRepository(root, needing(isSource, ["src/a.ts", "docs/notes.md", "node_modules/pkg/index.ts", "src/new.ts", "docs/new.md"]));

    expect(seen.ok && [...seen.value.files].sort()).toEqual(["docs/notes.md", "src/a.ts", "src/b.ts"]);
    expect(textsOf(seen)).toEqual({ "src/a.ts": "a\n", "src/b.ts": "b\n" });
    expect(seen.ok && [...seen.value.present]).toEqual(["src/a.ts", "docs/notes.md", "node_modules/pkg/index.ts"]);
  });

  it("does not look at the repository when nothing is needed", () => {
    expect(observeRepository("/nonexistent-root", { need: NOTHING_NEEDED, answer: (view) => view })).toEqual({ ok: true, value: NOTHING_SEEN });
  });

  it("holds no text for a binary file, whatever its size, and says it exists", () => {
    const image = Buffer.concat([Buffer.from([0x89, 0x50, 0x00]), Buffer.alloc(MAX_SCANNED_FILE_BYTES + 1, 1)]);
    const seen = observeRepository(tree({ ...FILES, "src/logo.ts": image }, true), needing(isSource, ["src/logo.ts"]));
    expect(textsOf(seen)).toEqual({ "src/a.ts": "a\n", "src/b.ts": "b\n" });
    expect(seen.ok && [...seen.value.present]).toEqual(["src/logo.ts"]);
  });

  it("holds no text for a file Git lists that is gone from the working tree, and says it does not exist", () => {
    const root = tree(FILES, true);
    execFileSync("git", ["add", "src"], { cwd: root });
    unlinkSync(join(root, "src/b.ts"));
    const seen = observeRepository(root, needing(isSource, ["src/a.ts", "src/b.ts"]));
    expect(textsOf(seen)).toEqual({ "src/a.ts": "a\n" });
    expect(seen.ok && [...seen.value.present]).toEqual(["src/a.ts"]);
  });

  it("reads a text of exactly the bound, and refuses one byte more", () => {
    const largest = "x".repeat(MAX_SCANNED_FILE_BYTES);
    expect(textsOf(observeRepository(tree({ "src/a.ts": largest }, true), SOURCES))).toEqual({ "src/a.ts": largest });
    expect(observeRepository(tree({ "src/a.ts": `${largest}x` }, true), SOURCES))
      .toEqual({ ok: false, error: "file src/a.ts is larger than 4194304 bytes and cannot be scanned" });
  });

  it.skipIf(process.getuid?.() === 0)("refuses a file it cannot read, and does not mind one it does not need", () => {
    const root = tree(FILES, true);
    chmodSync(join(root, "src/b.ts"), 0o000);
    expect(observeRepository(root, SOURCES)).toMatchObject({ ok: false, error: expect.stringMatching(/^cannot read file src\/b\.ts: EACCES/u) });
    expect(textsOf(observeRepository(root, needing((path) => path === "src/a.ts")))).toEqual({ "src/a.ts": "a\n" });
  });

  it.skipIf(process.getuid?.() === 0)("refuses a directory it cannot walk outside Git", () => {
    const root = tree({ ...FILES, "locked/a.ts": "" }, false);
    chmodSync(join(root, "locked"), 0o000);
    const seen = observeRepository(root, SOURCES);
    chmodSync(join(root, "locked"), 0o700);
    expect(seen).toMatchObject({ ok: false, error: expect.stringContaining(`cannot walk ${root}`) });
  });

  it("refuses a root it cannot list at all", () => {
    expect(observeRepository(join(tree({}, false), "missing"), SOURCES)).toMatchObject({ ok: false });
  });

  it.each([true, false])("reads a symlink through its target inside the repository (git: %s)", (git) => {
    const root = tree({ ...FILES, "shared/pin.txt": "pin\n" }, git);
    symlinkSync("../shared/pin.txt", join(root, "src/linked.ts"));
    expect(textsOf(observeRepository(root, SOURCES))).toEqual({ "src/a.ts": "a\n", "src/b.ts": "b\n", "src/linked.ts": "pin\n" });
  });

  it.each([true, false])("refuses a symlink whose target leaves the repository (git: %s)", (git) => {
    const outside = tree({ "pin.ts": "pin\n" }, false);
    const root = tree(FILES, git);
    symlinkSync(join(outside, "pin.ts"), join(root, "src/escape.ts"));
    expect(observeRepository(root, SOURCES)).toEqual({
      ok: false,
      error: `file src/escape.ts is a symlink to ${join(outside, "pin.ts")}, outside the repository; it cannot be scanned, so what it references is unknown`,
    });
  });

  it.each([true, false])("refuses a dangling symlink (git: %s)", (git) => {
    const root = tree(FILES, git);
    symlinkSync("missing-target.ts", join(root, "src/dangling.ts"));
    expect(observeRepository(root, SOURCES)).toMatchObject({
      ok: false,
      error: expect.stringContaining("file src/dangling.ts is a symlink whose target cannot be resolved"),
    });
  });

  it.each([true, false])("refuses a symlink whose target is a FIFO, without waiting on it (git: %s)", (git) => {
    const root = tree(FILES, git);
    execFileSync("mkfifo", [join(root, "pipe")]);
    symlinkSync("../pipe", join(root, "src/piped.ts"));
    expect(observeRepository(root, SOURCES)).toEqual({
      ok: false,
      error: "file src/piped.ts is not a regular file (a FIFO); it cannot be scanned, so what it references is unknown",
    });
  });

  // Git lists no special file, so only the walk outside Git can meet one.
  it("refuses a path that is not a regular file outside Git", () => {
    const root = tree(FILES, false);
    execFileSync("mkfifo", [join(root, "src/pipe.ts")]);
    expect(observeRepository(root, SOURCES)).toEqual({
      ok: false,
      error: "file src/pipe.ts is not a regular file (a FIFO); it cannot be scanned, so what it references is unknown",
    });
  });

  // A socket cannot be opened, so it is told from a file before the read.
  it("says what a socket is instead of failing to open it", () => {
    const root = tree(FILES, false);
    // Made from inside its directory: Node cuts a socket path of more than about 100 bytes, which a temporary directory
    // on macOS exceeds, and says nothing.
    execFileSync(process.execPath, ["-e", `require("node:net").createServer().listen("s.ts", () => process.exit())`], { cwd: join(root, "src") });
    expect(observeRepository(root, SOURCES)).toEqual({
      ok: false,
      error: "file src/s.ts is not a regular file (a socket); it cannot be scanned, so what it references is unknown",
    });
  });
});

describe("what one observation asks the disk", () => {
  /** A disk that answers from `files`, recording each question; `after` runs once each has been answered. */
  function recordingDisk(files: Map<string, RepositoryFile>, listed: readonly string[], after: () => void = () => {}) {
    const asked: string[] = [];
    const answering = <T,>(question: string, answer: T): T => {
      asked.push(question);
      after();
      return answer;
    };
    const disk: RepositoryDisk = {
      list: () => answering("list", { ok: true, files: listed }),
      read: (_, path) => answering(`read ${path}`, { ok: true, file: files.get(path) ?? { kind: "gone" } }),
      exists: (_, path) => answering(`exists ${path}`, files.has(path)),
    };
    return { disk, asked };
  }
  const text = (content: string): RepositoryFile => ({ kind: "text", text: content });

  it("lists once and looks at each path once, even one Git lists for each side of a conflict", () => {
    const { disk, asked } = recordingDisk(new Map([["src/a.ts", text("a")], ["out/gen.md", text("g")]]), ["src/a.ts", "src/a.ts", "src/b.ts", "docs/notes.md"]);
    const seen = observeRepository("/repo", needing(isSource, ["src/a.ts", "src/b.ts", "out/gen.md"]), disk);
    expect(asked).toEqual(["list", "read src/a.ts", "read src/b.ts", "exists out/gen.md"]);
    expect(seen).toEqual({ ok: true, value: {
      files: ["src/a.ts", "src/b.ts", "docs/notes.md"], texts: new Map([["src/a.ts", "a"]]), present: new Set(["src/a.ts", "out/gen.md"]),
    } });
  });

  it("keeps what a read found when the file changes afterwards", () => {
    const files = new Map([["src/a.ts", text("a")]]);
    const { disk, asked } = recordingDisk(files, ["src/a.ts", "src/b.ts"], () => {
      if (asked.length === 3) {
        files.delete("src/a.ts");
        files.set("src/b.ts", text("b"));
      }
    });
    const seen = observeRepository("/repo", needing(isSource, ["src/a.ts", "src/b.ts"]), disk);
    expect(textsOf(seen)).toEqual({ "src/a.ts": "a" });
    expect(seen.ok && [...seen.value.present]).toEqual(["src/a.ts"]);
  });

  it("stops at the first file it cannot read", () => {
    const { disk } = recordingDisk(new Map(), ["src/a.ts", "src/b.ts"]);
    const failing: RepositoryDisk = { ...disk, read: (_, path) => ({ ok: false, error: `cannot read ${path}` }) };
    expect(observeRepository("/repo", SOURCES, failing)).toEqual({ ok: false, error: "cannot read src/a.ts" });
  });
});

describe("the walk outside Git", () => {
  it("skips exactly the documented directories: dot-directories and node_modules, target, build, dist", () => {
    expect(WALK_SKIPPED_DIRECTORIES).toEqual(["node_modules", "target", "build", "dist"]);
    for (const name of [...WALK_SKIPPED_DIRECTORIES, ".git", ".cache", ".venv"]) expect(isWalkSkippedDirectory(name)).toBe(true);
    for (const name of ["src", "tests", "builds", "vendor", "out", "dist-tools"]) expect(isWalkSkippedDirectory(name)).toBe(false);
  });

  it("reads a file in every directory that is not skipped, and none in a skipped one", () => {
    const root = tree({
      "vendor/a.ts": "",
      "builds/b.ts": "",
      ...Object.fromEntries([...WALK_SKIPPED_DIRECTORIES, ".hidden"].map((dir) => [`${dir}/skipped.ts`, ""])),
    }, false);
    expect(textsOf(observeRepository(root, SOURCES))).toEqual({ "vendor/a.ts": "", "builds/b.ts": "" });
  });
});
