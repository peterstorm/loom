/** What is written to stderr while Pi draws its screen (ADR-0231). */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendToLog, createScreenStderr, keepStderrOffScreen, type OffScreen, type ScreenStderrPorts } from "../../../pi/screen-stderr";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

type Write = NodeJS.WriteStream["write"];

/** A terminal that keeps what reaches it, with every argument. */
function terminal(isTTY = true) {
  const reached: unknown[][] = [];
  const stream = { isTTY, write: ((...args: unknown[]) => { reached.push(args); return true; }) as Write };
  return { stream, reached, texts: () => reached.map(([text]) => text) };
}

function screen(ports: Partial<Pick<ScreenStderrPorts, "keep" | "tell">> = {}, isTTY = true) {
  const { stream, reached, texts } = terminal(isTTY);
  const kept: string[] = [];
  const told: OffScreen[] = [];
  let isDrawing = true;
  const giveBack = keepStderrOffScreen({
    stream,
    isDrawing: () => isDrawing,
    keep: (text) => { kept.push(text); },
    tell: (became) => { told.push(became); },
    ...ports,
  });
  return { stream, giveBack, reached, texts, kept, told, draws: (now: boolean) => { isDrawing = now; } };
}
const fails = (why: string) => () => { throw new Error(why); };

describe("stderr while Pi draws", () => {
  it("is kept, not written over the screen, and the operator is told", () => {
    const pi = screen();
    expect(pi.stream.write("a line\n")).toBe(true);
    expect(pi.stream.write(new TextEncoder().encode("bytes ✓\n"))).toBe(true);
    expect(pi.kept).toEqual(["a line\n", "bytes ✓\n"]);
    expect(pi.told).toEqual([{ kind: "kept" }, { kind: "kept" }]);
    expect(pi.reached).toEqual([]);
  });

  it("reaches the terminal as it was written when Pi does not draw, as after a crash", () => {
    const pi = screen();
    pi.draws(false);
    const done = (): void => {};
    expect(pi.stream.write("pi exiting\n", "utf8", done)).toBe(true);
    expect(pi.reached).toEqual([["pi exiting\n", "utf8", done]]);
    expect([pi.kept, pi.told]).toEqual([[], []]);
  });

  it("goes where the operator sent it when that is not the terminal", () => {
    const pi = screen({}, false);
    pi.stream.write("a line");
    expect([pi.texts(), pi.kept]).toEqual([["a line"], []]);
  });

  it("calls back whoever waits for the write, however the callback is given", async () => {
    const pi = screen();
    await new Promise<unknown>((done) => pi.stream.write("a", done));
    await new Promise<unknown>((done) => pi.stream.write("b", "utf8", done));
    expect(pi.kept).toEqual(["a", "b"]);
  });

  it("is told on the screen when it cannot be kept, with the reason", () => {
    const pi = screen({ keep: fails("disk full") });
    expect(pi.stream.write("a line")).toBe(true);
    expect(pi.told).toEqual([{ kind: "lost", text: "a line", why: expect.stringContaining("disk full") }]);
    expect(pi.reached).toEqual([]);
  });

  it("reaches the terminal, and throws nothing at who writes, when the operator cannot be told", () => {
    const pi = screen({ tell: fails("no screen") });
    expect(pi.stream.write("a line")).toBe(true);
    expect([pi.kept, pi.texts()]).toEqual([["a line"], ["a line"]]);
  });

  it("is given back at the end, also to somebody who took it since and still counts on it", () => {
    const pi = screen();
    pi.giveBack();
    pi.stream.write("after");
    expect(pi.texts()).toEqual(["after"]);

    const other = screen();
    const ours = other.stream.write;
    const theirs: Write = (text: string | Uint8Array) => ours(text);
    other.stream.write = theirs;
    other.giveBack();
    expect(other.stream.write).toBe(theirs);
    other.stream.write("through");
    expect([other.texts(), other.kept]).toEqual([["through"], []]);
  });
});

describe("the log", () => {
  let dir: string;
  beforeEach(() => { dir = canonicalTempDir("loom-screen-stderr-test-"); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("is made where it is missing, and grows", () => {
    const path = join(dir, "agent", "loom-stderr.log");
    appendToLog(path, "one\n");
    appendToLog(path, "two\n");
    expect(readFileSync(path, "utf8")).toBe("one\ntwo\n");
  });

  it.skipIf(process.platform === "win32")("is for this user alone", () => {
    const path = join(dir, "loom-stderr.log");
    appendToLog(path, "one\n");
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

describe("the guard of a session", () => {
  let dir: string;
  beforeEach(() => { dir = canonicalTempDir("loom-screen-stderr-test-"); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const ui = () => {
    const said: string[] = [];
    return {
      said,
      setStatus: (_key: string, text: string | undefined) => { said.push(`status ${text}`); },
      notify: (text: string, type?: string) => { said.push(`${type} ${text}`); },
    };
  };

  it("keeps lines while the terminal is in raw mode, and names the log", () => {
    const path = join(dir, "log");
    const { stream: stderr, texts } = terminal();
    const stdin = { isRaw: true };
    const pi = ui();
    const guard = createScreenStderr(path, { stderr, stdin });
    guard.start(pi);
    stderr.write("one\n");
    stdin.isRaw = false;
    stderr.write("two\n");
    expect([readFileSync(path, "utf8"), texts(), pi.said]).toEqual(["one\n", ["two\n"], [`status loom log: ${path}`]]);
  });

  it("is one at a time: a second start ends the first, and one end gives everything back", () => {
    const { stream: stderr } = terminal();
    const original = stderr.write;
    const [first, second] = [ui(), ui()];
    const guard = createScreenStderr(join(dir, "log"), { stderr, stdin: { isRaw: true } });
    guard.start(first);
    guard.start(second);
    stderr.write("one\n");
    expect([first.said.length, second.said.length]).toEqual([0, 1]);
    guard.end();
    expect(stderr.write).toBe(original);
  });

  it("shows a line that the log does not take", () => {
    mkdirSync(join(dir, "log"));
    const { stream: stderr } = terminal();
    const pi = ui();
    createScreenStderr(join(dir, "log"), { stderr, stdin: { isRaw: true } }).start(pi);
    stderr.write("a line\n");
    expect(pi.said).toEqual([expect.stringMatching(/^warning a line\n\(not in .*log: /)]);
  });
});
