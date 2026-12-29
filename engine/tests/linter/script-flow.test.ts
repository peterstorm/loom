import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { functionLevel, waysOut } from "../../src/linter/script-flow";
import { scriptText } from "../../src/linter/script-text";

/** Each way out as one word, a returned value beside its own. */
const ways = (source: string): readonly string[] =>
  waysOut(scriptText(source), { start: 0, end: source.length }).map((way) =>
    way.kind === "returns" ? `returns ${source.slice(way.value.start, way.value.end).trim()}`.trim() : way.kind);

describe("the ways out of a stretch of statements", () => {
  it.each([
    ["nothing", "", ["falls-through"]],
    ["a call", "clean();", ["falls-through"]],
    ["a return", "return a;", ["returns a"]],
    ["a bare return", "return;", ["returns"]],
    ["a throw", "throw fault;", ["throws"]],
    ["a break", "break;", ["breaks"]],
    ["a continue", "continue;", ["continues"]],
    ["process.exit", "process.exit(1);", ["exits"]],
    ["another member of process", "process.on('exit', stop);", ["falls-through"]],
    ["a name that begins like a keyword", "returned = 1; breaker();", ["falls-through"]],
    ["the one block it holds", "{ clean(); return a; }", ["returns a"]],
    ["what follows a way out", "return a; return b;", ["returns a"]],
    ["lines without semicolons", "clean()\nreturn a\nreturn b", ["returns a"]],
    ["a string returned without a semicolon", "return 'a'\nreturn b", ["returns 'a'"]],
    ["an if", "if (x) return a;", ["returns a", "falls-through"]],
    ["an if with a block", "if (x) { return a; }\nthrow b;", ["returns a", "throws"]],
    ["both sides of an if", "if (x) return a; else { throw b; }", ["returns a", "throws"]],
    ["an else-if chain with no last else", "if (x) return a; else if (y) return b;", ["returns a", "returns b", "falls-through"]],
    ["a loop", "for (const x of xs) { if (x) return a; }", ["returns a", "falls-through"]],
    ["a loop's own jumps", "while (x) { if (y) break; continue; }", ["falls-through"]],
    ["a do loop", "do { if (x) return a; } while (y);\nreturn b;", ["returns a", "returns b"]],
    ["a jump past a loop to a label", "for (const x of xs) { continue outer; }", ["continues", "falls-through"]],
    ["a labelled block that is broken out of", "out: { break out; }", ["breaks", "falls-through"]],
    ["a switch with a default", "switch (x) { case 1: return a; default: throw b; }", ["returns a", "throws"]],
    ["a switch with none", "switch (x) { case 1: return a; }", ["returns a", "falls-through"]],
    ["a switch that is broken out of", "switch (x) { case 1: break; default: return a; }", ["returns a", "falls-through"]],
    ["a switch whose case runs into the next", "switch (x) { case 1: clean(); default: return a; }", ["returns a"]],
    ["a switch with code before its first case", "switch (x) { return a; case 1: return b; }", ["returns b", "falls-through"]],
    ["a switch whose block is not written yet", "switch (x) return a;", ["returns a"]],
    ["a labelled block that a jump of the loop around it leaves", "out: { if (x) break; return a; }", ["breaks", "returns a"]],
    ["what follows a try with no finally", "try { f(); } catch { g(); }\nreturn b;", ["returns b"]],
    ["a continue in a switch", "switch (x) { default: continue; }", ["continues"]],
    ["a try whose catch leaves too", "try { return a; } catch { return b; }", ["returns a", "returns b"]],
    ["a try whose catch goes on", "try { return a; } catch (e) { log(e); }", ["returns a", "falls-through"]],
    ["a throw that is caught", "try { throw a; } catch { return b; }", ["returns b"]],
    ["a finally that goes on", "try { return a; } finally { close(); }", ["returns a"]],
    ["a finally that leaves", "try { return a; } finally { return b; }", ["returns b"]],
    ["a finally that both leaves and goes on", "try { return a; } finally { if (x) return b; }", ["returns a", "returns b"]],
    ["a finally that both leaves and goes on, after a catch", "try { f(); } catch { throw a; } finally { if (x) return b; }", ["throws", "returns b", "falls-through"]],
    ["a nested function", "function inner() { return a; }\nreturn b;", ["returns b"]],
    ["a nested async function", "async function inner() { return a; }\nreturn b;", ["returns b"]],
    ["a nested function with a typed result", "function inner(): Result<A, B> { return a; }\nreturn b;", ["returns b"]],
    ["a nested class", "class Inner { run() { return a; } }\nreturn b;", ["returns b"]],
    ["a nested function with a statement on its line", "function inner() { return a; } return b;", ["returns b"]],
    ["a nested async function with one", "async function inner() { return a; } return b;", ["returns b"]],
    ["a nested class with one", "class Inner { run() { return a; } } return b;", ["returns b"]],
    ["a callback", "rows.map((row) => { return a; });", ["falls-through"]],
    ["words in strings and comments", "log('return a;'); // return b;", ["falls-through"]],
  ])("of %s", (_name, source, expected) => {
    expect(ways(source)).toEqual(expected);
  });

  const leafArb = fc.constantFrom("clean();", "return a;", "throw b;", "if (x) return c;", "while (x) { break; }");
  const statementsArb = fc.array(leafArb, { maxLength: 6 }).map((leaves) => leaves.join("\n"));

  it("does not change when the statements are put in a block", () => {
    fc.assert(fc.property(statementsArb, (source) => {
      expect(ways(`{ ${source} }`)).toEqual(ways(source));
    }));
  });

  it("goes on past an if exactly where the statements alone would not have left on both sides", () => {
    fc.assert(fc.property(statementsArb, statementsArb, (left, right) => {
      const goesOn = (source: string): boolean => ways(source).includes("falls-through");
      expect(goesOn(`if (x) { ${left} } else { ${right} }`)).toBe(goesOn(left) || goesOn(right));
      expect(goesOn(`if (x) { ${left} }`)).toBe(true);
    }));
  });

  it("answers any cut of a file, however its brackets end up", () => {
    const whole = "switch (x) { case 1: { return a; } default: break; }\ndo { f(); } while (y);\ntry { throw a; } catch (e) { if (e) return b; else continue; } finally { g(); }\nout: for (;;) { break out; }\nclass A { b() {} }";
    fc.assert(fc.property(fc.nat(whole.length), fc.nat(whole.length), fc.constantFrom("", ")", "]", "}"), (left, right, stray) => {
      const [from, to] = [Math.min(left, right), Math.max(left, right)];
      expect(ways(`${whole.slice(0, from)}${stray}${whole.slice(to)}`).length).toBeGreaterThan(0);
    }), { numRuns: 2000 });
  });

  it.each(["if", "while", "switch", "do", "class A", "function f"])("ends at a `%s` whose head is missing before a bracket opened earlier", (word) => {
    for (const source of [`(${word})`, `{ ${word} }`, `({ ${word} })`, `f(${word}) else ${word}`]) {
      expect(ways(source), source).toEqual(["falls-through"]);
      const text = scriptText(source);
      expect(waysOut(text, { start: 1, end: source.length }), source).toEqual([{ kind: "falls-through" }]);
    }
  });
});

