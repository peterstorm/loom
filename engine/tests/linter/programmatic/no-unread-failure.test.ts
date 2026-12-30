import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  detectedUnreadFailureKeys,
  handler,
  FIX_HINT,
  RULE_NAME,
} from "../../../src/linter/programmatic/no-unread-failure";
import type { Baseline } from "../../../src/linter/programmatic/baseline";

const FILE = "src/orders.ts";
const keys = (source: string, file = FILE): readonly string[] => detectedUnreadFailureKeys(source, file);
const lines = (source: string, baseline: Baseline = []): readonly number[] =>
  handler(source, FILE, { baseline, projectRoot: null }).map(({ line }) => line);

/** The body of a function that binds `found` to a Result. */
const after = (body: string): string => `function load(id: string) {\n  const found = lookUp(id);\n  ${body}\n}\n`;

describe("a Result whose failure is dropped", () => {
  it.each([
    ["a ternary with an empty fallback", "return found.ok ? found.value : [];"],
    ["the same, negated", "return !found.ok ? [] : found.value;"],
    ["the same, compared", "return found.ok === false ? [] : found.value;"],
    ["the same, compared unequal", "return found.ok !== true ? [] : found.value;"],
    ["the same, in parentheses", "return !(found.ok) ? [] : found.value;"],
    ["a guard that leaves with a success", "if (!found.ok) return null;\n  return found.value;"],
    ["a guard with a block", "if (!found.ok) {\n    clean();\n    return null;\n  }\n  return found.value;"],
    ["an if without an else", "if (found.ok) use(found.value);"],
    ["an else that does not look", "if (found.ok) { use(found.value); } else { useDefault(); }"],
    ["a conjunction kept as a value", "const open = found.ok && found.value.open;\n  return render(open);"],
    ["a conjunction handed to a function that is returned", "return render(found.ok && found.value.open);"],
    ["a conjunction in a ternary's condition", "return found.ok && found.value !== null ? parse(found.value) : null;"],
    ["a disjunction kept as a value", "const shut = !found.ok || found.value.shut;\n  return render(shut);"],
    ["a conjunction returned by a callback, not by the function that holds it", "return rows.find((row) => found.ok && row.id === found.value);"],
    ["a guard that says something and goes on", "if (!found.ok) log('no such order');\n  return [];"],
    ["a guard that leaves with a success, after another failing one", "if (!id) throw new Error('no id');\n  if (!found.ok) return [];\n  return found.value;"],
    ["a block that fails on one way out only", "if (!found.ok) {\n    if (strict) { throw new Error('no such order'); }\n    return [];\n  }\n  return found.value;"],
    ["a success after which the failure falls through", "if (found.ok) return found.value;\n  return [];"],
    ["another payload read only in success", "return found.ok ? sweep(found.root) : [];"],
    ["the whole value passed on only in success", "return found.ok ? wrap(found) : null;"],
    ["code without semicolons", "if (!found.ok) return null\n  return found.value"],
    ["a payload read before the test", "log(found.value);\n  return found.ok ? found.value : [];"],
    ["the other payload read before the test", "log(found.data);\n  return found.ok ? found.data : [];"],
    ["the whole value in the last arm of a ternary inside the success", "return found.ok ? ready ? 1 : wrap(found) : null;"],
    ["the whole value after an else that leaves", "if (found.ok) { use(found.value); } else { return null; }\n  return wrap(found);"],
    ["the whole value on the next line of an expression that goes on", "return !found.ok ? null : id\n    in index(found);"],
    ["a key spelled like the name", "return found.ok ? found.value : { found: null };"],
    ["a conjunction returned by a callback's own block", "return rows.find((row) => { return found.ok && row.id === found.value; });"],
    ["a branch with two ways out, one of them no failure", "if (!found.ok) {\n    if (strict) throw new Error('no such order');\n    return [];\n  }\n  return found.value;"],
    ["an optional member and a default in the success", "return found.ok ? found.value?.id ?? 'none' : [];"],
    ["a guard that ends the process", "if (!found.ok) process.exit(0);\n  return wrap(found);"],
    ["a name a callback takes for itself, and passes on", "rows.forEach((found) => log(found));\n  return found.ok ? found.value : [];"],
  ])("reports %s", (_name, body) => {
    expect(keys(after(body))).toEqual([`${FILE}::found.ok`]);
  });

  it("reads the `success` tag as it reads `ok`", () => {
    expect(keys("const parsed = schema.safeParse(raw);\nexport const order = parsed.success ? parsed.data : null;\n")).toEqual([
      `${FILE}::parsed.success`,
    ]);
  });

  it.each([
    ["a function's parameter", "function use(found: Found) { return found.ok ? found.value : null; }"],
    ["a defaulted parameter", "function use(tree: string, found: Found = find()): Order | null {\n  if (!found.ok) return null;\n  return found.value;\n}"],
    ["an arrow's parameter", "const use = (found: Found): Order | null => (found.ok ? found.value : null);"],
    ["an arrow's bare parameter", "const all = results.map(found => found.ok ? found.value : null);"],
    ["a loop's name", "for (const found of results) {\n  if (found.ok) use(found.value);\n}"],
    ["the parameter of a function with an arrow among its result's type arguments", "function use(found: Found): Result<() => Order, Fault> { return found.ok ? found.value : null; }"],
    ["a loop's name past a `continue`", "for (const found of results) {\n  if (!found.ok) continue;\n  use(found);\n}"],
    ["a loop's name past a `break`", "for (const found of results) {\n  if (!found.ok) break;\n  use(found);\n}"],
    ["the parameter of a function with two type arguments in its result", "function use(found: Found): Result<Order, Fault> { return found.ok ? found.value : null; }"],
    ["a loop's name, and not another one after the loop", "for (const found of results) {\n  if (found.ok) use(found.value);\n}\nlog(found);"],
    ["a name tested by a `while`", "let found = next();\nwhile (found.ok) { use(found.value); found = next(); }"],
    ["a name assigned again", "let found = next();\nfound = next();\nexport const order = found.ok ? found.value : null;"],
  ])("follows %s", (_name, source) => {
    expect(keys(source)).toEqual([`${FILE}::found.ok`]);
  });

  it("reports each binding once, at its first test", () => {
    const source = after("if (!found.ok) clean();\n  return found.ok ? found.value : null;");
    expect(lines(source)).toEqual([3]);
  });

  it("judges two bindings of one name apart", () => {
    const source = `${after("return found.ok ? found.value : [];")}${after("return found.ok ? found.value : report(found.error);")}`;
    expect(lines(source)).toEqual([3]);
  });

  it("finds a name in every function that binds it, parameter or constant, in any order", () => {
    const constant = after("return found.ok ? found.value : [];");
    const parameter = "function use(found: Found) { return found.ok ? found.value : null; }\n";
    expect(lines(`${parameter}${constant}${constant}`)).toEqual([1, 4, 8]);
    expect(lines(`${constant}${constant}${parameter}`)).toEqual([3, 7, 9]);
  });
});

