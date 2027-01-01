import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  DECOMPOSE_FIELDS,
  DECOMPOSE_TASK_FIELDS,
  parseDecomposeEnvelope,
  parseDecomposeInput,
  type DecomposeInput,
  type DecomposeParse,
  type DecomposeTask,
} from "../../src/core/decompose-payload";
import { DEFAULT_TEST_FILE_RULE } from "../fixtures/classified-files";
import { notAJsonObject, wireOf } from "../fixtures/json-wire";

const context = { testFiles: DEFAULT_TEST_FILE_RULE };
const required = { kind: "required" } as const;
const existingTestsSufficient = { regression: required, new_tests: { kind: "waived", reason: "existing-tests-sufficient" } } as const;
const documentationOnly = {
  regression: { kind: "waived", reason: "documentation-only" },
  new_tests: { kind: "waived", reason: "documentation-only" },
} as const;
const generatedArtifact = {
  regression: { kind: "waived", reason: "generated-artifact" },
  new_tests: { kind: "waived", reason: "generated-artifact" },
} as const;

const segment = fc.stringMatching(/^[a-z][a-z0-9-]{0,6}$/);
const sourcePath = fc.tuple(segment, segment).map(([dir, name]) => `src/${dir}/${name}.ts`);
const testPath = fc.tuple(segment, segment).map(([dir, name]) => `src/${dir}/${name}.test.ts`);
const docPath = fc.tuple(segment, segment).map(([dir, name]) => `docs/${dir}/${name}.md`);
const ids = fc.array(fc.integer({ min: 1, max: 99 }).map((n) => `T${n}`), { maxLength: 3 });
const requirementIds = fc.uniqueArray(fc.integer({ min: 1, max: 99 }).map((n) => `FR-${String(n).padStart(3, "0")}`), { maxLength: 2 });

const decomposeTask: fc.Arbitrary<DecomposeTask> = fc.record({
  id: fc.integer({ min: 1, max: 99 }).map((n) => `T${n}`),
  description: fc.string({ minLength: 1 }).filter((text) => text.trim() !== ""),
  agent: fc.constantFrom("code-implementer-agent", "frontend-agent", "ts-test-agent", "security-agent"),
  wave: fc.integer({ min: 1, max: 9 }),
  depends_on: ids,
  spec_anchors: requirementIds,
  spec_contributions: fc.constant([]),
  verification_policy: fc.constantFrom({ regression: required, new_tests: required }, existingTestsSufficient),
  plan_context: fc.string(),
  file_list: fc.uniqueArray(fc.oneof(sourcePath, testPath, docPath), { maxLength: 4 }),
  judged_paths: fc.constant([]),
  plan_obligations: fc.constant([]),
  pinning_waivers: fc.constant([]),
  removed_symbols: fc.constant([]),
  reshaped_types: fc.constant([]),
  deleted_files: fc.constant([]),
  may_change_files: fc.constant([]),
});

const decomposeInput: fc.Arbitrary<DecomposeInput> = fc.record(
  {
    plan_title: fc.string({ minLength: 1 }),
    plan_file: fc.string({ minLength: 1 }),
    spec_file: fc.string({ minLength: 1 }),
    late_contracts: fc.constantFrom([], [{ contract: "CT-1", reason: "Its broker comes in Wave 5" }]),
    tasks: fc.tuple(decomposeTask, fc.array(decomposeTask, { maxLength: 3 })).map(([first, rest]) => [first, ...rest] as const),
  },
);

/** The roster rules are the shell's (`decomposeRosterErrors`); this parse is judged without them. */
const NO_ROSTER_RULES = (): readonly string[] => [];

/** Both steps over one wire value, as decompose admission runs them before its roster rules. */
function decode(wire: unknown): DecomposeParse<DecomposeInput> {
  const envelope = parseDecomposeEnvelope(wire);
  return envelope.ok ? parseDecomposeInput(envelope.value, context, NO_ROSTER_RULES) : envelope;
}

