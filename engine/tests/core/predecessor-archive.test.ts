import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { gzipSync } from "node:zlib";
import type { ContextProjectionInput } from "../../src/core/context-packet-projection";
import type { ContextReadFault, ContextReadRefusal } from "../../src/core/context-read-refusal";
import { buildReviewerContextPacket, buildStandaloneReviewerContextPacketV3, encodeByteSection, storedContextPacket } from "../../src/core/context-packets";
import { sha256Bytes } from "../../src/core/digest";
import { parseRequestId } from "../../src/core/orchestration-contract";
import { REVIEWER_PROTOCOL_V2 } from "../../src/core/reviewer-contract";
import {
  admitFrozenPredecessorArchive, expandGzipPredecessorArchive, parsePredecessorArchiveArguments, parsePredecessorArchiveRecord,
  projectArchivedPredecessor, publishedPacketReference, serializePublishedPacketReference, verifyPredecessorArchiveBytes,
  type PredecessorArchiveRecord, type PredecessorArchiveRefusal, type PublishedPacketReference,
  type PublishedPacketFile, type ResolvePublishedPacket,
} from "../../src/core/predecessor-archive";
import { refusal, value } from "../fixtures/parse-result";

const BOUNDS = { expandedBytes: 16_777_216, encodedBytes: 16_777_216 };
const bytesOf = (text: string) => new Uint8Array(Buffer.from(text, "utf8"));
const gzipRecord = (bytes: Uint8Array) => ({ encoding: "gzip-base64", contentBase64: gzipSync(bytes).toString("base64"),
  byteLength: bytes.byteLength, digest: sha256Bytes(bytes) });
const referenceRecord = (bytes: Uint8Array, path = "/runs/source/contexts/a.json", purpose = "v1-v2") =>
  ({ encoding: "published-packet-reference", byteLength: bytes.byteLength, digest: sha256Bytes(bytes), path, purpose });
const parsed = (raw: unknown, bounds = BOUNDS): PredecessorArchiveRecord => value(parsePredecessorArchiveRecord(raw, bounds));
const refusalKind = (raw: unknown, bounds = BOUNDS): PredecessorArchiveRefusal["kind"] =>
  refusal(parsePredecessorArchiveRecord(raw, bounds)).kind;
const packet = bytesOf('{"schemaVersion":2,"requestId":"request:a"}');

