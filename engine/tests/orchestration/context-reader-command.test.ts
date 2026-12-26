/** The shell both reader scripts share: the file a command names, and what is printed. */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { refuseRead } from "../../src/core/context-read-refusal";
import { readCommandPacket, readerOutput } from "../../src/orchestration/context-reader-command";
import { CONTEXT_PACKET_BOUNDS } from "../../src/orchestration/stored-context-packets";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { refusal, value } from "../fixtures/parse-result";

const root = canonicalTempDir("loom-reader-command-");
afterAll(() => rmSync(root, { recursive: true, force: true }));
mkdirSync(join(root, "contexts"));
const file = (name: string, text: string) => {
  const path = join(root, "contexts", name);
  writeFileSync(path, text);
  return path;
};

describe("readCommandPacket", () => {
  it("returns the stored record of the packet file", () => {
    const record = { fixedContext: [], variableContext: [] };
    expect(value(readCommandPacket(file("p.json", JSON.stringify(record)), CONTEXT_PACKET_BOUNDS))).toEqual(record);
  });

  it("tells a path that names nothing from a file that is there and cannot be read", () => {
    expect(refusal(readCommandPacket(join(root, "context", "p.json"), CONTEXT_PACKET_BOUNDS)))
      .toEqual({ fault: "command", message: `--packet names nothing: there is no "context" in ${root}` });
    expect(refusal(readCommandPacket(file("torn.json", "{"), CONTEXT_PACKET_BOUNDS)))
      .toMatchObject({ fault: "packet", message: expect.stringContaining("torn.json is unreadable") });
  });
});

describe("readerOutput", () => {
  it("prints what was read on stdout", () => {
    expect(readerOutput("Read", () => ({ ok: true, value: "page" }))).toEqual({ stream: "stdout", text: "page\n", exitCode: 0 });
  });

  it("prints a refusal, or a throw nobody foresaw, on stderr only", () => {
    expect(readerOutput("Read", () => refuseRead("selection", "why")))
      .toMatchObject({ stream: "stderr", text: expect.stringMatching(/^Read failed \(selection\): why\. /), exitCode: 1 });
    expect(readerOutput("Read", () => { throw new RangeError("secret"); }))
      .toMatchObject({ stream: "stderr", text: expect.stringMatching(/^Read failed \(packet\): it could not be read \(RangeError\)\. /), exitCode: 1 });
  });
});