/** One Task field replaced, in the first Task of a payload. */
const withFirstTask = (input: DecomposeInput, patch: Readonly<Record<string, unknown>>): unknown =>
  wireOf({ ...input, tasks: [{ ...input.tasks[0], ...patch }, ...input.tasks.slice(1)] });

const errorsOf = (parsed: DecomposeParse<unknown>): readonly string[] => (parsed.ok ? [] : parsed.errors);

describe("parseDecomposeEnvelope", () => {
  it("admits every valid payload unchanged", () => {
    fc.assert(fc.property(decomposeInput, (input) => {
      const wire = wireOf({ spec_trace_version: 2, ...input });
      expect(parseDecomposeEnvelope(wire)).toEqual({ ok: true, value: wire });
    }));
  });

  it("refuses every JSON value that is not an object", () => {
    fc.assert(fc.property(notAJsonObject, (value) => {
      expect(parseDecomposeEnvelope(value)).toEqual({ ok: false, errors: ["Decompose JSON must be an object"] });
    }));
  });

  it("refuses any field outside the decompose contract, naming each in order, beside every other defect", () => {
    const foreign = fc.uniqueArray(fc.string({ minLength: 1 }).filter((field) => !DECOMPOSE_FIELDS.includes(field) && field !== "__proto__"), { minLength: 1, maxLength: 3 });
    fc.assert(fc.property(decomposeInput, foreign, (input, fields) => {
      const wire = wireOf({ ...input, ...Object.fromEntries(fields.map((field) => [field, true])) });
      expect(decode(wire)).toEqual({
        ok: false,
        errors: [`Decompose JSON contains unsupported field(s): ${[...fields].sort().join(", ")}`],
      });
    }));
  });

  it("refuses a payload with no Task", () => {
    fc.assert(fc.property(decomposeInput, fc.constantFrom<unknown>([], undefined, null, "T1", {}), (input, tasks) => {
      expect(parseDecomposeEnvelope(wireOf({ ...input, tasks }))).toEqual({ ok: false, errors: ["No tasks in decompose JSON"] });
    }));
  });
});