describe("predecessor archive codec: retained-record ADT", () => {
  it("round-trips every issued reference through its exact wire bytes", () => {
    fc.assert(fc.property(fc.uint8Array({ minLength: 1, maxLength: 512 }), fc.stringMatching(/^\/[a-z0-9/._-]{0,40}$/),
      fc.constantFrom("v1-v2" as const, "standalone-successor" as const), (bytes, path, purpose) => {
        const reference = publishedPacketReference(bytes, path, purpose);
        const wire = serializePublishedPacketReference(reference);
        expect(Object.keys(JSON.parse(wire))).toEqual(["encoding", "byteLength", "digest", "path", "purpose"]);
        expect(parsed(JSON.parse(wire))).toEqual(reference);
        expect(verifyPredecessorArchiveBytes(reference, bytes).ok).toBe(true);
      }));
  });

  it("expands any inline gzip archive back to exactly its verified bytes", () => {
    fc.assert(fc.property(fc.uint8Array({ minLength: 1, maxLength: 2048 }), bytes => {
      const record = parsed(gzipRecord(bytes));
      if (record.encoding !== "gzip-base64") throw Error("expected gzip");
      const expanded = expandGzipPredecessorArchive(record);
      expect(expanded.ok && Buffer.compare(expanded.value, bytes)).toBe(0);
      expect(expanded.ok && verifyPredecessorArchiveBytes(record, expanded.value).ok).toBe(true);
    }));
  });

  it("refuses any single flipped byte of retained content as bytes that differ", () => {
    fc.assert(fc.property(fc.uint8Array({ minLength: 1, maxLength: 256 }), fc.nat(), (bytes, at) => {
      const record = parsed(referenceRecord(bytes));
      const tampered = Uint8Array.from(bytes);
      tampered[at % tampered.length]! ^= 0xff;
      const verified = verifyPredecessorArchiveBytes(record, tampered);
      expect(!verified.ok && verified.error.kind).toBe("bytes-differ");
    }));
  });

  it.each([
    ["a non-object", null, "malformed-record"],
    ["an array", [], "malformed-record"],
    ["an unknown encoding", { ...referenceRecord(packet), encoding: "zstd" }, "unsupported-encoding"],
    ["a reference with an extra key", { ...referenceRecord(packet), extra: 1 }, "invalid-reference"],
    ["a reference without a purpose", (({ purpose: _, ...rest }) => rest)(referenceRecord(packet)), "invalid-reference"],
    ["a relative reference path", referenceRecord(packet, "runs/source/a.json"), "invalid-reference"],
    ["an unsupported decode purpose", referenceRecord(packet, "/runs/a.json", "v4"), "invalid-reference"],
    ["a zero byteLength", { ...referenceRecord(packet), byteLength: 0 }, "invalid-reference"],
    ["a fractional byteLength", { ...referenceRecord(packet), byteLength: 1.5 }, "invalid-reference"],
    ["a non-hex digest", { ...referenceRecord(packet), digest: "A".repeat(64) }, "invalid-reference"],
    ["a gzip record with a path", { ...gzipRecord(packet), path: "/x" }, "invalid-gzip-record"],
    ["a gzip record with a numeric payload", { ...gzipRecord(packet), contentBase64: 7 }, "invalid-gzip-record"],
    ["non-canonical base64", { ...gzipRecord(packet), contentBase64: `${gzipRecord(packet).contentBase64}\n` }, "noncanonical-base64"],
    // Exact keys are the STRICT predicate's: what the lax one would ignore still refuses.
    ["a reference with a symbol key", { ...referenceRecord(packet), [Symbol("hidden")]: 1 }, "invalid-reference"],
    ["a reference with a foreign prototype", Object.assign(Object.create({ inherited: true }) as object, referenceRecord(packet)), "invalid-reference"],
    ["a gzip record with a symbol key", { ...gzipRecord(packet), [Symbol("hidden")]: 1 }, "invalid-gzip-record"],
    ["a gzip record with a foreign prototype", Object.assign(Object.create({ inherited: true }) as object, gzipRecord(packet)), "invalid-gzip-record"],
  ])("refuses %s", (_name, raw, kind) => {
    expect(refusalKind(raw)).toBe(kind);
  });

  it("admits a null-prototype record, the other plain prototype", () => {
    expect(parsed(Object.assign(Object.create(null) as object, referenceRecord(packet)))).toEqual(parsed(referenceRecord(packet)));
    expect(parsed(Object.assign(Object.create(null) as object, gzipRecord(packet))).encoding).toBe("gzip-base64");
  });

  it("holds byteLength and the encoded payload to the caller's bounds", () => {
    expect(refusalKind(referenceRecord(packet), { expandedBytes: packet.byteLength - 1, encodedBytes: 1024 })).toBe("invalid-reference");
    expect(refusalKind(gzipRecord(packet), { expandedBytes: packet.byteLength - 1, encodedBytes: 1024 })).toBe("invalid-gzip-record");
    const record = gzipRecord(packet);
    expect(refusalKind(record, { expandedBytes: 1024, encodedBytes: record.contentBase64.length - 1 })).toBe("invalid-gzip-record");
    expect(parsed(record, { expandedBytes: packet.byteLength, encodedBytes: record.contentBase64.length }).byteLength).toBe(packet.byteLength);
  });

  it("refuses expansion past the declared length with the decoder's own error", () => {
    const record = parsed({ ...gzipRecord(packet), byteLength: packet.byteLength - 1 });
    if (record.encoding !== "gzip-base64") throw Error("expected gzip");
    const expanded = expandGzipPredecessorArchive(record);
    expect(expanded.ok).toBe(false);
    if (!expanded.ok && expanded.error.kind === "expansion-failed") expect(expanded.error.cause).toBeInstanceOf(RangeError);
    else throw Error("expected an expansion failure");
  });

  it("refuses a corrupt gzip stream as an expansion failure", () => {
    const record = parsed({ ...gzipRecord(packet), contentBase64: Buffer.from("not gzip").toString("base64") });
    if (record.encoding !== "gzip-base64") throw Error("expected gzip");
    const expanded = expandGzipPredecessorArchive(record);
    expect(!expanded.ok && expanded.error.kind).toBe("expansion-failed");
  });

  it("returns frozen records", () => {
    expect(Object.isFrozen(parsed(referenceRecord(packet)))).toBe(true);
    expect(Object.isFrozen(publishedPacketReference(packet, "/a", "v1-v2"))).toBe(true);
  });
});

