/**
 * The ordinary spellings of "a failure is dropped" and "a failure is handed
 * on", each with what no-unread-failure says of it.
 *
 * The rule reads text, so what it knows is a list of spellings. This is the
 * list. A spelling the rule cannot tell stands under "the limits", with the
 * silence it gets; ADR-0223 names the same ones.
 */

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { detectedUnreadFailureKeys } from "../../../src/linter/programmatic/no-unread-failure";

const FILE = "src/orders.ts";
const keys = (source: string): readonly string[] => detectedUnreadFailureKeys(source, FILE).map((key) => key.replace(`${FILE}::`, ""));
/** The body of a function that binds `found` to a Result, or to nothing. */
const after = (body: string): string => `async function* load(id: string) {\n  let found = lookUp(id);\n  ${body}\n}\n`;

const REST = "return found.value;";

/** Something is asked about the Result, and its failure goes nowhere. */
const DROPPED: readonly string[] = [
  // Is it there?
  `if (!found || !found.ok) return null; ${REST}`,
  "return found !== undefined && found.ok ? found.value : [];",
  "return found && found.ok ? found.value : [];",
  `if (found == null || !found.ok) return null; ${REST}`,
  `if (null === found || !found.ok) return null; ${REST}`,
  "if (undefined !== found && found.ok) use(found.value);",
  "if (!!found && found.ok) use(found.value);",
  "if (Boolean(found) && found.ok) use(found.value);",
  "if (found) { if (found.ok) use(found.value); }",
  `if (!found) return null; if (!found.ok) return null; ${REST}`,
  "const isThere = found !== null; return isThere && found.ok ? found.value : [];",
  "assert(found !== undefined); return found.ok ? found.value : [];",
  "if (found !== null && !found.ok) return null; return found?.value;",
  // Asked the wrong way round, a question about its presence proves nothing.
  "if (found === null && !found.ok) throw new Error('no such order'); return [];",
  // Asked of another name, it says nothing of this one: past the guard there may be a failure.
  "if (id !== null && !found.ok) return err(NO_ORDER); return [];",
  "if (null !== id && !found.ok) return err(NO_ORDER); return [];",
  // What another call is handed decides nothing here.
  'if (allows(id || "none") && found.ok) return wrap(found); return [];',
  "if (!found.ok) clean(); else return wrap(found); return [];",
  "return found ? (found.ok ? found.value : []) : [];",
  // Optional chaining and assertions
  "return found?.ok ? found.value : [];",
  `if (!found?.ok) return null; ${REST}`,
  "return found?.ok ? found?.value : [];",
  "return found!.ok ? found!.value : [];",
  "return found !.ok ? found.value : [];",
  "return (found as Found).ok ? found.value : [];",
  "return (found satisfies Found).ok ? found.value : [];",
  "return (found)!.ok ? found.value : [];",
  "return (found as Found | null) !== null && found.ok ? found.value : [];",
  // Comparisons, either way round
  `if (found?.ok !== true) return null; ${REST}`,
  `if (true !== found?.ok) return null; ${REST}`,
  "return false === found.ok ? [] : found.value;",
  "return true === found.ok ? found.value : [];",
  "return false == found.ok ? [] : found.value;",
  "return (found.ok) === false ? [] : found.value;",
  "return !!found.ok ? found.value : [];",
  "return Boolean(found.ok) ? found.value : [];",
  "return !Boolean(found.ok) ? [] : found.value;",
  "if (found !== cached && found.ok) use(found.value);",
  "if (cached === found && found.ok) use(found.value);",
  // What is it?
  'if (typeof found === "object" && found.ok) use(found.value);',
  `if (typeof found === "undefined" || !found.ok) return null; ${REST}`,
  "if (found instanceof Found && found.ok) use(found.value);",
  'if ("value" in found && found.ok) use(found.value);',
  // The value is written, and goes nowhere
  "void found; return found.ok ? found.value : [];",
  "found; return found.ok ? found.value : [];",
  "await found; return found.ok ? found.value : [];",
  "found || clean(); return found.ok ? found.value : [];",
  "found && clean(); return found.ok ? found.value : [];",
  "if ((found ?? null) === null) return null; return found.ok ? found.value : [];",
  "if ((found || cached) && found.ok) use(found.value);",
  "const { value } = found; return found.ok ? value : [];",
  "const { ok, value: order } = found; return found.ok ? order : [];",
  "found = lookUp(id); return found.ok ? found.value : [];",
  "strict && found; return found.ok ? found.value : [];",
  "if (id) { found; } return found.ok ? found.value : [];",
  "if (strict ? found : id) clean(); return found.ok ? found.value : [];",
  "if (strict ? id : found) clean(); return found.ok ? found.value : [];",
  "if (strict) found = first(); else found = second(); return found.ok ? found.value : [];",
  // The answer to a question goes on, and the Result does not
  "note(found != null); return found.ok ? found.value : [];",
  "note(null === found); return found.ok ? found.value : [];",
  "note(!found); return found.ok ? found.value : [];",
  "note(found && id); return found.ok ? found.value : [];",
  "note(found ? 1 : 2); return found.ok ? found.value : [];",
  "note(found || id ? 1 : 2); return found.ok ? found.value : [];",
  "note(typeof found || id); return found.ok ? found.value : [];",
  "note(Boolean(found) || id); return found.ok ? found.value : [];",
  "note(found as Found && id); return found.ok ? found.value : [];",
  "note(found as Found ? 1 : 2); return found.ok ? found.value : [];",
  "note(found as Found === cached); return found.ok ? found.value : [];",
  "note(found as Found != null); return found.ok ? found.value : [];",
  "note(found as unknown as Found === cached); return found.ok ? found.value : [];",
  // A name spelled like it
  "note({ id, found: null }); return found.ok ? found.value : [];",
  "let kept: { id: string, found?: Found }; return found.ok ? found.value : [];",
  // Handed on only where it has succeeded
  "return true === found.ok ? wrap(found) : [];",
  "return false === found.ok ? [] : wrap(found);",
  "return strict || id ? found.ok ? wrap(found) : [] : [];",
  "switch (found.ok) { case false: return []; } return wrap(found);",
  // Other statements
  "switch (found.ok) { case true: return found.value; default: return null; }",
  "switch (found.ok) { case true: return found.value; case false: return null; }",
  "switch (found.ok) { case false: return []; } return found.value;",
  "switch (found.ok) { case true: use(found.value); break; case false: break; }",
  "while (found && found.ok) { use(found.value); found = next(); }",
  "for (let at = 0; found.ok && at < 3; at += 1) use(found.value);",
  "try { if (!found?.ok) return null; return found.value; } finally { close(); }",
  "try { open(); } finally { if (found && found.ok) use(found.value); }",
  // Told to a log, not to the caller
  `if (!found || !found.ok) { logger!.error("the order was not found"); return []; } ${REST}`,
  `if (!found.ok) return logger!.error("the order was not found"); ${REST}`,
  `if (!found.ok) return this.logger!.warn("the order was not found"); ${REST}`,
];