describe("parseDecomposeInput — a Task is admitted only with every field answered (loom#328 B1, B2)", () => {
  it("round-trips every valid input through its wire form", () => {
    fc.assert(fc.property(decomposeInput, (input) => {
      expect(decode(wireOf(input))).toEqual({ ok: true, value: wireOf(input) });
    }));
  });

  it("requires plan_title, plan_file and spec_file, naming each one left out or mistyped", () => {
    fc.assert(fc.property(decomposeInput, fc.constantFrom("plan_title", "plan_file", "spec_file"), (input, field) => {
      const { [field]: _omitted, ...rest } = input;
      expect(errorsOf(decode(wireOf({ ...rest, tasks: input.tasks })))).toEqual([`Missing required field: ${field}`]);
      expect(errorsOf(decode(wireOf({ ...input, [field]: 7 })))).toEqual([`Field '${field}' must be a string`]);
    }));
  });

  it("requires late_contracts, [] included, and names every entry it cannot read (ADR-0227)", () => {
    fc.assert(fc.property(decomposeInput, (input) => {
      const { late_contracts: _omitted, ...rest } = input;
      expect(errorsOf(decode(wireOf(rest)))).toEqual(["Missing required field: late_contracts (use [] when the plan has no late contract)"]);
      expect(errorsOf(decode(wireOf({ ...input, late_contracts: [1, 2] })))).toHaveLength(2);
    }));
  });

  it("hands the roster rules exactly the Tasks that parsed, and reports their errors after every Task's", () => {
    fc.assert(fc.property(decomposeInput, (input) => {
      const seen: string[][] = [];
      const rules = (_envelope: unknown, tasks: readonly { id: string }[]): readonly string[] => {
        seen.push(tasks.map(({ id }) => id));
        return ["roster defect"];
      };
      const [first, ...rest] = input.tasks;
      const { depends_on: _dropped, ...broken } = first;
      const envelope = parseDecomposeEnvelope(wireOf({ ...input, tasks: [broken, ...rest] }));
      if (!envelope.ok) throw new Error("the envelope is admitted");
      const errors = errorsOf(parseDecomposeInput(envelope.value, context, rules));
      expect(seen).toEqual([rest.map(({ id }) => id)]);
      expect(errors[errors.length - 1]).toBe("roster defect");
    }));
  });

  it("refuses every omitted Task field, naming the field and the Task; nothing is defaulted", () => {
    fc.assert(fc.property(decomposeInput, fc.constantFrom(...DECOMPOSE_TASK_FIELDS), (input, field) => {
      const { [field]: _dropped, ...rest } = input.tasks[0] as Readonly<Record<string, unknown>>;
      const errors = errorsOf(decode(wireOf({ ...input, tasks: [rest, ...input.tasks.slice(1)] })));
      const label = field === "id" ? "Task [0]" : `Task ${input.tasks[0].id}`;
      expect(errors.some((error) => error.startsWith(`${label}: `) && error.includes(field))).toBe(true);
    }));
  });

  it("refuses every key outside the exact Task field set, naming the key and the Task", () => {
    const unknownKey = fc.string({ minLength: 1 }).filter((key) =>
      !(DECOMPOSE_TASK_FIELDS as readonly string[]).includes(key) && key !== "__proto__");
    fc.assert(fc.property(decomposeInput, unknownKey, (input, key) => {
      const errors = errorsOf(decode(withFirstTask(input, { [key]: [] })));
      expect(errors).toContain(
        `Task ${input.tasks[0].id}: unknown field ${JSON.stringify(key)}; a decompose Task carries exactly ${DECOMPOSE_TASK_FIELDS.join(", ")}`,
      );
    }));
  });

  it("refuses a misspelled required field twice over: the misspelling and the omission", () => {
    fc.assert(fc.property(decomposeInput, (input) => {
      const { depends_on: dependsOn, ...rest } = input.tasks[0];
      const errors = errorsOf(decode(wireOf({ ...input, tasks: [{ ...rest, depend_on: dependsOn }] })));
      expect(errors).toEqual(expect.arrayContaining([
        expect.stringContaining(`Task ${input.tasks[0].id}: unknown field "depend_on"`),
        `Task ${input.tasks[0].id}: missing required 'depends_on' (use [] when the Task depends on none)`,
      ]));
    }));
  });

  it("refuses execution state a payload pre-stamps, as unknown fields", () => {
    fc.assert(fc.property(decomposeInput, (input) => {
      const forged = withFirstTask(input, { status: "completed", review_status: "passed", test_result: { verdict: "trusted-pass" } });
      const errors = errorsOf(decode(forged));
      for (const field of ["status", "review_status", "test_result"]) {
        expect(errors.some((error) => error.includes(`unknown field "${field}"`))).toBe(true);
      }
    }));
  });

  it("admits an explicit empty answer for every list field and an empty plan_context", () => {
    const empties = { depends_on: [], judged_paths: [], file_list: [], plan_obligations: [], pinning_waivers: [], removed_symbols: [], reshaped_types: [], deleted_files: [], may_change_files: [], spec_anchors: [], spec_contributions: [], plan_context: "" };
    fc.assert(fc.property(decomposeInput, (input) => {
      expect(decode(withFirstTask(input, empties)).ok).toBe(true);
    }));
  });

  it("names every defect of every Task, not only the first", () => {
    fc.assert(fc.property(decomposeInput, (input) => {
      const broken = wireOf({ ...input, tasks: input.tasks.map(({ plan_context: _c, judged_paths: _j, ...task }) => task) });
      expect(errorsOf(decode(broken))).toHaveLength(input.tasks.length * 2);
    }));
  });

  it("refuses a Task field of the wrong type", () => {
    const wrongField = fc.constantFrom<readonly [string, unknown]>(
      ["id", 7],
      ["id", ""],
      ["id", "task-1"],
      ["description", null],
      ["description", " "],
      ["agent", ["code-implementer-agent"]],
      ["agent", "nobody-agent"],
      ["agent", "distill-agent"],
      ["wave", "1"],
      ["wave", 0],
      ["depends_on", "T1"],
      ["depends_on", null],
      ["depends_on", [1]],
      ["spec_anchors", "FR-001"],
      ["spec_contributions", [null]],
      ["plan_context", 7],
      ["plan_context", null],
      ["verification_policy", null],
      ["verification_policy", { regression: required }],
      ["verification_policy", { regression: required, new_tests: { kind: "waived", reason: "legacy-new-tests-required-false" } }],
      ["file_list", "src/a.ts"],
      ["file_list", [7]],
      ["file_list", ["/abs/a.ts"]],
      ["file_list", ["src/a.ts", "src/a.ts"]],
      ["file_list", [".loom/verification-manifest.json"]],
      ["judged_paths", "src/a.ts"],
      ["plan_obligations", ["AD-1"]],
      ["pinning_waivers", ["src/a.ts"]],
      ["removed_symbols", "hysteresis"],
      ["removed_symbols", [{ symbol: "hysteresis", path: "src/a.ts" }]],
      ["reshaped_types", [{ type: "Round", path: "src/a.ts", waivers: [] }]],
      ["deleted_files", "src/a.ts"],
      ["deleted_files", null],
      ["deleted_files", [7]],
      ["may_change_files", "src/a.ts"],
      ["may_change_files", null],
      ["may_change_files", [7]],
    );
    fc.assert(fc.property(decomposeInput, wrongField, (input, [field, value]) => {
      expect(decode(withFirstTask(input, { [field]: value })).ok).toBe(false);
    }));
  });

  it("refuses a Task that is not an object", () => {
    fc.assert(fc.property(decomposeInput, fc.constantFrom<unknown>(null, "T1", 7, []), (input, task) => {
      expect(decode(wireOf({ ...input, tasks: [...input.tasks, task] }))).toEqual({
        ok: false,
        errors: [`Task [${input.tasks.length}]: must be an object`],
      });
    }));
  });

  it("refuses a top-level field of the wrong type", () => {
    const wrong = fc.constantFrom<readonly [string, unknown]>(["plan_title", 7], ["plan_title", undefined], ["plan_file", 7], ["spec_file", ["spec.md"]]);
    fc.assert(fc.property(decomposeInput, wrong, (input, [field, value]) => {
      expect(decode(wireOf({ ...input, [field]: value })).ok).toBe(false);
    }));
  });
});