describe("predecessor archive codec: writer-side frozen admission", () => {
  const path = "/runs/source/contexts/a.json";
  const expected = publishedPacketReference(packet, path, "v1-v2");
  const admit = (frozen: unknown, bytes = packet) => admitFrozenPredecessorArchive(frozen, bytes, expected, 4_194_304);

  it("admits the exact frozen reference and an exact earlier gzip archive", () => {
    expect(admit(JSON.parse(serializePublishedPacketReference(expected)))).toMatchObject({ ok: true, value: expected });
    expect(admit(gzipRecord(packet))).toMatchObject({ ok: true, value: { encoding: "gzip-base64" } });
  });

  it.each([
    ["a non-object", [], "invalid frozen predecessor archive"],
    ["a reference to another file", referenceRecord(packet, "/runs/other.json"), "predecessor reference differs from independently authenticated exact packet"],
    ["a reference with another purpose", referenceRecord(packet, path, "standalone-successor"), "predecessor reference differs from independently authenticated exact packet"],
    ["a reference with an extra key", { ...referenceRecord(packet, path), extra: true }, "predecessor reference differs from independently authenticated exact packet"],
    ["a reference with another digest", { ...referenceRecord(packet, path), digest: "0".repeat(64) }, "predecessor reference differs from independently authenticated exact packet"],
    ["a gzip archive of other bytes", gzipRecord(bytesOf("other")), "predecessor archive identity differs from authenticated bytes"],
    ["an unknown encoding", { ...gzipRecord(packet), encoding: "brotli" }, "predecessor archive identity differs from authenticated bytes"],
    ["a gzip archive whose content differs", { ...gzipRecord(packet), contentBase64: gzipSync(bytesOf("x".repeat(packet.byteLength))).toString("base64") },
      "predecessor archive does not retain exact authenticated Context Packet bytes"],
    ["non-canonical base64", { ...gzipRecord(packet), contentBase64: `${gzipRecord(packet).contentBase64}\n` },
      "predecessor archive does not retain exact authenticated Context Packet bytes"],
  ])("refuses %s", (_name, frozen, message) => {
    expect(admit(frozen)).toEqual({ ok: false, error: message });
  });
});

describe("predecessor archive selection arguments", () => {
  const regular = ["--packet", "/p.json", "--request", "request:a"];

  it("passes regular arguments through when no archive is selected", () => {
    expect(parsePredecessorArchiveArguments(regular)).toEqual({ ok: true, value: { regular, selection: { kind: "none" } } });
  });

  it("pairs --archive with an explicit purpose in either order", () => {
    for (const args of [[...regular, "--archive", "predecessor-context:code-reviewer", "--archive-purpose", "v1-v2"],
      ["--archive-purpose", "v1-v2", ...regular, "--archive", "predecessor-context:code-reviewer"]]) {
      expect(parsePredecessorArchiveArguments(args)).toEqual({ ok: true, value: { regular,
        selection: { kind: "archive", label: "predecessor-context:code-reviewer", purpose: "v1-v2" } } });
    }
  });

  it.each([
    ["a dangling value", [...regular, "--archive"], "--archive has no value"],
    ["a duplicate archive", [...regular, "--archive", "a", "--archive", "b", "--archive-purpose", "v1-v2"], "--archive is given twice"],
    ["a duplicate purpose", [...regular, "--archive", "a", "--archive-purpose", "v1-v2", "--archive-purpose", "v1-v2"], "--archive-purpose is given twice"],
    ["an unpaired archive", [...regular, "--archive", "a"], "archive requires exact label and explicit --archive-purpose v1-v2 or standalone-successor"],
    ["an unpaired purpose", [...regular, "--archive-purpose", "v1-v2"], "archive requires exact label and explicit --archive-purpose v1-v2 or standalone-successor"],
    ["an unsupported purpose", [...regular, "--archive", "a", "--archive-purpose", "v3"], "archive requires exact label and explicit --archive-purpose v1-v2 or standalone-successor"],
  ])("refuses %s", (_name, args, message) => {
    expect(parsePredecessorArchiveArguments(args)).toEqual({ ok: false, error: { fault: "selection", message } });
  });

  it("leaves a regular flag without a value for the projection's own grammar to refuse", () => {
    expect(parsePredecessorArchiveArguments([...regular, "--role"])).toEqual({ ok: true, value: { regular: [...regular, "--role"], selection: { kind: "none" } } });
  });
});