/** The failure goes on: to the caller, a call, a store or another value. */
const HANDED_ON: readonly string[] = [
  // Returned, thrown, yielded
  `if (!found.ok) return found; ${REST}`,
  `if (!found || !found.ok) return found; ${REST}`,
  "return found.ok ? found.value : found;",
  "return !found.ok ? found : found.value;",
  `if (!found.ok) return (found); ${REST}`,
  `if (!found.ok) return (found ?? NONE); ${REST}`,
  `if (!found.ok) return found as Failure; ${REST}`,
  `if (!found.ok) return found satisfies Failure; ${REST}`,
  `if (!found.ok) return found!; ${REST}`,
  `if (!found.ok) return await found; ${REST}`,
  `if (!found.ok) return found ?? NONE; ${REST}`,
  `if (!found.ok) return found || NONE; ${REST}`,
  `if (!found.ok) return NONE ?? found; ${REST}`,
  `if (!found.ok) return strict && found; ${REST}`,
  `if (!found.ok) return strict ? found : NONE; ${REST}`,
  `if (!found.ok) return strict ? NONE : found; ${REST}`,
  `if (!found.ok) return typeof found === "object" ? found : NONE; ${REST}`,
  `if (!found.ok) throw found; ${REST}`,
  `if (!found.ok) yield found; ${REST}`,
  // Passed
  `if (!found.ok) report(found); ${REST}`,
  `if (!found.ok) report(id, found); ${REST}`,
  `if (!found.ok) report?.(found); ${REST}`,
  `if (!found.ok) report(found!, id); ${REST}`,
  `if (!found.ok) report(found as Failure, id); ${REST}`,
  `if (!found.ok) await report(found); ${REST}`,
  `if (!found.ok) void report(found); ${REST}`,
  `if (!found.ok) logger!.error(found); ${REST}`,
  `if (!found.ok) report(found ?? NONE); ${REST}`,
  "!found.ok && report(found); return found.value;",
  "found.ok || report(found); return found.value;",
  `if (!found.ok) seen.push(new Box(found)); ${REST}`,
  // Stored
  `if (!found.ok) last = found; ${REST}`,
  `if (!found.ok) this.last = found; ${REST}`,
  `if (!found.ok) last ??= found; ${REST}`,
  `if (!found.ok) seen[value] = found; ${REST}`,
  "const kept = found; return found.ok ? found.value : render(kept);",
  "const { error } = found; return found.ok ? found.value : render(error);",
  "const { ok, ...rest } = found; return found.ok ? found.value : render(rest);",
  // Put in another value
  `if (!found.ok) return [found]; ${REST}`,
  `if (!found.ok) return [NONE, found]; ${REST}`,
  `if (!found.ok) return [...found]; ${REST}`,
  `if (!found.ok) return { found }; ${REST}`,
  `if (!found.ok) return { id, found }; ${REST}`,
  `if (!found.ok) return { cause: found }; ${REST}`,
  `if (!found.ok) return { ...found, id }; ${REST}`,
  "if (!found.ok) return `not ${found}`; return found.value;",
  // Kept by a function
  `if (!found.ok) later(() => found); ${REST}`,
  `if (!found.ok) later(() => { return found; }); ${REST}`,
  // Its error read
  "return found.ok ? found.value : render(found.error);",
  "return found?.ok ? found.value : render(found?.error);",
  "return found.ok ? found.value : render(found!.error);",
  "return found.ok ? found.value : render((found as Failure).error);",
  'return found.ok ? found.value : render(found["error"]);',
  "if (found && !found.ok) report(found.error); return found?.value;",
  // Still a failure, in the code's own words: past the guard there is nothing, or a success
  "if (found !== null && !found.ok) return err(NO_ORDER); return found?.value;",
  "if (null != found && !found.ok) throw new Error('no such order'); return found?.value;",
  "if (found && !found.ok) return err(NO_ORDER); return found?.value;",
  "if (Boolean(found) && !found.ok) return err(NO_ORDER); return found?.value;",
  "if (strict || (found !== null && !found.ok)) return err(NO_ORDER); return found?.value;",
  "if (found !== null && (!found.ok || strict)) return err(NO_ORDER); return found?.value;",
  "if (found === undefined || found.ok) return found?.value; return err(NO_ORDER);",
  `if (!found || !found.ok) return err(NO_ORDER); ${REST}`,
  "if (found !== null || found.ok) return wrap(found); return null;",
  "if (found !== null && found !== undefined && !found.ok) return err(NO_ORDER); return found?.value;",
  "switch (found.ok) { case true: return found.value; case false: default: throw new Error('no such order'); }",
  "switch (found.ok) { case true: return found.value; case false: throw new Error('no such order'); default: return null; }",
  "switch (found.ok) { case true: switch (strict) { case false: return null; default: return found.value; } case false: throw new Error('no such order'); }",
  "switch (found.ok) { case false: clean(); break; case true: break; } return wrap(found);",
  'if (found["error"]) clean(); return found.ok ? found.value : [];',
  // Other statements
  "switch (found.ok) { case true: return found.value; case false: return found; }",
  "switch (found.ok) { case true: return found.value; default: throw new Error('no such order'); }",
  "switch (found.ok) { case false: return report(found.error); } return found.value;",
  "for (const part of found) use(part); return found.ok ? found.value : [];",
  "try { if (!found.ok) return null; return found.value; } finally { close(found); }",
];