describe("parseDecomposeInput — a waiver must agree with each declared path's class (loom#328 C1)", () => {
  it("admits documentation-only over documentation files only, and refuses it over any source or test file, naming the path", () => {
    fc.assert(fc.property(decomposeInput, fc.uniqueArray(docPath, { maxLength: 3 }), fc.oneof(sourcePath, testPath), (input, docs, code) => {
      expect(decode(withFirstTask(input, { verification_policy: documentationOnly, file_list: docs })).ok).toBe(true);
      const errors = errorsOf(decode(withFirstTask(input, { verification_policy: documentationOnly, file_list: [...docs, code] })));
      const kind = code.endsWith(".test.ts") ? "test" : "source";
      expect(errors).toEqual([
        `Task ${input.tasks[0].id}: verification_policy waives regression and new_tests as 'documentation-only', but file_list ` +
          `path '${code}' is a ${kind} file; documentation-only admits only documentation files ` +
          "(.md, .mdx, .markdown, .rst, .adoc, .txt). Require the tests, waive new tests as existing-tests-sufficient, or move the path to another Task",
      ]);
    }));
  });

  it("refuses generated-artifact on a Task that answers no pipeline codegen: its paths are source", () => {
    fc.assert(fc.property(decomposeInput, fc.uniqueArray(sourcePath, { minLength: 1, maxLength: 3 }), (input, sources) => {
      const errors = errorsOf(decode(withFirstTask(input, { verification_policy: generatedArtifact, file_list: sources })));
      expect(errors).toEqual([
        `Task ${input.tasks[0].id}: verification_policy waives regression and new_tests as 'generated-artifact', but the Task ` +
          "answers no pipeline codegen, so its paths are source, not generated; only the Task whose plan_obligations hold " +
          "{\"kind\":\"pipeline-codegen\"} declares generated paths. Require the tests, or waive new tests as existing-tests-sufficient",
      ]);
    }));
  });

  it("admits generated-artifact on the codegen Task over its generated paths, and refuses a test or document among them", () => {
    fc.assert(fc.property(decomposeInput, fc.uniqueArray(sourcePath, { maxLength: 3 }), fc.oneof(testPath, docPath), (input, generated, other) => {
      const codegen = { verification_policy: generatedArtifact, plan_obligations: [{ kind: "pipeline-codegen" }] };
      expect(decode(withFirstTask(input, { ...codegen, file_list: generated })).ok).toBe(true);
      const errors = errorsOf(decode(withFirstTask(input, { ...codegen, file_list: [...generated, other] })));
      expect(errors).toEqual([expect.stringContaining(`file_list path '${other}' is a ${other.endsWith(".md") ? "doc" : "test"} file`)]);
    }));
  });
});