/** Review of loom#598: every bare name counted as the whole value going on, so asking whether there is a Result silenced the rule. */
describe("a Result that may not be there", () => {
  it("is still reported when code only asks whether it is there", () => {
    for (const body of [
      "if (!found || !found.ok) return null;\n  return found.value;",
      "return found !== undefined && found.ok ? found.value : [];",
      "return found && found.ok ? found.value : [];",
    ]) expect(keys(after(body)), body).toEqual([`${FILE}::found.ok`]);
  });
});

describe("a Result whose failure is read", () => {
  it.each([
    ["its error where the test is compared with false", "return found.ok === false ? report(found.error) : found.value;"],
    ["its error where the test is compared unequal to true", "return found.ok !== true ? report(found.error) : found.value;"],
    ["its error where the test is negated twice", "return !!found.ok ? found.value : report(found.error);"],
    ["its error where the test is negated in parentheses", "return !(found.ok) ? report(found.error) : found.value;"],
    ["its error after a block that does not leave", "if (!found.ok) { clean(); }\n  log(found.error);\n  return null;"],
    ["its error after a block that leaves only sometimes", "if (!found.ok) {\n    if (strict) return null;\n    clean();\n  }\n  return report(found.error);"],
    ["its error after a guard that asks something else first", "if (ready && !found.ok) return null;\n  return report(found.error);"],
    ["its error in a branch something else also opens", "if (forced || found.ok) return use(found.error);\n  return null;"],
    ["its error on the line after a success, without semicolons", "if (found.ok) use(found.value)\n  log(found.error)"],
    ["the same after a line that ends in a string", "if (found.ok) label = 'fine'\n  log(found.error)"],
    ["its error after its test was handed to a function", "if (accepts(!found.ok)) return null;\n  return found.error;"],
    ["its error in the failed arm", "return found.ok ? found.value : report(found.error);"],
    ["its error past an optional member", "return found.ok ? found.value?.id : report(found.error);"],
    ["its error past a default", "return found.ok ? found.value ?? NONE : report(found.error);"],
    ["its error under another name", "if (!found.ok) throw new Error(found.reason);\n  return found.value;"],
    ["its error in a template", "if (!found.ok) throw new Error(`no order: ${found.error}`);\n  return found.value;"],
    ["its error in an else", "if (found.ok) { use(found.value); } else { log(found.error); }"],
    ["its error after a success that leaves", "if (found.ok) return found.value;\n  log(found.error);\n  return null;"],
    ["the whole value returned", "if (!found.ok) return found;\n  return found.value;"],
    ["the whole value spread", "return found.ok ? found.value : { ...found };"],
    ["the whole value in shorthand", "return found.ok ? found.value : { found };"],
    ["the whole value passed before the test", "log(found);\n  return found.ok ? found.value : [];"],
    ["its error in a later guard", "if (found.ok && ready) return found.value;\n  if (!found.ok) log(found.error);\n  return null;"],
    ["its error after an else-if that leaves", "if (skip) { note(); } else if (!found.ok) return null;\n  return found.error;"],
    ["its error past an `or`, where success is not proven", "return found.ok || forced ? use(found.error) : null;"],
  ])("allows %s", (_name, body) => {
    expect(keys(after(body))).toEqual([]);
  });

  it.each([
    ["a bare question, answered to the caller", "return found.ok;"],
    ["an object with methods", "if (!found.ok) return null;\n  return found.json();"],
    ["a name never tested", "return found.value;"],
  ])("does not judge %s", (_name, body) => {
    expect(keys(after(body))).toEqual([]);
  });

  it.each([
    ["an arrow that yields a template", "rows.map((found) => `${found.ok ? 'fine' : 'not'}: ${found.error}`);"],
    ["the same with a bare parameter", "rows.map(found => `${found.ok ? 'fine' : 'not'}: ${found.error}`);"],
  ])("sees the whole of %s", (_name, source) => {
    expect(keys(source)).toEqual([]);
  });

  it("reads no code in strings, comments or template text", () => {
    expect(keys(after("// return found.ok ? found.value : [];\n  return 'found.ok ? 1 : 2' + `found.ok ? 1 : 2`;"))).toEqual([]);
  });
});