/** A function whose lists are parameters. */
const ofLists = (body: string): string => `function split(rows: Rows, input: Input, output: Input) { ${body} }`;
/** What reads the failures of `rows`, and what keeps only its successes. */
const FAILURES = "return rows.filter((row) => !row.ok);";
const SUCCESSES = "return rows.flatMap((row) => row.ok ? [row.value] : []);";

/** Whole files, and the keys each is reported under. */
const FILES: readonly (readonly [source: string, expected: readonly string[]])[] = [
  // Loops and callbacks
  ["for (const row of rows) { if (!row || !row.ok) continue; use(row.value); }", ["row.ok"]],
  ["rows.map((row) => row && row.ok ? row.value : null);", ["row.ok"]],
  ["rows.map(async (row) => (row.ok ? row.value : null));", ["row.ok"]],
  ["rows.map(async row => row.ok ? row.value : null);", ["row.ok"]],
  ["rows.forEach(async(row) => { if (row.ok) use(row.value); });", ["row.ok"]],
  ["rows.forEach(async(row) => { if (!row.ok) await report(row); else use(row.value); });", []],
  [ofLists("rows.map(async(row) => (row.ok ? row.value : null)); rows.map(async (row) => row.ok ? null : row.error);"), []],
  [ofLists("rows.map(async row => row.ok ? row.value : null); rows.filter((row) => !row.ok);"), []],
  [ofLists("rows.map(function (row) { return row.ok ? row.value : null; }); rows.filter((row) => !row.ok);"), []],
  [ofLists("input.rows.flatMap((row) => row.ok ? [row.value] : []); input.rows.filter((row) => !row.ok);"), []],
  [ofLists("for (const row of input.rows) { if (row.ok) use(row.value); } input.rows.filter((row) => !row.ok);"), []],
  [ofLists("for (const row of input.rows) { if (row.ok) use(row.value); } output.rows.filter((row) => !row.ok);"), ["row.ok"]],
  [ofLists("input.rows.flatMap((row) => row.ok ? [row.value] : []); input.lines.filter((row) => !row.ok);"), ["row.ok"]],
  // One list's failures say nothing of another's of the same name: the binding tells them apart, and these names show none
  [`function bad({ rows }: Input) { ${FAILURES} } function good({ rows }: Input) { ${SUCCESSES} }`, ["row.ok"]],
  ["const bad = ({ rows }: Input) => rows.filter((row) => !row.ok); const good = ({ rows }: Input) => rows.flatMap((row) => row.ok ? [row.value] : []);", ["row.ok"]],
  [`function bad() { const { rows } = read(1); ${FAILURES} } function good() { const { rows } = read(2); ${SUCCESSES} }`, ["row.ok"]],
  [`function bad() { const [rows] = read(1); ${FAILURES} } function good() { const [rows] = read(2); ${SUCCESSES} }`, ["row.ok"]],
  [`class Bad { run() { ${FAILURES.replace("rows", "this.rows")} } } class Good { run() { ${SUCCESSES.replace("rows", "this.rows")} } }`, ["row.ok"]],
  ["class Bad { run() { for (const row of this.rows) if (!row.ok) log(row.error); } } class Good { run() { for (const row of this.rows) if (row.ok) use(row.value); } }", ["row.ok"]],
  [`function bad({ rows }: Input) { ${FAILURES} } function good(rows: Rows) { ${SUCCESSES} }`, ["row.ok"]],
  // The price: a split of such a list is reported in the one function or class too
  [`function split({ rows }: Input) { log(rows.filter((row) => !row.ok)); ${SUCCESSES} }`, ["row.ok"]],
  [`function split() { const { rows } = read(); log(rows.filter((row) => !row.ok)); ${SUCCESSES} }`, ["row.ok"]],
  ["class Split { run() { this.rows.filter((row) => !row.ok); return this.rows.flatMap((row) => row.ok ? [row.value] : []); } }", ["row.ok"]],
  // A list bound around two functions is one list
  [`const rows = read(); function bad() { ${FAILURES} } function good() { ${SUCCESSES} }`, []],
  // A destructured name is not seen to hide an outer one: its uses count as the outer one's, and silence it
  [`const rows = read(); function bad({ rows }: Input) { ${FAILURES} } function good() { ${SUCCESSES} }`, []],
  ["const found = lookUp(); function tell({ found }: Input) { log(found.error); } export const order = found.ok ? found.value : null;", []],
  ["read(1).flatMap((row) => row.ok ? [row.value] : []); read(2).filter((row) => !row.ok);", ["row.ok"]],
  // Two calls give two lists, and two functions' parameters are two inputs
  ["read().flatMap((row) => row.ok ? [row.value] : []); read().filter((row) => !row.ok);", ["row.ok"]],
  [
    "function bad(input: Input) { return input.rows.filter((row) => !row.ok); } function good(input: Input) { return input.rows.flatMap((row) => row.ok ? [row.value] : []); }",
    ["row.ok"],
  ],
  // A ternary's `:` is no return type, and a return type's is no ternary's
  ["export const use = strict ? NONE : (found: Found): Order | null => (found.ok ? found.value : null);", ["found.ok"]],
  ["export const all = strict ? { use(found: Found): Order | null { return found.ok ? found.value : null; } } : NONE;", ["found.ok"]],
  ["const found = lookUp(); export const order = strict ? (found) : () => (found.ok ? found.value : null);", []],
  ["const found = lookUp(); export const order = strict ? (id) : () => (found.ok ? found.value : null);", ["found.ok"]],
  ["function use(found: Found): Order | null { return found && found.ok ? found.value : null; }", ["found.ok"]],
  ["function use(found?: Found) { return found && found.ok ? found.value : null; }", ["found.ok"]],
  // Promise handlers
  ["load().catch(() => null);", [".catch()"]],
  ["load().catch(async () => null);", [".catch()"]],
  ["load().catch(async() => null);", [".catch()"]],
  ["load().catch(_ => null);", [".catch()"]],
  ["load().catch(async error => null);", [".catch()"]],
  ["load().catch(function () { return null; });", [".catch()"]],
  ["load().catch((error) => ({ error: null }));", [".catch()"]],
  ["load().then(show, async() => null);", [".then()"]],
  ["load().catch((error) => ({ error }));", []],
  ["load().catch((error) => ({ cause: error }));", []],
  ["load().catch(async(error) => report(error));", []],
  ["load().catch(report);", []],
  ["load().then(show);", []],
  // Code that is still being written
  ["{ load().catch((", []],
  ["load().catch(() => null", []],
  ["let found = lookUp(); switch (found.ok) clean(); case true: use(found.value);", []],
  // Catch clauses, and a method that is called `catch`
  ["class Attempt { catch(error: unknown) { clean(); } }", []],
  ["try { load(); } catch { clean(); }", ["catch"]],
  ["try { load(); } catch (error) { state = { error: null }; }", ["catch"]],
  ["try { load(); } catch (error) { return { id, error: null }; } finally { close(); }", ["catch"]],
  ["try { load(); } catch (error) { let kept: { error?: string } = {}; }", ["catch"]],
  ["try { load(); } catch (error) { clean(); } try { save(); } catch (error) { log(error); }", ["catch"]],
  // A callback's own name inside the clause is not told from the caught one, and counts as its use
  ["try { load(); } catch (error) { seen.forEach((error) => log(error)); }", []],
  ["try { load(); } catch (error) { return { error }; }", []],
  ["try { load(); } catch (error) { return strict ? error : null; }", []],
  ["try { load(); } catch (error) { if (error instanceof Missing) return null; throw NEW; }", []],
  ["try { load(); } catch (cause) { throw cause; } finally { close(); }", []],
];