describe("parseDecomposeInput — plan obligations, pinning waivers and symbol removals are typed answers", () => {
  it("binds a decision to the ADR writer", () => {
    fc.assert(fc.property(decomposeInput, (input) => {
      const adr = { agent: "adr-writer-agent", verification_policy: documentationOnly, file_list: ["docs/adr/0001-x.md"] };
      expect(decode(withFirstTask(input, { ...adr, plan_obligations: [{ kind: "decision", id: "AD-1" }] })).ok).toBe(true);
      expect(errorsOf(decode(withFirstTask(input, { ...adr, plan_obligations: [] })))).toEqual([
        `Task ${input.tasks[0].id}: an adr-writer-agent Task answers exactly one plan decision; name it in plan_obligations as {"kind":"decision","id":"AD-<n>"}`,
      ]);
    }));
  });

  it("reads a pinning waiver only for a file the Task declares", () => {
    fc.assert(fc.property(decomposeInput, sourcePath, testPath, (input, path, test) => {
      const waiver = { path, test, reason: "the pinned lines are unchanged" };
      const decoded = decode(withFirstTask(input, { file_list: [path], pinning_waivers: [waiver] }));
      expect(decoded.ok && decoded.value.tasks[0].pinning_waivers).toEqual([waiver]);
      expect(decode(withFirstTask(input, { file_list: [], pinning_waivers: [waiver] })).ok).toBe(false);
    }));
  });

  it("reads a symbol removal only from a file the Task declares (loom#346)", () => {
    const symbol = fc.stringMatching(/^[A-Za-z_$][A-Za-z0-9_$]{0,8}$/);
    fc.assert(fc.property(decomposeInput, sourcePath, symbol, sourcePath, (input, path, name, caller) => {
      const removal = { symbol: name, path, waivers: caller === path ? [] : [{ path: caller, reason: "shadowed by a local" }] };
      const decoded = decode(withFirstTask(input, { file_list: [path], removed_symbols: [removal] }));
      expect(decoded.ok && decoded.value.tasks[0].removed_symbols).toEqual([{ kind: "symbol", ...removal }]);
      expect(errorsOf(decode(withFirstTask(input, { file_list: [], removed_symbols: [removal] })))).toContain(
        `Task ${input.tasks[0].id}: removed_symbols[0].path '${path}' is not in this Task's file_list; a Task removes a symbol only from a file it declares`,
      );
    }));
  });

  it("reads a reshaped type only from a file the Task declares (loom#375)", () => {
    fc.assert(fc.property(decomposeInput, sourcePath, (input, path) => {
      const reshape = { type: "Round", path, change: "case", waivers: [] };
      const decoded = decode(withFirstTask(input, { file_list: [path], reshaped_types: [reshape] }));
      expect(decoded.ok && decoded.value.tasks[0].reshaped_types).toEqual([reshape]);
      expect(decode(withFirstTask(input, { file_list: [], reshaped_types: [reshape] })).ok).toBe(false);
    }));
  });
});