describe("an unread failure that is not dropped", () => {
  it.each([
    ["throws", "if (!found.ok) throw fault;\n  return found.value;"],
    ["throws in a block", "if (!found.ok) {\n    clean();\n    throw new Error('x');\n  }\n  return found.value;"],
    ["returns a value tagged `ok: false`", "if (!found.ok) return { ok: false, error: NOT_FOUND };\n  return found.value;"],
    ["returns a value tagged `success: false`", "if (!found.ok) return { success: false, error: NOT_FOUND };\n  return found.value;"],
    ["returns a `left`", "return found.ok ? found.value : left(NOT_FOUND);"],
    ["throws in an else", "if (found.ok) { use(found.value); } else { throw new Error('no such order'); }"],
    ["fails whichever way a wider condition comes out", "return !found.ok && strict ? err(NOT_FOUND) : err(NOT_ALLOWED);"],
    ["returns a constructor's failure","return found.ok ? found.value : err(NOT_FOUND);"],
    ["returns a named rejection", "if (!found.ok || found.value.shut) return rejectOrder(id);\n  return found.value;"],
    ["returns a failure named at its end", "return found.ok ? found.value : parseErr(id);"],
    ["returns that something is unavailable", "return found.ok ? found.value : orderUnavailable(id);"],
    ["returns a failure whose name only begins like a handler's", "return found.ok ? found.value : onlineError(id);"],
    ["returns the same under the one word", "return found.ok ? found.value : unavailable(id);"],
    ["returns an error object","return found.ok ? found.value : new OrderError(id);"],
    ["says it in words", "return found.ok ? found.value : { kind: 'unreadable', why: 'the order could not be read' };"],
    ["says it in a template", "if (!found.ok) return `${id}: no such order`;\n  return found.value;"],
    ["fails after the success left", "if (found.ok) return found.value;\n  throw new Error('no such order');"],
    ["fails, and is asked again where it has succeeded", "if (!found.ok) return err(NOT_FOUND);\n  return found.ok ? found.value : [];"],
  ])("allows a branch that %s", (_name, body) => {
    expect(keys(after(body))).toEqual([]);
  });

  it.each([
    ["a word that only begins like a failure", "return found.ok ? found.value : errands(id);"],
    ["a question about a failure", "return found.ok ? found.value : isInvalid(id);"],
    ["a method that is only spelled like a failure", "return found.ok ? found.value : queue.fail(id);"],
    ["what a failure's handler answers", "return found.ok ? found.value : handleError(id);"],
    ["what an event's handler answers", "return found.ok ? found.value : onFailure(id);"],
    ["whether there is a failure", "return found.ok ? found.value : hasFailed(id);"],
    ["the same, spelled with an underscore", "return found.ok ? found.value : on_Error(id);"],
    ["one word", "return found.ok ? found.value : 'none';"],
    ["a comment that says it", "return found.ok ? found.value : /* the order could not be read */ null;"],
  ])("still reports a branch that yields %s", (_name, body) => {
    expect(keys(after(body))).toEqual([`${FILE}::found.ok`]);
  });

  it.each([
    ["a function that returns the test", after("return found.ok && found.value.open;")],
    ["the same with the test last", after("return ready && !closed && found.ok;")],
    ["the same, negated", after("return !found.ok || found.value.shut;")],
    ["an arrow that returns it of its parameter", "const open = (found: Found): boolean => found.ok && found.value.open;"],
    ["the same in parentheses", after("return (found.ok && found.value.open);")],
    ["an arrow that returns it in parentheses", "const open = (found: Found): boolean => (found.ok && found.value.open);"],
    ["a function that returns it from a nested block", after("if (ready) {\n    return found.ok && found.value.open;\n  }\n  return false;")],
  ])("allows %s: its caller asked whether", (_name, source) => {
    expect(keys(source)).toEqual([]);
  });

  it.each([
    ["a callback that reads the failures", "report(rows.flatMap((row) => row.ok ? [] : [row.error]));"],
    ["a loop that reads them", "for (const row of rows) {\n    if (!row.ok) log(row.error);\n  }"],
    ["a search for the first failure", "const bad = rows.find((row) => !row.ok);\n  if (bad !== undefined) return bad;"],
  ])("allows a list's successes beside %s", (_name, other) => {
    expect(keys(`function all(rows: Rows) {\n  ${other}\n  return rows.flatMap((row) => row.ok ? [row.value] : []);\n}`)).toEqual([]);
  });

  it("still reports a list's successes when only another list's failures are read", () => {
    const source = "function all(rows: Rows, others: Rows) {\n  report(others.flatMap((row) => row.ok ? [] : [row.error]));\n  return rows.flatMap((row) => row.ok ? [row.value] : []);\n}";
    expect(lines(source)).toEqual([3]);
  });

  it("reports a list's successes and the loop beside them that skips the failures", () => {
    const source = "function all(rows: Rows) {\n  for (const row of rows) { if (!row.ok) continue; use(row.value); }\n  return rows.flatMap((row) => row.ok ? [row.value] : []);\n}";
    expect(lines(source)).toEqual([2, 3]);
  });

  it("tells two lists of one name apart by their function", () => {
    const reads = "function told(rows: Rows) { return rows.flatMap((row) => row.ok ? [] : [row.error]); }";
    const drops = "function kept(rows: Rows) { return rows.flatMap((row) => row.ok ? [row.value] : []); }";
    expect(lines(`${reads}\n${drops}\n`)).toEqual([2]);
  });

  it.each([
    ["a catch clause that throws its own", "try { run(); } catch { throw new Error('no run'); }"],
    ["a catch clause that returns its own", "try { run(); } catch (cause) { return err(NO_RUN); }"],
    ["a promise's handler that throws its own", "await run().catch(() => { throw new Error('no run'); });"],
    ["a promise's handler that yields its own", "await run().catch(() => failure(NO_RUN));"],
    ["a promise's async handler that yields its own", "await run().catch(async () => failure(NO_RUN));"],
    ["a rejection made anew", "await run().catch(() => Promise.reject(NO_RUN));"],
    ["a failure named by its namespace", "await run().catch(() => Either.left(NO_RUN));"],
    ["a failure of the object's own", "try { run(); } catch { return this.fail(NO_RUN); }"],
    ["a failure in a resolved promise", "await run().catch(() => Promise.resolve(err(NO_RUN)));"],
    ["a frozen failure", "await run().catch(() => Object.freeze({ kind: 'unread', why: 'the order could not be read' }));"],
  ])("allows %s", (_name, source) => {
    expect(keys(source)).toEqual([]);
  });

  it("reports a catch with a way out that is no failure", () => {
    for (const body of [
      "if (strict) throw new Error('no run');",
      "if (optional) { return []; } throw new Error('no run');",
      "if (strict) throw new Error('no run'); continue;",
      "if (strict) throw new Error('no run'); break;",
      "if (strict) throw new Error('no run'); process.exit(0);",
      "for (const row of rows) { throw new Error('no run'); }",
    ]) {
      expect(keys(`for (const id of ids) { try { run(id); } catch { ${body} } }`), body).toEqual([`${FILE}::catch`]);
    }
  });

  it.each([
    ["falls off its end", "if (!found.ok) {\n    if (strict) throw fault;\n    clean();\n  }\n  return [];"],
    ["returns from a nested block", "if (!found.ok) {\n    if (lenient) { return []; }\n    return err(NO_ORDER);\n  }\n  return found.value;"],
  ])("reports a guard that %s", (_name, body) => {
    expect(keys(after(body))).toEqual([`${FILE}::found.ok`]);
  });

  it("reports a failure that is only logged", () => {
    for (const handled of [
      "await save().catch(() => console.error('x'));",
      "await save().catch(() => log.info('save failed'));",
      "await save().catch(() => console.error('the order could not be saved'));",
      "await save().catch(() => logError('the order could not be saved'));",
      "await save().catch(() => log(new OrderError(id)));",
      "await save().catch(() => log('the order was not saved'));",
      "await save().catch(() => print({ ok: false }));",
      "await save().catch(() => this.logger?.error('the order was not saved'));",
      "await save().catch(() => getLogger(name).error('the order was not saved'));",
      "await save().catch(() => auditLog.add('the order was not saved'));",
      "await save().catch(() => process.stderr.write('the order was not saved'));",
      "await save().catch(() => orders.warn('the order was not saved'));",
      "await save().catch(() => done(log('the order was not saved')));",
      "await save().catch(() => log(log('x'), 'the order was not saved'));",
    ]) expect(keys(handled), handled).toEqual([`${FILE}::.catch()`]);
    expect(keys("function f() { try { save(); } catch { return logger.error('save'); } }")).toEqual([`${FILE}::catch`]);
  });

  it.each([
    ["a function with a neutral name", "if (!found.ok) return bad('the scope is not canonical');\n  return found.value;"],
    ["a method that writes no log", "if (!found.ok) return catalog.answer('the scope is not canonical');\n  return found.value;"],
    ["a record handed to a function", "return found.ok ? found.value : frozen({ kind: 'unread', why: 'the order could not be read' });"],
    ["a function whose name only begins like a log's", "return found.ok ? found.value : logical('the order could not be read');"],
    ["a call beside a log call", "return found.ok ? found.value : (log('x'), bad('the order could not be read'));"],
    ["a call before a log call", "return found.ok ? found.value : [bad('the order could not be read'), log('x')];"],
  ])("allows a sentence handed to %s", (_name, body) => {
    expect(keys(after(body))).toEqual([]);
  });

  it.each([
    ["the first", "return strict ? [] : err(NO_ORDER);"],
    ["the last", "return strict ? err(NO_ORDER) : [];"],
    ["the last, in parentheses", "return (strict ? err(NO_ORDER) : []);"],
    ["the last, after a condition in parentheses", "return (strict || lenient) ? err(NO_ORDER) : [];"],
    ["one of a nested ternary", "return strict ? err(NO_ORDER) : lenient ? [] : err(NOT_ALLOWED);"],
    ["one of a ternary in the middle", "return strict ? lenient ? err(NO_ORDER) : [] : err(NOT_ALLOWED);"],
  ])("reports a returned ternary of which an arm is no failure: %s", (_name, returned) => {
    expect(keys(after(`if (!found.ok) ${returned}\n  return found.value;`))).toEqual([`${FILE}::found.ok`]);
    expect(keys(`try { run(); } catch { ${returned} }`)).toEqual([`${FILE}::catch`]);
  });

  it("allows a returned ternary whose every arm fails", () => {
    for (const returned of ["strict ? err(NO_ORDER) : bad('no such order')", "(strict || lenient) ? err(NO_ORDER) : left(NO)","(strict ? err(NO_ORDER) : lenient ? left(NO) : new OrderError(id))"]) {
      expect(keys(`try { run(); } catch { return ${returned}; }`), returned).toEqual([]);
      expect(keys(`await run().catch(() => ${returned});`), returned).toEqual([]);
    }
  });

  it("reports a list's successes beside a callback that picks only the successes", () => {
    for (const other of ["rows.filter((row) => row.ok).length", "rows.some((row) => row.ok)", "rows.filter((row) => row.ok && row.value.open)"]) {
      const source = `function all(rows: Rows) {\n  const n = ${other};\n  return rows.flatMap((row) => row.ok ? [row.value] : []);\n}`;
      expect(lines(source), other).toEqual([3]);
    }
  });

  it.each([
    ["asks for a failure and something more", "rows.some((row) => !row.ok && strict)"],
    ["asks whether every one succeeded", "rows.every((row) => row.ok)"],
    ["reads the failures, its parameter bare", "rows.flatMap(row => row.ok ? [] : [row.error])"],
  ])("allows a list's successes beside a callback that %s", (_name, other) => {
    expect(keys(`function all(rows: Rows) {\n  const n = ${other};\n  return rows.flatMap(row => row.ok ? [row.value] : []);\n}`)).toEqual([]);
  });
});