/** Drops the text does not show. Each is silent; none is a guarantee. */
const LIMITS: readonly (readonly [why: string, body: string])[] = [
  ["the tag is destructured", "const { ok, value } = found; return ok ? value : [];"],
  ["the test is itself an arm of a ternary", "return (found ? found.ok : false) ? found.value : [];"],
  ["the test is one of a list of answers", "return [strict, found.ok].every(Boolean) ? found.value : [];"],
  ["the tag is read by its quoted name", 'return found["ok"] ? found.value : [];'],
  ["the answer is kept under a name", "const good = found.ok; return good ? found.value : [];"],
  ["the test is a `case` of a `switch (true)`", "switch (true) { case found.ok: return found.value; default: return null; }"],
  ["a predicate takes the whole value", "if (isMissing(found)) return null; return found.ok ? found.value : [];"],
  ["the copy it is kept under is never used", "const kept = found; return found.ok ? found.value : [];"],
  ["the property read is no error", "log(found.took); return found.ok ? found.value : [];"],
  ["a name a method is called on is no Result", "found.close(); return found.ok ? found.value : [];"],
];

/** The other side of reading text: these hand a failure on, and are reported. A waiver or a clearer spelling answers it. */
const NOISE: readonly (readonly [why: string, body: string])[] = [
  ["the Result is handed on by the assignment that binds it", "note(found = lookUp(id)); return found.ok ? found.value : [];"],
  ["the failure returned stands under a name",`const refusal = err(NO_ORDER); if (!found.ok) return refusal; ${REST}`],
];