it("does not read an `else` again after a `switch` whose block is missing", () => {
  const source = "( else if (x) switch (y) )";
  expect(waysOut(scriptText(source), { start: source.indexOf("if"), end: source.length })).toEqual([{ kind: "falls-through" }]);
});

describe("the function a block belongs to", () => {
  /** The level of the block that holds the word `here`, as the text its body starts with. */
  const level = (source: string): string => {
    const text = scriptText(source);
    const at = functionLevel(text, text.block[source.indexOf("here")]);
    return at === -1 ? "top" : source.slice(at, at + 4);
  };

  it.each([
    ["a function's own block", "function f() {/*f*/ here; }", "{/*f"],
    ["an if in it", "function f() {/*f*/ if (x) { here; } }", "{/*f"],
    ["an else, a loop and a try in it", "function f() {/*f*/ if (x) {} else { for (;;) { try { here; } finally {} } } }", "{/*f"],
    ["a catch in it", "function f() {/*f*/ try {} catch (e) { here; } }", "{/*f"],
    ["a block of its own in it", "function f() {/*f*/ g(); { here; } }", "{/*f"],
    ["a case in it", "function f() {/*f*/ switch (x) { case 1: { here; } } }", "{/*f"],
    ["a callback in it","function f() { g(() => {/*g*/ here; }); }", "{/*g"],
    ["a method", "class A { m(): B {/*m*/ here; } }", "{/*m"],
    ["no function", "if (x) { here; }", "top"],
  ])("is found from %s", (_name, source, expected) => {
    expect(level(source)).toBe(expected);
  });
});
