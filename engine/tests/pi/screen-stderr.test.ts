/** What is written to stderr while Pi draws its screen (ADR-0231). */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendToLog, keepStderrOffScreen } from "../../../pi/screen-stderr";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

type Write = NodeJS.WriteStream["write"];

function screen(options: Readonly<{ keep?: (text: string) => void }> = {}) {
  const onTerminal: string[] = [];
  const kept: string[] = [];
  const lost: string[] = [];
  let isDrawing = true;
  let told = 0;
  const stream = { write: ((text: string) => { onTerminal.push(text); return true; }) as Write };
  const giveBack = keepStderrOffScreen({
    stream,
    isDrawing: () => isDrawing,
    keep: options.keep ?? ((text) => { kept.push(text); }),
    kept: () => { told += 1; },
    lost: (text, why) => { lost.push(`${text}: ${why}`); },
  });
  return { stream, giveBack, onTerminal, kept, lost, told: () => told, draws: (now: boolean) => { isDrawing = now; } };
}

describe("stderr while Pi draws", () => {
  it("is kept, not written over the screen, and the operator is told", () => {
    const pi = screen();
    expect(pi.stream.write("a line\n")).toBe(true);
    expect(pi.stream.write(new TextEncoder().encode("bytes ✓\n"))).toBe(true);
    expect(pi.kept).toEqual(["a line\n", "bytes ✓\n"]);
    expect(pi.onTerminal).toEqual([]);
    expect(pi.told()).toBe(2);
  });

  it("reaches the terminal when Pi does not draw, as after a crash", () => {
    const pi = screen();
    pi.draws(false);
    pi.stream.write("pi exiting due to uncaughtException\n");
    expect(pi.onTerminal).toEqual(["pi exiting due to uncaughtException\n"]);
    expect([pi.kept, pi.told()]).toEqual([[], 0]);
  });

  it("calls back whoever waits for the write, however the callback is given", async () => {
    const pi = screen();
    await new Promise<unknown>((done) => pi.stream.write("a", done));
    await new Promise<unknown>((done) => pi.stream.write("b", "utf8", done));
    expect(pi.kept).toEqual(["a", "b"]);
  });

  it("is told on the screen when it cannot be kept, with the reason", () => {
    const pi = screen({ keep: () => { throw new Error("disk full"); } });
    expect(pi.stream.write("a line")).toBe(true);
    expect(pi.lost).toEqual([expect.stringMatching(/^a line: .*disk full/)]);
    expect([pi.onTerminal, pi.told()]).toEqual([[], 0]);
  });

  it("is given back at the end, unless somebody took it since", () => {
    const pi = screen();
    pi.giveBack();
    pi.stream.write("after");
    expect(pi.onTerminal).toEqual(["after"]);

    const other = screen();
    const theirs: Write = () => true;
    other.stream.write = theirs;
    other.giveBack();
    expect(other.stream.write).toBe(theirs);
  });
});

describe("the log", () => {
  let dir: string;
  beforeEach(() => { dir = canonicalTempDir("loom-screen-stderr-test-"); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("is made where it is missing, for this user alone, and grows", () => {
    const path = join(dir, "agent", "loom-stderr.log");
    appendToLog(path, "one\n");
    appendToLog(path, "two\n");
    expect(readFileSync(path, "utf8")).toBe("one\ntwo\n");
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("starts again once it is large, and keeps the one before", () => {
    const path = join(dir, "loom-stderr.log");
    appendToLog(path, "123", 4);
    appendToLog(path, "45", 4);
    expect(existsSync(`${path}.old`)).toBe(false);
    appendToLog(path, "6", 4);
    expect([readFileSync(`${path}.old`, "utf8"), readFileSync(path, "utf8")]).toEqual(["12345", "6"]);
  });

  it("throws when it cannot be written, so that the line is told instead", () => {
    const path = join(dir, "loom-stderr.log");
    mkdirSync(path);
    expect(() => appendToLog(path, "x")).toThrow();
  });
});
