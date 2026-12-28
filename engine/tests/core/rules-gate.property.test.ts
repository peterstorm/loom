/**
 * unreadLines — which lines of a file no read has shown. The rules gate's
 * full-read rule and the lines its block names are both this one answer.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { unreadLines, type LineRange } from "../../src/core/rules-gate";

/** A read of at least one line, as the adapters mint them: 1-based, half-open. */
const readRange = fc.tuple(fc.integer({ min: 1, max: 60 }), fc.integer({ min: 1, max: 30 }))
  .map(([start, length]): LineRange => [start, start + length]);
const reads = fc.array(readRange, { maxLength: 8 });
const lineCount = fc.integer({ min: 0, max: 60 });

const holds = (ranges: readonly LineRange[], line: number): boolean => ranges.some(([start, end]) => start <= line && line < end);

describe("unreadLines", () => {
  it("puts every line of the file in the reads or in the unread ranges, never in both", () => {
    fc.assert(fc.property(reads, lineCount, (ranges, count) => {
      const unread = unreadLines(ranges, count);
      for (let line = 1; line <= count; line++) expect(holds(unread, line)).toBe(!holds(ranges, line));
    }));
  });

  it("names non-empty ranges inside the file, in order and with a read line between them", () => {
    fc.assert(fc.property(reads, lineCount, (ranges, count) => {
      const unread = unreadLines(ranges, count);
      unread.forEach(([start, end], i) => {
        expect(start).toBeLessThan(end);
        expect(start).toBeGreaterThan(unread[i - 1]?.[1] ?? 0);
        expect(end).toBeLessThanOrEqual(count + 1);
      });
    }));
  });

  it("leaves nothing unread once the ranges it named are read", () => {
    fc.assert(fc.property(reads, lineCount, (ranges, count) => {
      expect(unreadLines([...ranges, ...unreadLines(ranges, count)], count)).toEqual([]);
    }));
  });

  it("does not depend on the order of the reads", () => {
    fc.assert(fc.property(reads, lineCount, (ranges, count) => {
      expect(unreadLines([...ranges].reverse(), count)).toEqual(unreadLines(ranges, count));
    }));
  });
});