/** Stated in ADR-0223: what is done with the answer to a test is not followed. */
describe("a test whose answer is kept", () => {
  it.each([
    ["under a name", after("const good = found.ok;\n  return good ? found.value : [];")],
    ["by a filter", "const all = rows.filter((row) => row.ok).map((row) => row.value);"],
  ])("is not judged %s", (_name, source) => {
    expect(keys(source)).toEqual([]);
  });
});

/**
 * The twelve drops review found in this repository, each reduced to its shape.
 * The rule was built from them: seven it reports, five no reader of text can.
 */
describe("the drops review found", () => {
  it.each([
    [
      "#447: a missing sandbox answered with a success",
      "function confine(tree: string, sandbox: Result<Sandbox> = findSandbox()): Result<Launch | null> {\n  if (!sandbox.ok) {\n    rmSync(file, { force: true });\n    return success(null);\n  }\n  return launch(sandbox.value);\n}",
      "sandbox.ok",
    ],
    [
      "#440: an unreadable main root sweeps nothing",
      "function sweep(path: string): Swept {\n  const main = observeRoot(path);\n  return main.ok ? sweepAttempts(main.root, inUse(tasks)) : [];\n}",
      "main.ok",
    ],
    [
      "#440: an unresolved root matches no tree",
      "function holding(directory: string): Tree | undefined {\n  const root = resolveRoot(directory);\n  return trees.value.find(({ path }) => root.ok && path === root.value);\n}",
      "root.ok",
    ],
    ["#444: a failed read is nobody holding", "const held = await exhaustedBy(leader, memory).catch(() => null);", ".catch()"],
    [
      "#561: an unreadable config has no aliases",
      "const aliases = (directory: string): Aliases => {\n  const resolved = aliasesOf(directory);\n  return resolved.ok ? resolved.value : [];\n};",
      "resolved.ok",
    ],
    [
      "#497: an unreadable registration is no registration",
      "function repository(handle: Handle): Repository | null {\n  const stored = handle.readRegistration(LIMIT);\n  const registered = stored.ok && stored.value !== null ? parse(stored.value) : null;\n  return registered === null ? null : registered.repository;\n}",
      "stored.ok",
    ],
    [
      "#534: a refused check reported in a sentence that fits every refusal",
      "function accepted(check: Check, path: string): Parsed<Accepted> {\n  const judged = accept(check);\n  if (judged.ok && check.scope === 'wave') return success(judged.value);\n  const errors: string[] = [];\n  if (!judged.ok) {\n    errors.push(`${path} is not a successful result`);\n  }\n  return failure(errors);\n}",
      "judged.ok",
    ],
  ])("reports %s", (_name, source, key) => {
    expect(keys(source)).toEqual([`${FILE}::${key}`]);
  });

  it.each([
    ["#513: a second field of a success is discarded", "const { workspace } = leave(task, scope).task;"],
    ["#541: the error is read, and judged wrongly", "try { return claim(); } catch (cause) { return takesNoRecord(cause) ? success(NONE) : failure({ reason: describe(cause) }); }"],
    ["#505: the error is told, but not as the kind it is", "try { return probe(); } catch (cause) { return untold(describe(cause)); }"],
    ["#505: an earlier failure is left out of the message", "match(read).with({ kind: 'unread' }, ({ reason }) => untold(reason)).exhaustive();"],
    ["#440: an attempt is skipped with no failure in hand", "const first = attempts.find((attempt) => existsSync(attempt.path));"],
  ])("cannot see %s", (_name, source) => {
    expect(keys(source)).toEqual([]);
  });
});

