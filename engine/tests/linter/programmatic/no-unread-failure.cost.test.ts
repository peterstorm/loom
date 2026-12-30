/**
 * What no-unread-failure costs an edit: nothing where a file holds nothing it
 * starts from, no look-up of names where no tag is read, one shared lex beside
 * no-wire-cast, and time that grows with the file and not with its square. All
 * but the last are pinned by watching the lexer and the look-up, not a clock;
 * this file is apart so that no other suite runs through the spies.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handler as noUnreadFailure } from "../../../src/linter/programmatic/no-unread-failure";
import { handler as noWireCast } from "../../../src/linter/programmatic/no-wire-cast";
import { bindingsOf } from "../../../src/linter/script-bindings";
import { lexicalSpans } from "../../../src/linter/source-segments";

vi.mock("../../../src/linter/source-segments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/linter/source-segments")>();
  return { ...actual, lexicalSpans: vi.fn(actual.lexicalSpans) };
});
vi.mock("../../../src/linter/script-bindings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/linter/script-bindings")>();
  return { ...actual, bindingsOf: vi.fn(actual.bindingsOf) };
});

const FILE = "src/orders/load-order.ts";

describe("no-unread-failure's reading of a file", () => {
  beforeEach(() => {
    vi.mocked(lexicalSpans).mockClear();
    vi.mocked(bindingsOf).mockClear();
  });

  it("looks up what a file's names are bound to only once a tag is read in it", () => {
    expect(noUnreadFailure("run().catch(() => null);\n", FILE)).toHaveLength(1);
    expect(bindingsOf).not.toHaveBeenCalled();
    expect(noUnreadFailure("rows.map((row) => (row.ok ? row.value : null));\n", FILE)).toHaveLength(1);
    expect(bindingsOf).toHaveBeenCalledTimes(1);
  });

  it("answers a file with no tag read, no catch and no waiver without lexing it, `ok` inside its words included", () => {
    expect(noUnreadFailure("export const token = lookBook(success);\n", FILE)).toEqual([]);
    expect(lexicalSpans).not.toHaveBeenCalled();
  });

  it("shares one lex of a file with no-wire-cast, and lexes the file again once its content changed", () => {
    const source = "const raw: unknown = JSON.parse(text);\nrun().catch(() => null);\n";
    expect(noWireCast(source, FILE)).toEqual([]);
    expect(noUnreadFailure(source, FILE)).toHaveLength(1);
    expect(lexicalSpans).toHaveBeenCalledTimes(1);
    expect(noUnreadFailure(source.replace("() => null", "(error) => log(error)"), FILE)).toEqual([]);
    expect(lexicalSpans).toHaveBeenCalledTimes(2);
  });
});

describe("no-unread-failure's cost", () => {
  const GROWTH = 8;
  /** Every function binds the same two names, the case where looking a name up could cost the whole file. */
  const fileOf = (functions: number): string => Array.from({ length: functions }, (_, index) => [
    `export function load${index}(id: string, rows: Rows): Order | null {`,
    `  const found = lookUp(id, "order ${index}");`,
    `  if (!found.ok && id !== "") return null;`,
    `  const read = rows.flatMap((row) => (row.ok ? [row.value] : []));`,
    `  return found.ok ? merge(found.value, read) : null;`,
    `}`,
  ].join("\n")).join("\n");
  const fastest = (source: string, sites: number): number => Math.min(...Array.from({ length: 5 }, (_, run) => {
    // Another content each time, so the shared reading is paid for in every run.
    const content = `${source}\n// ${run}`;
    const started = performance.now();
    const found = noUnreadFailure(content, FILE);
    const took = performance.now() - started;
    expect(found).toHaveLength(sites);
    return took;
  }));

  it("grows linearly with the file: 8 times the text costs under 24 times the time", { timeout: 60_000 }, () => {
    fastest(fileOf(50), 100);
    const small = fastest(fileOf(300), 600);
    expect(fastest(fileOf(300 * GROWTH), 600 * GROWTH)).toBeLessThan(small * GROWTH * 3);
  });
});