describe("projectArchivedPredecessor: the reader's whole --archive path", () => {
  const ROLE = "code-reviewer";
  const LABEL = `predecessor-context:${ROLE}`;
  const PREDECESSOR_PATH = "/runs/prior/contexts/predecessor.json";
  const requestId = (name: string) => value(parseRequestId(`request:${name}`));
  const section = (label: string, text: string) => value(encodeByteSection(label, text));
  /** A packet as the reader sees it: its stored JSON record, never the in-memory sealed object. */
  const stored = (packet: unknown): unknown => JSON.parse(JSON.stringify(packet));

  const predecessor = value(buildReviewerContextPacket({ requestId: requestId("prior"), role: ROLE, requiredSkill: "review",
    fixedContext: [], variableContext: [section("prior-notes", "the predecessor's retained notes")] }, REVIEWER_PROTOCOL_V2));
  const predecessorBytes = bytesOf(JSON.stringify(predecessor));
  const reference = (overrides: Record<string, unknown> = {}) => JSON.stringify({ ...referenceRecord(predecessorBytes, PREDECESSOR_PATH), ...overrides });
  const gzipArchive = (overrides: Record<string, unknown> = {}) => JSON.stringify({ ...gzipRecord(predecessorBytes), ...overrides });

  type BlobStore = ReadonlyMap<string, Uint8Array | "unreadable">;
  /** The plain in-memory published-packet port: exact file bytes by path and a
   *  section-blob store, recording each lookup. It can hand over bytes only. */
  const resolverOf = (files: ReadonlyMap<string, Uint8Array>, blobs: BlobStore = new Map()) => {
    const lookups: PublishedPacketReference[] = [];
    const readSectionBlob: PublishedPacketFile["readSectionBlob"] = (digest) => {
      const blob = blobs.get(digest);
      return blob === "unreadable" ? { ok: false, error: `blob ${digest} is unreadable` } : { ok: true, value: blob ?? null };
    };
    const resolveReference: ResolvePublishedPacket = (ref) => {
      lookups.push(ref);
      const fileBytes = files.get(ref.path);
      return fileBytes === undefined
        ? { ok: false, error: `context packet ${ref.path} is unreadable` }
        : { ok: true, value: { fileBytes, readSectionBlob } };
    };
    return { lookups, resolveReference };
  };

  /** One successor v3 packet retaining `retained` (raw section text) under LABEL, plus its exact reader input. */
  function successor(retained: string) {
    const packet = value(buildStandaloneReviewerContextPacketV3({ requestId: requestId("successor"), role: ROLE,
      requiredSkill: "review", fixedContext: [], variableContext: [section(LABEL, retained)] }));
    const input: ContextProjectionInput = { path: "/runs/successor/contexts/successor.json", requestId: packet.requestId,
      digest: packet.digest, digestFrom: "flag", role: ROLE, requiredSkill: "review", selection: { kind: "index", offset: 0, limit: 32 },
      purpose: "standalone-successor" };
    return { outer: stored(packet), input };
  }

  type ReadOptions = Readonly<{ purpose?: "v1-v2" | "standalone-successor"; label?: string;
    files?: ReadonlyMap<string, Uint8Array>; blobs?: BlobStore; input?: Partial<ContextProjectionInput> }>;
  const read = (retained: string, options: ReadOptions = {}) => {
    const { outer, input } = successor(retained);
    const resolver = resolverOf(options.files ?? new Map([[PREDECESSOR_PATH, predecessorBytes]]), options.blobs);
    const result = projectArchivedPredecessor(outer, { ...input, ...options.input },
      { kind: "archive", label: options.label ?? LABEL, purpose: options.purpose ?? "v1-v2" },
      { bounds: BOUNDS, resolveReference: resolver.resolveReference });
    return { result, lookups: resolver.lookups };
  };
  const refusedWith = (outcome: ReturnType<typeof read>): ContextReadRefusal => refusal(outcome.result);

  it.each([["a published packet reference", reference()], ["an earlier inline gzip archive", gzipArchive()]])(
    "expands %s to the predecessor packet's own projection under its retained identity", (_name, retained) => {
      expect(value(read(retained).result)).toMatchObject({ schemaVersion: 2, requestId: predecessor.requestId,
        digest: predecessor.digest, role: ROLE, requiredSkill: "review", sections: expect.arrayContaining([expect.objectContaining({ label: "prior-notes" })]) });
    });

  it("resolves a reference through the port exactly once, with the parsed reference itself", () => {
    const outcome = read(reference());
    expect(outcome.result.ok).toBe(true);
    expect(outcome.lookups).toEqual([referenceRecord(predecessorBytes, PREDECESSOR_PATH)]);
    expect(read(gzipArchive()).lookups).toEqual([]);
  });

  it("decodes a successor-purpose predecessor as a standalone successor packet, never guessing the decoder", () => {
    const prior = value(buildStandaloneReviewerContextPacketV3({ requestId: requestId("prior-successor"), role: ROLE,
      requiredSkill: "review", fixedContext: [], variableContext: [section("prior-notes", "notes")] }));
    const priorBytes = bytesOf(JSON.stringify(prior));
    const files = new Map([[PREDECESSOR_PATH, priorBytes]]);
    const asSuccessor = JSON.stringify(referenceRecord(priorBytes, PREDECESSOR_PATH, "standalone-successor"));
    expect(value(read(asSuccessor, { purpose: "standalone-successor", files }).result))
      .toMatchObject({ schemaVersion: 3, requestId: prior.requestId });
    // The same v3 bytes under the v1-v2 decode purpose are refused, and the archive's purpose is what the agent appended.
    expect(refusedWith(read(JSON.stringify(referenceRecord(priorBytes, PREDECESSOR_PATH)), { files })))
      .toEqual({ fault: "selection", message: "this is a successor packet, which is read only with the purpose standalone-successor" });
  });

  it.each([
    ["an outer packet read without the successor purpose", reference(), { input: { purpose: undefined } },
      "this is a successor packet, which is read only with the purpose standalone-successor", "command"],
    ["an outer packet that differs from the expected identity", reference(), { input: { digest: "0".repeat(64) } },
      "the packet at --packet does not have the digest that --digest names", "command"],
    ["an absent label", reference(), { label: `${LABEL}:attempt-2` }, `the packet retains no predecessor ${LABEL}:attempt-2`, "selection"],
    ["a label outside the predecessor namespace", reference(), { label: "notes" }, "the packet retains no predecessor notes", "selection"],
    ["an unsupported encoding", reference({ encoding: "zstd" }), {}, "unsupported predecessor encoding"],
    ["a relative reference path", reference({ path: "predecessor.json" }), {}, "invalid explicit predecessor reference"],
    ["a purpose that differs from the selection", reference({ purpose: "standalone-successor" }), {},
      "this predecessor is read with --archive-purpose standalone-successor", "selection"],
    ["a byteLength past the expansion bound", reference({ byteLength: 16_777_217 }), {}, "invalid explicit predecessor reference"],
    ["a reference whose digest differs", reference({ digest: "0".repeat(64) }), {}, "archive bytes differ"],
    ["a reference whose length differs", reference({ byteLength: predecessorBytes.byteLength - 1 }), {}, "archive bytes differ"],
    ["a reference whose file the port cannot read", reference(), { files: new Map() }, `context packet ${PREDECESSOR_PATH} is unreadable`],
    ["a gzip archive whose digest differs", gzipArchive({ digest: "0".repeat(64) }), {}, "archive bytes differ"],
    ["non-canonical base64", gzipArchive({ contentBase64: `${gzipRecord(predecessorBytes).contentBase64}\n` }), {}, "invalid archive encoding"],
    ["a retained record that is not an object", "[]", {}, "retained predecessor archive is not a JSON object"],
  ] satisfies readonly (readonly [string, string, ReadOptions, string, ContextReadFault?])[])("refuses %s", (_name, retained, options, message, fault: ContextReadFault = "packet") => {
    expect(refusedWith(read(retained, options))).toEqual({ fault, message });
  });

  it.each([
    ["a retained record that is not JSON", "not json", "retained predecessor archive is not UTF-8 JSON (SyntaxError)"],
    ["a gzip archive declaring fewer bytes than it expands to", gzipArchive({ byteLength: predecessorBytes.byteLength - 1 }), "archive does not expand within its declared length (RangeError)"],
    ["a gzip archive whose expansion is not JSON", JSON.stringify(gzipRecord(bytesOf("not json"))), "expanded predecessor archive is not UTF-8 JSON (SyntaxError)"],
  ])("refuses %s, naming the decoder's own error class", (_name, retained, message) => {
    expect(refusedWith(read(retained))).toEqual({ fault: "packet", message });
  });

  it("refuses a verified predecessor that lacks its retained identity, naming the first missing field", () => {
    const anonymous = bytesOf(JSON.stringify({ requestId: "request:prior", digest: "d" }));
    expect(refusedWith(read(JSON.stringify(referenceRecord(anonymous, PREDECESSOR_PATH)), { files: new Map([[PREDECESSOR_PATH, anonymous]]) })))
      .toEqual({ fault: "packet", message: "archived predecessor packet lacks a string role" });
  });

  it("refuses a verified predecessor whose bytes are not an issued packet of its retained identity", () => {
    const forged = bytesOf(JSON.stringify({ requestId: predecessor.requestId, digest: predecessor.digest, role: ROLE, requiredSkill: "review" }));
    expect(refusedWith(read(JSON.stringify(referenceRecord(forged, PREDECESSOR_PATH)), { files: new Map([[PREDECESSOR_PATH, forged]]) })))
      .toMatchObject({ fault: "packet", message: expect.stringMatching(/^packet integrity or supported contract check failed/) });
  });

  it("names the outer projection's own integrity refusal, distinct from a wrong purpose", () => {
    const { outer, input } = successor(reference());
    const tampered = { ...(outer as Record<string, unknown>), role: "silent-failure-hunter" };
    const result = projectArchivedPredecessor(tampered, input, { kind: "archive", label: LABEL, purpose: "v1-v2" },
      { bounds: BOUNDS, resolveReference: resolverOf(new Map()).resolveReference });
    expect(result).toMatchObject({ ok: false, error: { fault: "packet",
      message: expect.stringMatching(/^packet integrity or supported contract check failed/) } });
  });

  it("refuses an archive of a packet that is no successor, and a selection the predecessor does not have", () => {
    const { input } = successor(reference());
    const legacy = projectArchivedPredecessor(JSON.parse(JSON.stringify(predecessor)),
      { ...input, purpose: undefined, requestId: undefined, digest: predecessor.digest },
      { kind: "archive", label: LABEL, purpose: "v1-v2" }, { bounds: BOUNDS, resolveReference: resolverOf(new Map()).resolveReference });
    expect(refusal(legacy)).toEqual({ fault: "selection", message: "only a successor packet retains predecessors, and this packet is not one" });
    expect(refusedWith(read(reference(), { input: { selection: { kind: "section", label: "absent", offset: 0, limit: 1 } } })))
      .toEqual({ fault: "selection", message: "the packet has no section absent; run the command without --section for the list" });
  });

  describe("a predecessor stored with its sections in the run's blob store", () => {
    const stored = storedContextPacket(predecessor);
    const storedBytes = bytesOf(stored.text);
    const files = new Map([[PREDECESSOR_PATH, storedBytes]]);
    const blobs: BlobStore = new Map(stored.blobs.map(({ digest, bytes }) => [digest, bytes]));
    const retained = JSON.stringify(referenceRecord(storedBytes, PREDECESSOR_PATH));
    const sectionDigest = stored.blobs[0]!.digest;

    it("derives the record from the verified file bytes and restores its sections through the blob lookup", () => {
      expect(value(read(retained, { files, blobs }).result)).toMatchObject({ requestId: predecessor.requestId,
        digest: predecessor.digest, sections: expect.arrayContaining([expect.objectContaining({ label: "prior-notes" })]) });
    });

    it("refuses a fake that serves different bytes under a section's digest: the record cannot disagree with the bytes", () => {
      const lying: BlobStore = new Map([...blobs, [sectionDigest, bytesOf("bytes that are not the retained section")]]);
      expect(refusedWith(read(retained, { files, blobs: lying })))
        .toMatchObject({ fault: "packet", message: expect.stringMatching(/^packet integrity or supported contract check failed/) });
    });

    it.each([
      ["an absent blob", new Map(), `context section blob ${sectionDigest} is missing from the run's blob store`],
      ["an unreadable blob", new Map([[sectionDigest, "unreadable" as const]]), `blob ${sectionDigest} is unreadable`],
    ] satisfies readonly (readonly [string, BlobStore, string])[])("refuses %s with its own cause", (_name, store, message) => {
      expect(refusedWith(read(retained, { files, blobs: store }))).toEqual({ fault: "packet", message });
    });

    it("stops at the first unreadable blob, refusing with the lookup's message and looking up no later blob", () => {
      expect(stored.blobs.length).toBeGreaterThan(1);
      const reads: string[] = [];
      const resolveReference: ResolvePublishedPacket = () => ({ ok: true, value: { fileBytes: storedBytes,
        readSectionBlob: (digest) => { reads.push(digest); return { ok: false, error: `blob ${digest} is unreadable` }; } } });
      const { outer, input } = successor(retained);
      const result = projectArchivedPredecessor(outer, input, { kind: "archive", label: LABEL, purpose: "v1-v2" },
        { bounds: BOUNDS, resolveReference });
      expect(result).toEqual({ ok: false, error: { fault: "packet", message: `blob ${reads[0]} is unreadable` } });
      expect(reads).toHaveLength(1);
    });

    it("never reads a blob before the file bytes verify against the reference", () => {
      const reads: string[] = [];
      const resolveReference: ResolvePublishedPacket = () => ({ ok: true, value: { fileBytes: storedBytes,
        readSectionBlob: (digest) => { reads.push(digest); return { ok: true, value: null }; } } });
      const { outer, input } = successor(JSON.stringify({ ...referenceRecord(storedBytes, PREDECESSOR_PATH), digest: "0".repeat(64) }));
      const result = projectArchivedPredecessor(outer, input, { kind: "archive", label: LABEL, purpose: "v1-v2" },
        { bounds: BOUNDS, resolveReference });
      expect(result).toEqual({ ok: false, error: { fault: "packet", message: "archive bytes differ" } });
      expect(reads).toEqual([]);
    });
  });

  it("admits no port value that carries a decoded record beside the bytes", () => {
    const readSectionBlob: PublishedPacketFile["readSectionBlob"] = () => ({ ok: true, value: null });
    // A smuggled record that records every reflective touch — any property
    // read, key enumeration, `in` test or descriptor read — so the test fails
    // if the projection consults the record at all, even for a field its
    // value would happen to share with the verified bytes' own packet.
    const touched: string[] = [];
    const note = (trap: string, key?: PropertyKey): void => { touched.push(key === undefined ? trap : `${trap}:${String(key)}`); };
    const record = new Proxy({ ...predecessor, requestId: "request:forged" }, {
      get: (target, key, receiver) => { note("get", key); return Reflect.get(target, key, receiver); },
      has: (target, key) => { note("has", key); return Reflect.has(target, key); },
      ownKeys: (target) => { note("ownKeys"); return Reflect.ownKeys(target); },
      getOwnPropertyDescriptor: (target, key) => { note("getOwnPropertyDescriptor", key); return Reflect.getOwnPropertyDescriptor(target, key); },
    });
    // @ts-expect-error the port returns bytes and a blob lookup only; a separately supplied record is not part of it
    const inconsistent: PublishedPacketFile = { fileBytes: predecessorBytes, readSectionBlob, record };
    // Even smuggled past the type, a record is never read: the projection is the verified bytes' own packet.
    const outcome = read(reference(), {});
    const { outer, input } = successor(reference());
    const smuggled = projectArchivedPredecessor(outer, input,
      { kind: "archive", label: LABEL, purpose: "v1-v2" }, { bounds: BOUNDS, resolveReference: () => ({ ok: true, value: inconsistent }) });
    expect(touched).toEqual([]);
    expect(value(smuggled)).toEqual(value(outcome.result));
    expect(value(smuggled)).toMatchObject({ requestId: predecessor.requestId });
  });
});