/** Names that are no keyword and no word the rule gives a meaning to. */
const nameArb = fc.constantFrom("found", "$row", "_answer", "order2", "errors", "okay", "caught");
const layoutArb = fc.constantFrom(" ", "\n", "\n    ", " /* note */ ", " // note\n");
const dropArb = fc.constantFrom("[]", "null", "undefined", "{}", "0", "NONE", "none()", "success(null)");

describe("no-unread-failure, for any name and layout", () => {
  it("reports a drop, and stops once the same branch reads the error", () => {
    fc.assert(fc.property(nameArb, layoutArb, dropArb, fc.boolean(), (name, gap, fallback, negated) => {
      const wrap = (failed: string): string => {
        const arms = negated ? `!${name}.ok${gap}?${gap}${failed}${gap}: ${name}.value` : `${name}.ok${gap}?${gap}${name}.value${gap}: ${failed}`;
        return `function load() {\n  const ${name} = lookUp();\n  return ${arms};\n}\n`;
      };
      expect(keys(wrap(fallback))).toEqual([`${FILE}::${name}.ok`]);
      expect(keys(wrap(`log(${name}.error, ${fallback})`))).toEqual([]);
    }));
  });

  it("a reasoned waiver above the line silences exactly the drop it is written for", () => {
    fc.assert(fc.property(fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }), (waived) => {
      const source = waived
        .map((isWaived, index) => `${isWaived ? "// unread-failure: absent means the default\n" : "\n"}run${index}().catch(() => null);\n`)
        .join("");
      expect(lines(source)).toEqual(waived.flatMap((isWaived, index) => (isWaived ? [] : [index * 2 + 2])));
    }));
  });

  it("answers any cut of a file, however its brackets end up", () => {
    const whole = `${after("if (!found.ok) {\n    return null;\n  }\n  return found.value;")}try { run(); } catch { none(); }\nrows.map((row) => row.ok ? [row.value] : []);\n`;
    fc.assert(fc.property(fc.nat(whole.length), fc.nat(whole.length), (left, right) => {
      expect(() => handler(whole.slice(Math.min(left, right), Math.max(left, right)), FILE)).not.toThrow();
    }));
  });
});

