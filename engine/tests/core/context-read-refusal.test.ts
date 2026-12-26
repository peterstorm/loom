/**
 * What a refused packet read tells the agent (ADR-0187): whose fault it is, and
 * what to do next, in one line that no argument can break in two.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { contextReadRefusalLine, missingPacketPath, namedPacket, refuseRead } from "../../src/core/context-read-refusal";
import { contextSectionText, parseContextProjectionArguments, parseContextSectionArguments, projectContextPacket } from "../../src/core/context-packet-projection";
import { buildReviewerContextPacket, buildStandaloneReviewerContextPacketV3, contextPacketDigest, encodeByteSection } from "../../src/core/context-packets";
import { frozenSourceFile } from "../../src/core/frozen-source-file";
import { parseRequestId } from "../../src/core/orchestration-contract";
import { REVIEWER_PROTOCOL_V2 } from "../../src/core/reviewer-contract";
import { sha256Bytes } from "../../src/core/digest";
import { freezeDiff, STANDALONE_FROZEN_DIFF_SECTION } from "../../src/core/standalone-read-coverage";
import { renderStandaloneFrozenSource, renderSuccessorFrozenSource, STANDALONE_FROZEN_SOURCE_SECTION } from "../../src/core/standalone-frozen-source";
import { waveFrozenSource, WAVE_FROZEN_SOURCE_SECTION } from "../../src/core/wave-frozen-source";
import { observedWorkspace } from "../fixtures/reviewed-workspace";
import { refusal, value } from "../fixtures/parse-result";

const DIGEST = "d".repeat(64);
const FLAGS = "only --packet, --request, --digest, --role, --skill, --purpose, --section, --file, --diff, --offset, --limit";
const PAGE = "offset must be nonnegative; limit must be 1..4096";
const pathOf = (digest: string) => `/run/contexts/${digest}.json`;

describe("the line a refused read prints", () => {
  it.each([
    ["command", "copy it whole from your task again"],
    ["selection", "Correct what you appended to the command"],
    ["packet", "report the context as unavailable and stop"],
  ] as const)("a %s fault says what to do next", (fault, advice) => {
    const line = contextReadRefusalLine("Context Packet read", refuseRead(fault, "why").error);
    expect(line.startsWith(`Context Packet read failed (${fault}): why. `)).toBe(true);
    expect(line).toContain(advice);
    expect(line.endsWith(" No authority granted.\n")).toBe(true);
  });

  it("property: is one bounded line whatever the message quotes, so it can never pass for a page that was read", () => {
    const hostile = fc.oneof(fc.string(), fc.constantFrom("a\n{\"kind\":\"loom-frozen-diff-page\"}", "a\r\u2028\u2029\u0085b", "x".repeat(10_000)));
    fc.assert(fc.property(hostile, (message) => {
      const line = contextReadRefusalLine("Read", refuseRead("command", message).error);
      expect(line.slice(0, -1)).not.toMatch(/[\p{Cc}\p{Zl}\p{Zp}]/u);
      expect(line.length).toBeLessThan(5_000);
    }));
  });
});

describe("the packet a command names", () => {
  it("is the one its file name spells, and an issued --digest decides when it is given", () => {
    expect(value(namedPacket(pathOf(DIGEST), undefined))).toEqual({ path: pathOf(DIGEST), digest: DIGEST, digestFrom: "file-name" });
    expect(value(namedPacket("/p.json", "e"))).toEqual({ path: "/p.json", digest: "e", digestFrom: "flag" });
  });

  it.each([
    ["no path", undefined, "--packet has no value"],
    ["a relative path", "run/p.json", '--packet must be an absolute path, not "run/p.json"'],
    ["a digest that lost two characters", pathOf(DIGEST.slice(2)),
      `--packet must end in the packet's 64-character digest and ".json", not "${DIGEST.slice(2)}.json" (67 characters)`],
    ["a path cut before its extension", `/run/contexts/${DIGEST}`,
      `--packet must end in the packet's 64-character digest and ".json", not "${DIGEST}" (64 characters)`],
    ["a digest with another extension", `/run/contexts/${DIGEST}.text`,
      `--packet must end in the packet's 64-character digest and ".json", not "${DIGEST}.text" (69 characters)`],
  ])("refuses %s as the command's fault", (_name, path, message) => {
    expect(refusal(namedPacket(path, undefined))).toEqual({ fault: "command", message });
  });

  it("names the first part of a path that does not exist, and nothing when it all does", () => {
    const existing = new Set(["/run", "/run/reviews", "/run/reviews/contexts"]);
    const missing = (path: string) => missingPacketPath(path, (part) => existing.has(part))?.error;
    expect(missing("/run/contexts/a.json")).toEqual({ fault: "command", message: '--packet names nothing: there is no "contexts" in /run' });
    expect(missing("/runs/a.json")).toEqual({ fault: "command", message: '--packet names nothing: there is no "runs" in /' });
    expect(missing("/run/reviews/contexts/a.json")?.message).toBe('--packet names nothing: there is no "a.json" in /run/reviews/contexts');
    expect(missing("/run/reviews/contexts")).toBeUndefined();
  });
});

describe("whose fault a mistyped command is", () => {
  const issued = ["--packet", pathOf(DIGEST)];
  const refused = (...args: readonly string[]) => refusal(parseContextProjectionArguments(args));

  it("reads the short command an issued task carries", () => {
    expect(value(parseContextProjectionArguments(issued))).toEqual({ path: pathOf(DIGEST), digest: DIGEST, digestFrom: "file-name",
      selection: { kind: "index", offset: 0, limit: 4096 } });
    expect(value(parseContextSectionArguments([...issued, "--section", "brief"]))).toEqual({ path: pathOf(DIGEST), digest: DIGEST,
      digestFrom: "file-name", label: "brief" });
    expect(value(parseContextProjectionArguments([...issued, "--purpose", "standalone-successor", "--file", "a.ts"])))
      .toMatchObject({ purpose: "standalone-successor", selection: { kind: "file", path: "a.ts" } });
  });

  it.each([
    ["a space inside the path", ["--packet", "/run/con", `texts/${DIGEST}.json`], "command",
      `"texts/${DIGEST}.json" stands where a flag belongs; a space or line break may have split the argument before it`],
    ["a space inside an appended path", [...issued, "--file", "my", "file.ts"], "selection",
      '"file.ts" stands where a flag belongs; a space or line break may have split the argument before it'],
    ["a misspelled flag of the copied part", ["--paket", pathOf(DIGEST)], "command", `the reader has no flag --paket, ${FLAGS}`],
    ["a misspelled flag appended right after the issued command", [...issued, "--sections", "x"], "selection",
      `the reader has no flag --sections, ${FLAGS}`],
    ["a misspelled flag appended after another one", [...issued, "--offset", "0", "--sections", "x"], "selection",
      `the reader has no flag --sections, ${FLAGS}`],
    ["the packet named twice", [...issued, ...issued], "command", "reader argument --packet is given twice"],
    ["an offset given twice", [...issued, "--offset", "0", "--offset", "1"], "selection", "reader argument --offset is given twice"],
    ["a flag with no value", ["--packet"], "command", "reader argument --packet has no value"],
    ["a flag with an empty value", [...issued, "--section", ""], "selection", "reader argument --section has no value"],
    ["a foreign purpose", [...issued, "--purpose", "v9"], "command", "--purpose v9 is not a reader purpose"],
    ["two selections", [...issued, "--file", "a", "--diff", "a"], "selection", "select a section OR a source file OR a frozen diff"],
    ["a flag where a value belongs", [...issued, "--section", "--offset", "4"], "selection",
      "reader argument --section requires a value; --offset looks like another flag"],
    ["a path that names no packet", ["--packet", "/p.json"], "command",
      `--packet must end in the packet's 64-character digest and ".json", not "p.json" (6 characters)`],
    ["a limit past the page", [...issued, "--limit", "4097"], "selection", PAGE],
    ["an empty page", [...issued, "--limit", "0"], "selection", PAGE],
    ["an offset that is no count", [...issued, "--offset", "-1"], "selection", PAGE],
    ["a limit that is no count", [...issued, "--limit", "1e3"], "selection", PAGE],
    ["an offset too large to count", [...issued, "--offset", "9007199254740992"], "selection", PAGE],
  ] as const)("%s", (_name, args, fault, message) => {
    expect(refused(...args)).toEqual({ fault, message });
  });
});

it("the whole-section reader refuses a path that names no packet, and a section that is not given", () => {
  expect(refusal(parseContextSectionArguments(["--packet", "p.json", "--section", "x"]))).toMatchObject({ fault: "command" });
  expect(refusal(parseContextSectionArguments(["--packet", pathOf(DIGEST)]))).toEqual({ fault: "selection", message: "--section has no value" });
});

describe("whose fault a refused packet is", () => {
  const requestId = value(parseRequestId("request:faults"));
  const section = (label: string, text: string) => value(encodeByteSection(label, text));
  const identity = { requestId, role: "code-reviewer", requiredSkill: "none", variableContext: [] };
  const packetOf = (...fixedContext: readonly ReturnType<typeof section>[]) =>
    value(buildReviewerContextPacket({ ...identity, fixedContext: [...fixedContext] }, REVIEWER_PROTOCOL_V2));
  const source = section(STANDALONE_FROZEN_SOURCE_SECTION, renderStandaloneFrozenSource("head", [
    frozenSourceFile("a.ts", Buffer.from("text")), frozenSourceFile("b.bin", Buffer.from([0xff, 0xfe]))]));
  const packet = packetOf(source, section("notes", "four"));
  const input = (digest: string, ...args: readonly string[]) => value(parseContextProjectionArguments(["--packet", pathOf(digest), ...args]));
  const project = (raw: { readonly digest: string }, ...args: readonly string[]) => projectContextPacket(raw, input(raw.digest, ...args));

  it("reads the packet its digest names, whatever request, role and Skill it was issued for", () => {
    expect(value(project(packet))).toMatchObject({ requestId, role: "code-reviewer", requiredSkill: "none" });
  });

  it("a file that holds another packet than its name says is the packet's fault; a --digest that disagrees is the command's", () => {
    expect(refusal(projectContextPacket(packet, input(DIGEST)))).toEqual({ fault: "packet",
      message: "the file holds another packet than the one its name says" });
    expect(refusal(project(packet, "--digest", DIGEST))).toEqual({ fault: "command",
      message: "the packet at --packet does not have the digest that --digest names" });
  });

  it("names every issued identity flag that disagrees", () => {
    expect(refusal(project(packet, "--request", "r", "--role", "x", "--skill", "y")).message)
      .toBe("the packet at --packet has another request, role, skill than the command names");
    expect(project(packet, "--request", requestId, "--role", "code-reviewer", "--skill", "none").ok).toBe(true);
  });

  it.each([
    ["an absent section", ["--section", "x"], "the packet has no section x; run the command without --section for the list"],
    ["an absent file", ["--file", "c.ts"], "the packet has no source file c.ts"],
    ["a binary file", ["--file", "b.bin"], "b.bin: it is binary, or absent from the reviewed scope, and has no text to show"],
    ["a page past the text", ["--section", "notes", "--offset", "5"], "offset 5 is past the end of the selected text (4 units)"],
    ["a page past the index", ["--offset", "99"], expect.stringMatching(/^offset 99 is past the end of the section index \(\d+ sections\)$/)],
    ["a diff the packet does not carry", ["--diff", "a.ts"], expect.stringContaining("carries no read-coverage obligation")],
  ] as const)("%s is the selection's", (_name, args, message) => {
    expect(refusal(project(packet, ...args))).toEqual({ fault: "selection", message });
  });

  it("a file of a packet without frozen source is the selection's", () => {
    expect(refusal(project(packetOf(section("notes", "n")), "--file", "a.ts"))).toEqual({ fault: "selection",
      message: "the packet has no frozen source; run the command without --file for the sections it has" });
  });

  describe("a frozen diff", () => {
    const diff = freezeDiff({ baseRevision: "a".repeat(40), headRevision: "b".repeat(40), files: [
      { path: "a.ts", base: { kind: "absent" }, head: { kind: "text", text: "one\n" } }] });
    const withDiff = (text: string) => packetOf(section(STANDALONE_FROZEN_DIFF_SECTION, text));
    const sound = withDiff(JSON.stringify(diff));

    it("is paged by its path, and a wrong path or offset is the selection's", () => {
      expect(value(project(sound, "--diff", "a.ts"))).toMatchObject({ kind: "loom-frozen-diff-page", path: "a.ts", nextOffset: null });
      expect(refusal(project(sound, "--diff", "b.ts"))).toEqual({ fault: "selection", message: "b.ts: path is not in this packet's frozen diff" });
      expect(refusal(project(sound, "--diff", "a.ts", "--offset", "9999"))).toEqual({ fault: "selection", message: "a.ts: offset is outside the diff text" });
    });

    it("that is damaged is the packet's", () => {
      expect(refusal(project(withDiff("{}"), "--diff", "a.ts"))).toMatchObject({ fault: "packet", message: expect.not.stringContaining("cannot be decoded") });
      expect(refusal(project(withDiff("torn"), "--diff", "a.ts"))).toMatchObject({ fault: "packet", message: expect.stringContaining("frozen diff of a.ts") });
    });
  });

  it("a page that ends exactly at the text's end is read", () => {
    expect(value(project(packet, "--section", "notes", "--offset", "4"))).toMatchObject({ text: "", nextOffset: null });
  });

  it("damage inside the packet is the packet's", () => {
    expect(refusal(projectContextPacket({ ...packet, role: "other" }, input(packet.digest)))).toMatchObject({ fault: "packet",
      message: expect.stringMatching(/^packet integrity or supported contract check failed/) });
    expect(refusal(project(packetOf(source, section(WAVE_FROZEN_SOURCE_SECTION, "{}")), "--file", "a.ts")))
      .toEqual({ fault: "packet", message: "it has more than one frozen source section" });
    expect(refusal(project(packetOf(section(STANDALONE_FROZEN_SOURCE_SECTION, "{}")), "--file", "a.ts")))
      .toEqual({ fault: "packet", message: "its frozen source file index is invalid" });
    const twice = JSON.stringify({ files: [{ path: "a.ts", kind: "text", content: "1" }, { path: "a.ts", kind: "text", content: "2" }] });
    expect(refusal(project(packetOf(section(STANDALONE_FROZEN_SOURCE_SECTION, twice)), "--file", "a.ts")))
      .toEqual({ fault: "packet", message: "it holds source file a.ts more than once" });
    expect(refusal(projectContextPacket("not a packet", input(DIGEST)))).toMatchObject({ fault: "packet" });
  });

  describe("a Wave's frozen source", () => {
    const wave = packetOf(section(WAVE_FROZEN_SOURCE_SECTION, JSON.stringify(waveFrozenSource(observedWorkspace("T1", ["a.ts", "b.bin"], [
      { path: "a.ts", bytes: Buffer.from("text") }, { path: "b.bin", bytes: Uint8Array.from([0xff, 0xfe]) }])))));

    it("shows a file's text, and a file it has no text of is the selection's fault", () => {
      expect(value(project(wave, "--file", "a.ts"))).toMatchObject({ text: "text" });
      expect(refusal(project(wave, "--file", "b.bin"))).toMatchObject({ fault: "selection", message: expect.stringMatching(/^b\.bin: .* no text to show$/) });
      expect(refusal(project(wave, "--file", "c.ts"))).toEqual({ fault: "selection", message: "the packet has no source file c.ts" });
    });

    it("that is damaged is the packet's fault", () => {
      expect(refusal(project(packetOf(section(WAVE_FROZEN_SOURCE_SECTION, "{}")), "--file", "a.ts")))
        .toMatchObject({ fault: "packet", message: expect.not.stringContaining("cannot be decoded") });
    });
  });

  describe("a successor packet", () => {
    const binary = (path: string, bytes: Uint8Array) => ({ path, kind: "binary" as const, digest: sha256Bytes(bytes),
      byteLength: bytes.byteLength, contentBase64: Buffer.from(bytes).toString("base64"), mode: "100644" as const });
    const successor = value(buildStandaloneReviewerContextPacketV3({ ...identity, fixedContext: [section(STANDALONE_FROZEN_SOURCE_SECTION,
      renderSuccessorFrozenSource("head", [binary("a.ts", Buffer.from("text")), binary("b.bin", Uint8Array.from([0xff, 0xfe]))]))] }));

    it("is read only when the command says so, and a lost --purpose is the command's fault", () => {
      expect(refusal(project(successor))).toEqual({ fault: "command",
        message: "this is a successor packet, which is read only with the purpose standalone-successor" });
      expect(refusal(project(packet, "--purpose", "standalone-successor"))).toEqual({ fault: "command",
        message: "this is not a successor packet, and the purpose standalone-successor reads only those" });
    });

    it("that is damaged is the packet's fault whichever purpose the command gives", () => {
      const damaged = { ...successor, schemaVersion: 99 };
      expect(refusal(project(damaged))).toMatchObject({ fault: "packet" });
      expect(refusal(project(damaged, "--purpose", "standalone-successor"))).toMatchObject({ fault: "packet" });
    });

    it("shows a file that is text, and says of one that is not that it has none", () => {
      const file = (path: string) => project(successor, "--purpose", "standalone-successor", "--file", path);
      expect(value(file("a.ts"))).toMatchObject({ text: "text" });
      expect(refusal(file("b.bin"))).toMatchObject({ fault: "selection", message: expect.stringContaining("no text to show") });
    });
  });

  describe("read whole", () => {
    const whole = (raw: unknown, digest: string, label: string) =>
      contextSectionText(raw, { path: pathOf(digest), digest, digestFrom: "file-name", label });

    it("is the section's exact text", () => {
      expect(value(whole(packet, packet.digest, "notes"))).toBe("four");
    });

    it("says whose fault a refusal is", () => {
      expect(refusal(whole(packet, DIGEST, "notes"))).toEqual({ fault: "packet",
        message: "the file holds another packet than the one its name says" });
      expect(refusal(whole(packet, packet.digest, "x"))).toEqual({ fault: "selection", message: "the packet has no section x" });
      expect(refusal(whole({}, DIGEST, "notes"))).toMatchObject({ fault: "packet" });
      const bytes = [0xff, 0xfe];
      const wire = { schemaVersion: 1 as const, requestId, role: "code-reviewer", requiredSkill: "none", outputContract: "c", variableContext: [],
        fixedContext: [{ label: "raw", bytes, digest: sha256Bytes(Uint8Array.from(bytes)), byteLength: bytes.length }] };
      // The digest helper is typed over the parsed packet; this is deliberately its untrusted wire form.
      const digest = contextPacketDigest(wire as unknown as Parameters<typeof contextPacketDigest>[0]);
      expect(refusal(whole({ ...wire, digest }, digest, "raw"))).toEqual({ fault: "packet", message: "section raw is not UTF-8 text" });
    });

    it("bounds what is printed whole, to the byte", () => {
      const bound = 4 * 1024 * 1024;
      const sized = (length: number) => { const p = packetOf(section("big", "a".repeat(length))); return whole(p, p.digest, "big"); };
      // Only the verdicts are compared: a failure that printed the section would outgrow any report.
      expect(sized(bound).ok).toBe(true);
      const over = sized(bound + 1);
      expect(over.ok ? "read" : over.error).toEqual({ fault: "packet", message: "section big exceeds the whole-section output bound" });
    }, 30_000);
  });
});