describe("parseDecomposeInput — Declared Deletions are declared files, in file_list order (loom#340, ADR-0134)", () => {
  const fileList = fc.uniqueArray(fc.oneof(sourcePath, testPath, docPath), { minLength: 1, maxLength: 5 });
  /** A file list and a subset of it, the subset shuffled: what a payload may name in any order. */
  const listAndDeletions = fileList.chain((files) => fc.tuple(fc.constant(files), fc.shuffledSubarray(files)));

  it("admits any subset of file_list in any order, and reads it back in file_list order", () => {
    fc.assert(fc.property(decomposeInput, listAndDeletions, (input, [files, deleted]) => {
      const decoded = decode(withFirstTask(input, { file_list: files, deleted_files: deleted }));
      expect(decoded.ok && decoded.value.tasks[0].deleted_files).toEqual(files.filter((path) => deleted.includes(path)));
    }));
  });

  it("is idempotent: reading its own answer back changes nothing", () => {
    fc.assert(fc.property(decomposeInput, listAndDeletions, (input, [files, deleted]) => {
      const once = decode(withFirstTask(input, { file_list: files, deleted_files: deleted }));
      if (!once.ok) throw new Error("a subset of file_list is admitted");
      const twice = decode(withFirstTask(input, { file_list: files, deleted_files: once.value.tasks[0].deleted_files }));
      expect(twice.ok && twice.value.tasks[0].deleted_files).toEqual(once.value.tasks[0].deleted_files);
    }));
  });

  it("refuses a deletion outside file_list, naming the path and the Task", () => {
    fc.assert(fc.property(decomposeInput, fileList, sourcePath, (input, files, stray) => {
      fc.pre(!files.includes(stray));
      expect(errorsOf(decode(withFirstTask(input, { file_list: files, deleted_files: [stray] })))).toEqual([
        `Task ${input.tasks[0].id}: deleted_files[0] '${stray}' is not in this Task's file_list; ` +
          "a Task deletes only a file it declares, so add it to file_list too",
      ]);
    }));
  });

  it("refuses a path named twice", () => {
    fc.assert(fc.property(decomposeInput, fileList, (input, files) => {
      const [first] = files;
      expect(errorsOf(decode(withFirstTask(input, { file_list: files, deleted_files: [first, first] })))).toEqual([
        `Task ${input.tasks[0].id}: deleted_files repeats '${first}'`,
      ]);
    }));
  });

  it("never reads an omission as none", () => {
    fc.assert(fc.property(decomposeInput, (input) => {
      const { deleted_files: _omitted, ...rest } = input.tasks[0];
      expect(errorsOf(decode(wireOf({ ...input, tasks: [rest, ...input.tasks.slice(1)] })))).toContain(
        `Task ${input.tasks[0].id}: missing required 'deleted_files' (use [] when the Task deletes no file)`,
      );
    }));
  });
});