describe("a caught error that is dropped", () => {
  it.each([
    ["no binding", "try { run(); } catch { return null; }", "catch"],
    ["an unused binding", "try { run(); } catch (error) { return null; }", "catch"],
    ["an unused typed binding", "try { run(); } catch (error: unknown) { return null; }", "catch"],
    ["a property spelled like the binding", "try { run(); } catch (error) { return last.error; }", "catch"],
    ["a promise's empty parameter list", "await run().catch(() => null);", ".catch()"],
    ["a promise's unused parameter", "await run().catch((error) => null);", ".catch()"],
    ["a promise's unused bare parameter", "await run().catch(_ => null);", ".catch()"],
    ["a promise's function expression", "await run().catch(function () { return null; });", ".catch()"],
    ["a promise's async handler", "await run().catch(async () => null);", ".catch()"],
    ["a promise's async handler with a block", "await run().catch(async (error) => { return null; });", ".catch()"],
    ["a promise's second handler", "await run().then(use, () => null);", ".then()"],
    ["a promise's second handler after an inline first one", "await run().then((order) => { use(order); }, (error) => null);", ".then()"],
  ])("reports %s", (_name, source, key) => {
    expect(keys(source)).toEqual([`${FILE}::${key}`]);
  });

  it.each([
    ["a used binding", "try { run(); } catch (error) { log(error); }"],
    ["a spread binding", "try { run(); } catch (error) { log({ ...error }); }"],
    ["a destructured error", "try { run(); } catch ({ message }) { log(message); }"],
    ["a try with only a finally", "try { run(); } finally { close(); }"],
    ["a promise's used parameter", "await run().catch((error) => log(error));"],
    ["a promise's named handler", "await run().catch(log);"],
    ["a promise with only a first handler", "await run().then(() => null);"],
    ["a promise's second handler that reads", "await run().then(use, (error) => log(error));"],
    ["a promise's second handler that fails in its own words", "await run().then(use, () => failure(NO_RUN));"],
    ["a promise's second handler passed by name", "await run().then(use, log);"],
    ["a promise's fallback value", "schema.catch([]);"],
  ])("allows %s", (_name, source) => {
    expect(keys(source)).toEqual([]);
  });
});