describe("the spellings of a dropped and of a handed-on failure", () => {
  it.each(DROPPED)("reports: %s", (body) => {
    expect(keys(after(body))).toEqual(["found.ok"]);
  });

  it.each(HANDED_ON)("lets through: %s", (body) => {
    expect(keys(after(body))).toEqual([]);
  });

  it.each(FILES)("reads: %s", (source, expected) => {
    expect(keys(source)).toEqual(expected);
  });

  it.each(LIMITS)("the limits: silent when %s", (_why, body) => {
    expect(keys(after(body))).toEqual([]);
  });

  it.each(NOISE)("the limits: reported although %s", (_why, body) => {
    expect(keys(after(body))).toEqual(["found.ok"]);
  });

  it("reads every one of them cut off anywhere, as a file is while it is written", () => {
    const sources = [...[...DROPPED, ...HANDED_ON].map(after), ...FILES.map(([source]) => source)];
    for (const source of sources) {
      for (let end = 0; end < source.length; end += 1) expect(() => keys(source.slice(0, end)), source.slice(0, end)).not.toThrow();
    }
  });
});

describe("a question about a Result", () => {
  const question = fc.constantFrom(
    "found", "!!found", "found !== undefined", "null != found", 'typeof found === "object"', "found instanceof Found",
    '"value" in found', "Boolean(found)", "(found)", "(found as Found) !== null", "found! !== null",
  );
  const handOver = fc.constantFrom("report(found);", "last = found;", "seen.push({ found });", "log(`${found}`);", "report(found.error);");

  it("never reads its failure, however many are asked, and handing it on always does", () => {
    fc.assert(
      fc.property(fc.array(question, { minLength: 1, maxLength: 4 }), handOver, (questions, handed) => {
        const drop = `return ${[...questions, "found.ok"].join(" && ")} ? found.value : [];`;
        expect(keys(after(drop))).toEqual(["found.ok"]);
        expect(keys(after(`${handed} ${drop}`))).toEqual([]);
      }),
    );
  });
});