describe("parseDecomposeInput — May-Change Files are declared files that owe no change (loom#366, ADR-0174)", () => {
  const twoOrMore = fc.uniqueArray(fc.oneof(sourcePath, testPath, docPath), { minLength: 2, maxLength: 5 });
  /** A file list and some, never all, of its paths, shuffled. */
  const listAndMarked = twoOrMore.chain((files) => fc.tuple(fc.constant(files), fc.shuffledSubarray(files, { maxLength: files.length - 1 })));

  it("admits some of file_list in any order, and reads it back in file_list order", () => {
    fc.assert(fc.property(decomposeInput, listAndMarked, (input, [files, marked]) => {
      const decoded = decode(withFirstTask(input, { file_list: files, may_change_files: marked }));
      expect(decoded.ok && decoded.value.tasks[0].may_change_files).toEqual(files.filter((path) => marked.includes(path)));
    }));
  });

  it("refuses every file of file_list: the Task could settle having done nothing", () => {
    fc.assert(fc.property(decomposeInput, twoOrMore, (input, files) => {
      expect(errorsOf(decode(withFirstTask(input, { file_list: files, may_change_files: files })))).toEqual([
        `Task ${input.tasks[0].id}: may_change_files names every file of file_list; at least one must owe a change, or the Task could settle having done nothing`,
      ]);
    }));
  });

  it("refuses a Declared Deletion: a deletion is a change the Task owes", () => {
    fc.assert(fc.property(decomposeInput, twoOrMore, (input, files) => {
      const [gone] = files;
      expect(errorsOf(decode(withFirstTask(input, { file_list: files, deleted_files: [gone], may_change_files: [gone] })))).toEqual([
        `Task ${input.tasks[0].id}: may_change_files names '${gone}', which deleted_files names too; a deletion is a change the Task owes`,
      ]);
    }));
  });

  it("refuses a path outside file_list, and never reads an omission as none", () => {
    fc.assert(fc.property(decomposeInput, twoOrMore, sourcePath, (input, files, stray) => {
      fc.pre(!files.includes(stray));
      expect(errorsOf(decode(withFirstTask(input, { file_list: files, may_change_files: [stray] })))).toEqual([
        `Task ${input.tasks[0].id}: may_change_files[0] '${stray}' is not in this Task's file_list; ` +
          "a Task may change only a file it declares, so add it to file_list too",
      ]);
      const { may_change_files: _omitted, ...rest } = input.tasks[0];
      expect(errorsOf(decode(wireOf({ ...input, tasks: [rest, ...input.tasks.slice(1)] })))).toContain(
        `Task ${input.tasks[0].id}: missing required 'may_change_files' (use [] when every declared file must change)`,
      );
    }));
  });
});

describe("the payload the TaskGraph smoke script pipes to the engine", () => {
  it("answers every field, so a field the contract gains is missed here and not first in the smoke stage", () => {
    const script = readFileSync(new URL("../../../artifacts/tests/test-validate-task-graph.sh", import.meta.url), "utf-8");
    const payload: unknown = JSON.parse(/^GOOD_DECOMPOSE='([^']*)'$/m.exec(script)?.[1] ?? "null");
    expect(errorsOf(decode(payload))).toEqual([]);
  });
});

describe("parseDecomposeInput — a file_list entry is a repository path, never a glob or directory (ADR-0142)", () => {
  const patterns = fc.constantFrom(
    ["src/core/{garmin-*,instagram-*}.ts", "a glob: brace, star"],
    ["src/core/__fixtures__/{instagram,learning}.ts", "a glob: brace"],
    ["scripts/*", "a glob: star"],
    ["src/infra/agent-backends/", "a directory"],
  );

  it("refuses a plan's pattern line, naming the Task, the entry and its shape, beside the Task's real paths", () => {
    fc.assert(fc.property(decomposeInput, patterns, (input, [entry, shape]) => {
      const task = input.tasks[0];
      const errors = errorsOf(decode(withFirstTask(input, { file_list: [...task.file_list, entry] })));
      expect(errors).toContain(
        `Task ${task.id}: file_list entry '${entry}' is not a repository path (${shape}); list each file it names as its own file_list entry`,
      );
    }));
  });

  it("admits the same files listed one by one", () => {
    fc.assert(fc.property(decomposeInput, (input) => {
      const listed = ["src/core/garmin-sync.ts", "src/core/instagram-feed.ts"];
      const files = [...input.tasks[0].file_list.filter((path) => !listed.includes(path)), ...listed];
      expect(decode(withFirstTask(input, { file_list: files })).ok).toBe(true);
    }));
  });
});