describe("the waiver", () => {
  const REASON = "// unread-failure: a missing cache only means a cold start";

  it.each([
    ["on its own line above", `${REASON}\nconst x = await run().catch(() => null);\n`],
    ["at the end of the line", `const x = await run().catch(() => null); ${REASON}\n`],
    ["inside the clause", `try { run(); } catch {\n  ${REASON}\n}\n`],
    ["above, with the reason running on", `${REASON}\n// and the next run fills it\nconst x = await run().catch(() => null);\n`],
    ["as a block comment", "/* unread-failure: a missing cache is a cold start */\nconst x = await run().catch(() => null);\n"],
    ["in three words", "const x = await run().catch(() => null); // unread-failure: missing cache expected\n"],
    ["in the else that drops a Result", after(`if (found.ok) {\n    use(found.value);\n  } else {\n    ${REASON}\n    useDefault();\n  }`)],
    ["in the branch that drops a Result or finds none", after(`if (!found || !found.ok) {\n    ${REASON}\n    return null;\n  }\n  return found.value;`)],
    ["in the branch that drops a Result",after(`if (!found.ok) {\n    ${REASON}\n    return null;\n  }\n  return found.value;`)],
  ])("excuses a site %s", (_name, source) => {
    expect(handler(source, FILE)).toEqual([]);
    expect(keys(source)).toEqual([]);
  });

  it.each([["// unread-failure:"], ["// unread-failure: ok"], ["// unread-failure: on purpose"], ["// unread-failure: - - - -"], ["// unread-failure: a b c d"]])(
    "refuses %s: no reason is given",
    (comment) => {
      const [violation, ...rest] = handler(`${comment}\nconst x = await run().catch(() => null);\n`, FILE);
      expect(rest).toEqual([]);
      expect(violation).toMatchObject({ rule: RULE_NAME, line: 1 });
      expect(violation.fixHint).toContain("gives no reason. Say in three words of two or more letters");
    },
  );

  it("reports a waiver that excuses nothing, in a file with no other word of the rule", () => {
    const [violation] = handler(`${REASON}\nrun();\n`, FILE);
    expect(violation).toMatchObject({ rule: RULE_NAME, line: 1 });
    expect(violation.fixHint).toContain("excuses nothing");
  });

  it("excuses only the line it speaks for", () => {
    expect(lines(`a().catch(() => null); ${REASON}\nb().catch(() => null);\n`)).toEqual([2]);
    expect(lines(`${REASON}\na().catch(() => null);\nb().catch(() => null);\n`)).toEqual([3]);
  });

  it("excuses no drop whose failed branch it stands before or after", () => {
    expect(lines(after(`${REASON}\n  clean();\n  if (!found.ok) {\n    return null;\n  }\n  return found.value;`))).toEqual([3, 5]);
    expect(lines(after(`if (!found.ok) {\n    return null;\n  }\n  ${REASON}\n  return found.value;`))).toEqual([3, 6]);
  });

  it("in a nested clause, excuses the inner drop and not the outer one", () => {
    expect(lines(`try { a(); } catch {\n  try { b(); } catch {\n    ${REASON}\n  }\n}\n`)).toEqual([1]);
  });

  it("is no waiver when the marker is only mentioned", () => {
    expect(lines("// see unread-failure: for how to excuse this one\nrun().catch(() => null);\n")).toEqual([2]);
  });
});

describe("the message, the scope and the baseline", () => {
  it("names what is dropped and both ways out", () => {
    const [violation] = handler(after("return found.ok ? found.value : [];"), FILE);
    expect(violation).toMatchObject({ rule: RULE_NAME, file: FILE, line: 3 });
    expect(violation.fixHint).toContain("`found.ok` is tested, and the failure `found` then holds is never read");
    expect(violation.fixHint).toContain(FIX_HINT);
    expect(FIX_HINT).toContain("return it, pass it on");
    expect(FIX_HINT).toContain("// unread-failure: <reason");
  });

  it("exempts test files", () => {
    expect(keys("run().catch(() => null);", "tests/orders.test.ts")).toEqual([]);
  });

  it("spends one entry per site", () => {
    const source = "a().catch(() => null);\nb().catch(() => null);\n";
    expect(lines(source, [`${FILE}::.catch()`])).toEqual([2]);
    expect(lines(source, [`${FILE}::.catch()`, `${FILE}::.catch()`])).toEqual([]);
  });

  it("never lets the baseline hide a waiver without a reason", () => {
    expect(lines("// unread-failure:\nrun().catch(() => null);\n", [`${FILE}::.catch()`])).toEqual([1]);
  });
});
