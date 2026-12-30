/**
 * Decompose admission (ADR-0129): one judgement that names every defect of a
 * decompose answer together, and tells the engine's own failure (a recorded
 * plan it cannot read, a repository it cannot scan) apart from the agent's.
 */

import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  admitDecomposition,
  observeRecordedPlan,
  renderAdmissionFailure,
  type AdmissionAuthority,
  type PlanObservation,
} from "../../../src/handlers/helpers/decompose-admission";
import { modelBindingDepsAt } from "../../../src/handlers/helpers/validate-model-bindings";
import { decomposeReplyOf } from "../../../src/core/decompose-capture";
import type { JsonValue } from "../../../src/core/review-packet";
import { testFileRuleOf } from "../../../src/core/test-file-classification";
import { repositoryDisk, type RepositoryDisk } from "../../../src/utils/repository-files";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { DEFAULT_TEST_FILE_RULE } from "../../fixtures/classified-files";
import { MISSING_DEPENDS_ON, NO_OBLIGATIONS, singleTaskPayload } from "../../fixtures/decompose-capture";
import { mixedManifest } from "../../fixtures/second-toolchain";

let dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

/** The run's recorded plan, read as admission's callers read it; throws when it cannot be. */
function recorded(plan: string): PlanObservation {
  const observed = observeRecordedPlan({ plan_file: plan, phase_artifacts: {} }, modelBindingDepsAt(dirname(plan)).readPlan);
  if (observed.kind === "unavailable") throw new Error(observed.cause);
  return observed;
}

/** A Git repository holding `files`, its plan reading `planText`; the admission authority over it. */
function repository(planText: string, files: Readonly<Record<string, string>> = {}) {
  const root = canonicalTempDir("loom-admission-unit-");
  dirs.push(root);
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const plan = join(root, "plan.md");
  writeFileSync(plan, planText);
  const authority: AdmissionAuthority = {
    plan: recorded(plan),
    testFiles: DEFAULT_TEST_FILE_RULE,
    projectRoot: root,
    bindingDeps: modelBindingDepsAt(root),
  };
  return { root, plan, authority };
}

const MODEL_FREE = "# Plan\n\nNo models.\n";

const admit = (payload: JsonValue, authority: AdmissionAuthority) => admitDecomposition(decomposeReplyOf(payload), authority);

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

describe("admitDecomposition", () => {
  it("admits a payload meeting every obligation, carrying the reply it admitted", () => {
    const { plan, authority } = repository(MODEL_FREE);
    const payload = singleTaskPayload(plan);
    const admission = admit(payload, authority);
    expect(admission.kind).toBe("admitted");
    if (admission.kind === "admitted") {
      expect(admission.reply.digest).toBe(decomposeReplyOf(payload).digest);
      expect(admission.decompose.tasks.map(({ id }) => id)).toEqual(["T1"]);
    }
  });

  it("names the shape defects alone when the roster cannot be parsed, as one refusal", () => {
    const { plan, authority } = repository(MODEL_FREE);
    expect(admit(singleTaskPayload(plan, {}), authority)).toEqual({ kind: "refused", defects: [MISSING_DEPENDS_ON] });
    expect(admit([], authority)).toEqual({ kind: "refused", defects: ["Decompose JSON must be an object"] });
  });

  it("names a binding, a plan obligation and a pinning defect together", () => {
    const { plan, authority } = repository(
      "# Plan\n\n## Architectural Decisions\n\n### AD-1: One parser\n\n## Lifecycles\n\n### LC-1: Order\n\n**Machine file:** `src/order-machine.ts`\n",
      { "src/t1.ts": "export {};\n", "tests/t1.test.ts": "import \"../src/t1\";\n" },
    );
    const admission = admit(singleTaskPayload(plan), authority);
    expect(admission.kind).toBe("refused");
    const text = admission.kind === "refused" ? renderAdmissionFailure(admission) : "";
    expect(text).toMatch(/^Decompose admission refused \(3 defects\):\n/u);
    expect(text).toContain("  - Executable-model binding: ");
    expect(text).toContain("LC-1");
    expect(text).toContain("  - Plan obligation unanswered: decision AD-1 (\"One parser\") has no ADR Task");
    expect(text).toContain("  - Task T1 declares 'src/t1.ts', which tests/t1.test.ts references");
  });

  it("binds to the run's recorded plan, not the payload's, so a payload cannot re-point it", () => {
    const { plan, authority } = repository("# Plan\n\n## Architectural Decisions\n\n### AD-1: One parser\n");
    const decoy = join(dirname(plan), "decoy.md");
    writeFileSync(decoy, MODEL_FREE);
    const admission = admit({ ...singleTaskPayload(plan), plan_file: decoy }, authority);
    expect(admission).toMatchObject({ kind: "refused", defects: [expect.stringContaining("decision AD-1")] });
  });

  it("reads the payload's own plan_file only when the run records none", () => {
    const { plan, authority } = repository(MODEL_FREE);
    writeFileSync(plan, "# Plan\n\n## Architectural Decisions\n\n### AD-1: One parser\n");
    const admission = admit(singleTaskPayload(plan), { ...authority, plan: { kind: "unrecorded" } });
    expect(admission).toMatchObject({ kind: "refused", defects: [expect.stringContaining("decision AD-1")] });
  });

  it("refuses a payload plan_file it cannot read when the run records no plan: the agent's defect, named", () => {
    const { root, authority } = repository(MODEL_FREE);
    const missing = join(root, "no-such-plan.md");
    const admission = admit(singleTaskPayload(missing), { ...authority, plan: { kind: "unrecorded" } });
    expect(admission).toEqual({
      kind: "refused",
      defects: [expect.stringMatching(new RegExp(
        `^plan_file '${escapeRegExp(missing)}' cannot be read \\(cannot read plan_file .*ENOENT.*\\); ` +
        "the run records no plan, so the payload's plan_file must name the readable plan this decomposition answers$",
        "u",
      ))],
    });
  });

  it("refuses a Wave that traces to no Requirement, which its Wave Gate could never pass (#345)", () => {
    const { plan, authority } = repository(MODEL_FREE);
    const base = singleTaskPayload(plan);
    const hardening = { ...base.tasks[0], id: "T2", wave: 2, depends_on: ["T1"], spec_anchors: [], file_list: ["src/t2.ts"] };
    expect(admit({ ...base, tasks: [...base.tasks, hardening] }, authority)).toEqual({
      kind: "refused",
      defects: [expect.stringMatching(/^Wave 2 traces to no Requirement: none of its Tasks \(T2\) claims completion/u)],
    });
  });

  it("admits a final Wave made only of ADR Tasks after a traced implementation Wave", () => {
    const { plan, authority } = repository("# Plan\n\n## Architectural Decisions\n\n### AD-1: One parser\n");
    const base = singleTaskPayload(plan);
    const adr = {
      ...base.tasks[0], id: "T2", wave: 2, agent: "adr-writer-agent", depends_on: ["T1"], spec_anchors: [],
      file_list: ["docs/adr/ADR-0001-one-parser.md"], plan_obligations: [{ kind: "decision", id: "AD-1" }],
    };
    const admission = admit({ ...base, tasks: [...base.tasks, adr] }, authority);
    expect(admission.kind === "refused" ? admission.defects : []).toEqual([]);
    expect(admission.kind).toBe("admitted");
  });

  it("refuses a rename whose callers are in no Task's scope, and admits it once they are (#346)", () => {
    const { plan, authority } = repository(MODEL_FREE, {
      "src/t1.ts": "export function hysteresis(): number { return 3; }\n",
      "src/router.ts": "import { hysteresis } from \"./t1\";\nexport const route = hysteresis;\n",
      "docs/notes.md": "hysteresis stays until the cutover\n",
    });
    const renaming = { depends_on: [], removed_symbols: [{ symbol: "hysteresis", path: "src/t1.ts", waivers: [] }] };

    expect(admit(singleTaskPayload(plan, renaming), authority)).toEqual({
      kind: "refused",
      defects: [expect.stringMatching(/^Task T1 removes 'hysteresis' from 'src\/t1\.ts', but src\/router\.ts spells it and is in no file_list/u)],
    });
    expect(admit(singleTaskPayload(plan, { ...renaming, file_list: ["src/t1.ts", "src/router.ts"] }), authority).kind).toBe("admitted");
  });

  it("refuses a new required member whose implementers the Task does not own, and admits it once it does (#375)", () => {
    const { plan, authority } = repository(MODEL_FREE, {
      "src/t1.ts": "export interface TickRunner { tick(): void }\n",
      "src/loop.ts": "import type { TickRunner } from \"./t1\";\nexport const loop: TickRunner = { tick() {} };\n",
    });
    const reshaping = { depends_on: [], reshaped_types: [{ type: "TickRunner", path: "src/t1.ts", change: "implementation", waivers: [] }] };

    expect(admit(singleTaskPayload(plan, reshaping), authority)).toEqual({
      kind: "refused",
      defects: [expect.stringMatching(/^Task T1 adds a required member to 'TickRunner' in 'src\/t1\.ts'.*: src\/loop\.ts\. Add each/u)],
    });
    expect(admit(singleTaskPayload(plan, { ...reshaping, file_list: ["src/t1.ts", "src/loop.ts"] }), authority).kind).toBe("admitted");
  });

  it("lets a deletion by a Task of the Wave answer a reshaped type's implementer (#375)", () => {
    const { plan, authority } = repository(MODEL_FREE, {
      "src/t1.ts": "export interface TickRunner { tick(): void }\n",
      "src/loop.ts": "import type { TickRunner } from \"./t1\";\nexport const loop: TickRunner = { tick() {} };\n",
    });
    const reshaping = { depends_on: [], reshaped_types: [{ type: "TickRunner", path: "src/t1.ts", change: "implementation", waivers: [] }] };
    expect(admit(singleTaskPayload(plan, { ...reshaping, file_list: ["src/t1.ts", "src/loop.ts"], deleted_files: ["src/loop.ts"] }), authority).kind).toBe("admitted");
    expect(admit(singleTaskPayload(plan, { ...reshaping, deleted_files: ["src/t1.ts"] }), authority)).toMatchObject({
      kind: "refused", defects: expect.arrayContaining([expect.stringContaining("but deletes 'src/t1.ts' too")]),
    });
  });

  it("refuses a new required dependency of a constructor function whose test helper the Task does not own (#530)", () => {
    const { plan, authority } = repository(MODEL_FREE, {
      "src/t1.ts": "export const Review = { new: () => ({}) };\n",
      "tests/helpers/review.ts": "import { Review } from \"../../src/t1\";\nexport const review = () => Review.new();\n",
      "docs/review.md": "Review.new builds one\n",
    });
    const entry = { function: "Review.new", path: "src/t1.ts", waivers: [] };
    const reshaping = { depends_on: [], reshaped_types: [entry] };

    expect(admit(singleTaskPayload(plan, reshaping), authority)).toEqual({
      kind: "refused",
      defects: [expect.stringMatching(/^Task T1 changes how to call 'Review\.new' in 'src\/t1\.ts'.*: tests\/helpers\/review\.ts\. Add each/u)],
    });
    const admission = admit(singleTaskPayload(plan, { ...reshaping, file_list: ["src/t1.ts", "tests/helpers/review.ts"] }), authority);
    expect(admission).toMatchObject({ kind: "admitted", decompose: { tasks: [{ reshaped_types: [entry] }] } });
    const waived = { ...entry, waivers: [{ path: "tests/helpers/review.ts", reason: "the dependency has a default there" }] };
    expect(admit(singleTaskPayload(plan, { ...reshaping, reshaped_types: [waived] }), authority).kind).toBe("admitted");
  });

  it("pins and waives by each toolchain's own suffixes beneath its directory (ADR-0207)", () => {
    const { plan, authority } = repository(MODEL_FREE, {
      "scripts/find.ts": "export const find = 1;\n",
      "scripts/find.test.ts": "import { find } from \"./find\";\nfind;\n",
      // No suffix of this repository calls it a test, so it pins nothing and waives nothing.
      "web/find.test.ts": "import { find } from \"../scripts/find\";\nfind;\n",
    });
    const mixed = { ...authority, testFiles: testFileRuleOf(mixedManifest().testFiles) };
    const declaring = (...pinning_waivers: readonly JsonValue[]) =>
      admit(singleTaskPayload(plan, { depends_on: [], file_list: ["scripts/find.ts"], pinning_waivers }), mixed);
    const waiver = (test: string) => ({ path: "scripts/find.ts", test, reason: "the search keeps its answer" });

    expect(declaring()).toEqual({ kind: "refused", defects: [
      expect.stringMatching(/^Task T1 declares 'scripts\/find\.ts', which scripts\/find\.test\.ts references, but no such test/u),
    ] });
    expect(declaring(waiver("scripts/find.test.ts")).kind).toBe("admitted");
    expect(declaring(waiver("web/find.test.ts"))).toMatchObject({ kind: "refused", defects: expect.arrayContaining([
      expect.stringContaining("'web/find.test.ts' is not a test file"),
    ]) });
  });

  it("reads no source file for a roster that removes and reshapes nothing", () => {
    const { plan, authority } = repository(MODEL_FREE, { "src/generated.ts": "x".repeat(4 * 1024 * 1024 + 1) });
    expect(admit(singleTaskPayload(plan), authority).kind).toBe("admitted");
    const removing = { depends_on: [], removed_symbols: [{ symbol: "hysteresis", path: "src/t1.ts", waivers: [] }] };
    expect(admit(singleTaskPayload(plan, removing), authority)).toEqual({
      kind: "unavailable",
      cause: "the repository cannot be read for the files that reference what the plan changes: file src/generated.ts is larger than 4194304 bytes and cannot be scanned",
    });
  });

  it("refuses a deletion whose kept importer no Task owns, naming the Task, the file and the importer (#365)", () => {
    const { plan, authority } = repository(MODEL_FREE, {
      "src/core/a.ts": "export const a = 1;\n",
      "src/infra/b.ts": "import { a } from \"../core/a.js\";\nexport const b = a;\n",
      "assets/logo.png": Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]), Buffer.alloc(5 * 1024 * 1024, 1)]).toString("latin1"),
    });
    const deleting = { depends_on: [], file_list: ["src/core/a.ts"], deleted_files: ["src/core/a.ts"] };

    const refused = admit(singleTaskPayload(plan, deleting), authority);
    expect(refused.kind === "refused" ? renderAdmissionFailure(refused) : refused).toBe(
      "Decompose admission refused (1 defect):\n" +
        "  - Task T1 deletes 'src/core/a.ts', but src/infra/b.ts references it and is in no file_list of T1 or a pending Task it " +
        "depends on, and deleted by no Task of Wave 1 or earlier: the Task would leave that file broken outside its scope. Add " +
        "each to T1's file_list (or to a pending Task T1 depends on), or, when it goes too, declare it deleted in the deleted_files of a " +
        "Task of Wave 1 or earlier that lists it",
    );
    expect(admit(singleTaskPayload(plan, { ...deleting, file_list: ["src/core/a.ts", "src/infra/b.ts"] }), authority).kind).toBe("admitted");
    expect(admit(singleTaskPayload(plan, {
      ...deleting, file_list: ["src/core/a.ts", "src/infra/b.ts"], deleted_files: ["src/core/a.ts", "src/infra/b.ts"],
    }), authority).kind).toBe("admitted");
  });

  it("admits with a notice when a config it cannot read leaves imports unresolved, once for both rules that scan", () => {
    const { plan, authority } = repository(MODEL_FREE, {
      "tsconfig.json": "{ \"extends\": \"@tsconfig/base/tsconfig.json\" }\n",
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": "export const b = 1;\n",
      "src/user.ts": "import { a } from \"@app/a\";\n",
      "tests/a.test.ts": "import { a } from \"@app/a\";\n",
    });
    const noticesOf = (fields: Readonly<Record<string, JsonValue>>) => {
      const admission = admit(singleTaskPayload(plan, { depends_on: [], ...fields }), authority);
      return admission.kind === "admitted" ? admission.notices : admission;
    };
    const naming = (imports: string) => [expect.stringContaining(
      `Imports not resolved: tsconfig tsconfig.json extends @tsconfig/base/tsconfig.json, which cannot be found, so Loom cannot tell which file ${imports}`,
    )];
    expect(noticesOf({ file_list: ["src/b.ts"] })).toEqual(naming("`@app/a` in tests/a.test.ts names."));
    expect(noticesOf({ file_list: ["src/b.ts"], deleted_files: ["src/b.ts"] })).toEqual([
      expect.stringMatching(/which file `@app\/a` in tests\/a\.test\.ts, `@app\/a` in src\/user\.ts name\./u),
    ]);
    expect(noticesOf({ file_list: ["tests/b.test.ts"] })).toEqual([]);
  });

  it("reports a repository it cannot scan as unavailable", () => {
    const { plan, authority } = repository(MODEL_FREE, { "tests/huge.test.ts": "x".repeat(4 * 1024 * 1024 + 1) });
    expect(admit(singleTaskPayload(plan), authority)).toEqual({
      kind: "unavailable",
      cause: "the repository cannot be read for the files that reference what the plan changes: file tests/huge.test.ts is larger than 4194304 bytes and cannot be scanned",
    });
  });
});

/**
 * The decisions admission reaches over one unchanging tree: which pinning,
 * Removal and Reshape refusals each roster gets, and which unreadable files
 * make admission unavailable for it (loom#349).
 */
describe("the decisions over an unchanging tree", () => {
  type TaskFields = Readonly<Record<string, JsonValue>>;

  /** The refusals of a roster, each up to its remedy: the Task, what it declares and the files that reference it. */
  const headlines = (payload: JsonValue, authority: AdmissionAuthority): readonly string[] | string => {
    const admission = admit(payload, authority);
    if (admission.kind === "unavailable") return admission.kind;
    return admission.kind === "refused" ? admission.defects.map((defect) => defect.split(/: the Task |; |\. Add each/u)[0]) : [];
  };

  const REMOVES_FLAG = { removed_symbols: [{ symbol: "flag", path: "src/flag.ts", waivers: [] }] };

  /** Tests that pin through an alias, a spelled path, a symlink and an ignored file, beside files with no text and files that describe a run. */
  function mixedRepository() {
    const { root, plan, authority } = repository(MODEL_FREE, {
      ".gitignore": "generated/\n",
      "tsconfig.json": "{ \"compilerOptions\": { \"paths\": { \"@/*\": [\"./src/*\"] } } }\n",
      "src/flag.ts": "export const flag = 1;\n",
      "lib/flag.ts": "export const other = 2;\n",
      "src/user.ts": "import { flag } from \"@/flag\";\nexport const user = flag;\n",
      "tests/flag.test.ts": "import { flag } from \"@/flag\";\nflag;\n",
      "tests/binary.test.ts": "\0 src/flag.ts flag\n",
      "tests/gone.test.ts": "readFileSync(\"src/flag.ts\"); flag;\n",
      "shared/pin.txt": "src/flag.ts\n",
      "generated/out.ts": "export const out = 1;\n",
      "tests/out.test.ts": "readFileSync(\"generated/out.ts\");\n",
      ".claude/state/probe.test.ts": "readFileSync(\"src/flag.ts\"); flag;\n",
      "docs/notes.md": "src/flag.ts holds the flag\n",
    });
    symlinkSync("../shared/pin.txt", join(root, "tests/linked.test.ts"));
    execFileSync("git", ["add", "tests"], { cwd: root });
    unlinkSync(join(root, "tests/gone.test.ts"));
    return { root, plan, authority };
  }

  const PINS = ".claude/state/probe.test.ts, tests/flag.test.ts, tests/linked.test.ts";

  it.each<{ roster: string; fields: TaskFields; refusals: readonly string[] }>([
    { roster: "changes files, one of them ignored by Git", fields: { file_list: ["src/flag.ts", "generated/out.ts", "src/new.ts"] }, refusals: [
      `Task T1 declares 'src/flag.ts', which ${PINS} reference, but no such test is in T1's file_list or in an earlier Wave's Task`,
      "Task T1 declares 'generated/out.ts', which tests/out.test.ts references, but no such test is in T1's file_list or in an earlier Wave's Task",
    ] },
    { roster: "removes a symbol", fields: { file_list: ["src/flag.ts"], ...REMOVES_FLAG }, refusals: [
      `Task T1 declares 'src/flag.ts', which ${PINS} reference, but no such test is in T1's file_list or in an earlier Wave's Task`,
      "Task T1 removes 'flag' from 'src/flag.ts', but src/user.ts, tests/flag.test.ts, tests/linked.test.ts spell it and are in no file_list of T1 or a Task it depends on",
    ] },
    { roster: "deletes a file", fields: { file_list: ["src/flag.ts", "tests/flag.test.ts"], deleted_files: ["src/flag.ts"] }, refusals: [
      "Task T1 deletes 'src/flag.ts', but docs/notes.md, shared/pin.txt, src/user.ts, tests/linked.test.ts reference it and are in no file_list of T1 or a pending Task it depends on, and deleted by no Task of Wave 1 or earlier",
    ] },
    { roster: "reshapes a function", fields: { file_list: ["src/flag.ts", "tests/flag.test.ts"], reshaped_types: [{ function: "flag", path: "src/flag.ts", waivers: [] }] }, refusals: [
      "Task T1 changes how to call 'flag' in 'src/flag.ts', and these files, in neither T1's file_list nor the deleted_files of a Task of Wave 1 or earlier, may call it the old way: src/user.ts, tests/linked.test.ts",
    ] },
    { roster: "holds everything its change reaches", fields: { file_list: ["src/flag.ts", "src/user.ts", "tests/flag.test.ts", "tests/linked.test.ts"], ...REMOVES_FLAG }, refusals: [] },
  ])("a roster that $roster", ({ fields, refusals }) => {
    const { plan, authority } = mixedRepository();
    expect(headlines(singleTaskPayload(plan, { depends_on: [], ...fields }), authority)).toEqual(refusals);
  });

  const HUGE = "x".repeat(4 * 1024 * 1024 + 1);
  const ONLY_A_TEST = { file_list: ["tests/helper.test.ts"] };
  const REMOVES_FROM_A_TEST = { ...ONLY_A_TEST, removed_symbols: [{ symbol: "helper", path: "tests/helper.test.ts", waivers: [] }] };

  it.each<{ roster: string; unread: string; fields: TaskFields; decision: readonly string[] | "unavailable" }>([
    { roster: "changes a source file", unread: "tests/huge.test.ts", fields: { file_list: ["src/t1.ts"] }, decision: "unavailable" },
    { roster: "changes a source file", unread: "tsconfig.json", fields: { file_list: ["src/t1.ts"] }, decision: "unavailable" },
    { roster: "changes a source file", unread: "src/huge.ts", fields: { file_list: ["src/t1.ts"] }, decision: [] },
    { roster: "changes only a test", unread: "tests/huge.test.ts", fields: ONLY_A_TEST, decision: [] },
    { roster: "removes a symbol from a test", unread: "tests/huge.test.ts", fields: REMOVES_FROM_A_TEST, decision: "unavailable" },
    { roster: "removes a symbol from a test", unread: "tsconfig.json", fields: REMOVES_FROM_A_TEST, decision: [] },
    { roster: "deletes a test", unread: "docs/huge.md", fields: { ...ONLY_A_TEST, deleted_files: ["tests/helper.test.ts"] }, decision: "unavailable" },
  ])("a roster that $roster beside $unread, which is too large to read", ({ unread, fields, decision }) => {
    const { plan, authority } = repository(MODEL_FREE, { "tests/helper.test.ts": "export const helper = 1;\n", [unread]: HUGE });
    expect(headlines(singleTaskPayload(plan, { depends_on: [], ...fields }), authority)).toEqual(decision);
  });
});

describe("one repository observation per admission (loom#349)", () => {
  /** The production disk, recording each question and running `after` once it is answered. */
  function watched(after: (question: string) => void = () => {}) {
    const asked: string[] = [];
    const noting = <T,>(question: string, answer: T): T => {
      asked.push(question);
      after(question);
      return answer;
    };
    const disk: RepositoryDisk = {
      list: (root) => noting("list", repositoryDisk.list(root)),
      read: (root, path) => noting(`read ${path}`, repositoryDisk.read(root, path)),
      exists: (root, path) => noting(`exists ${path}`, repositoryDisk.exists(root, path)),
    };
    return { asked, disk };
  }

  const TREE = {
    "src/t1.ts": "export function hysteresis(): number { return 3; }\n",
    "tests/t1.test.ts": "import { hysteresis } from \"../src/t1\";\nhysteresis();\n",
  };
  const removing = (plan: string) => decomposeReplyOf(singleTaskPayload(plan, {
    depends_on: [], removed_symbols: [{ symbol: "hysteresis", path: "src/t1.ts", waivers: [] }],
  }));

  it("lists once and reads a test both rules judge once", () => {
    const { plan, authority } = repository(MODEL_FREE, { ...TREE, "tsconfig.json": "{}\n", "docs/notes.md": "hysteresis\n" });
    const { asked, disk } = watched();
    expect(admitDecomposition(removing(plan), authority, disk)).toMatchObject({ kind: "refused", defects: { length: 2 } });
    expect(asked[0]).toBe("list");
    expect([...asked].sort()).toEqual(["list", "read src/t1.ts", "read tests/t1.test.ts", "read tsconfig.json"]);
  });

  // Were each rule to read for itself, a test written between the reads would call the removed symbol yet pin nothing.
  it.each([
    { change: "gains a test that names the file", mutate: (root: string) => writeFileSync(join(root, "tests/late.test.ts"), TREE["tests/t1.test.ts"]) },
    { change: "loses the test and the file", mutate: (root: string) => { for (const path of Object.keys(TREE)) rmSync(join(root, path), { force: true }); } },
  ])("decides every rule over the tree as it was read, when the tree $change once it was", ({ mutate }) => {
    const { root, plan, authority } = repository(MODEL_FREE, TREE);
    const unchanged = admitDecomposition(removing(plan), authority);
    const { asked, disk } = watched(() => {
      if (asked.filter((question) => question.startsWith("read ")).length === Object.keys(TREE).length) mutate(root);
    });

    expect(admitDecomposition(removing(plan), authority, disk)).toEqual(unchanged);
    expect(unchanged).toMatchObject({ kind: "refused", defects: { length: 2 } });
    expect(admitDecomposition(removing(plan), authority)).not.toEqual(unchanged);
  });
});

describe("observeRecordedPlan", () => {
  it("reads the recorded plan once, with the digest of its bytes", () => {
    const { root, plan } = repository(MODEL_FREE);
    expect(observeRecordedPlan({ plan_file: plan, phase_artifacts: {} }, modelBindingDepsAt(root).readPlan))
      .toMatchObject({ kind: "recorded", path: plan, sha256: expect.stringMatching(/^[0-9a-f]{64}$/u) });
  });

  it("falls back to the recorded architecture artifact, and says when the run records no plan", () => {
    const { root, plan } = repository(MODEL_FREE);
    const { readPlan } = modelBindingDepsAt(root);
    expect(observeRecordedPlan({ plan_file: null, phase_artifacts: { architecture: plan } }, readPlan))
      .toMatchObject({ kind: "recorded", path: plan });
    expect(observeRecordedPlan({ plan_file: null, phase_artifacts: {} }, readPlan)).toEqual({ kind: "unrecorded" });
  });

  it("reports a recorded plan it cannot read as unavailable: the engine's failure, never a defect the agent could fix", () => {
    expect(observeRecordedPlan({ plan_file: "plan.md", phase_artifacts: {} }, () => ({ ok: false, error: "EACCES" })))
      .toEqual({ kind: "unavailable", cause: "cannot read the run's plan 'plan.md': EACCES" });
  });
});

describe("a plan with a ## Pipeline issues its codegen and node obligations (loom#328 B9)", () => {
  /** A plan whose Pipeline declares one node, with its authored DAG beside it. */
  function pipelineRepository() {
    const root = canonicalTempDir("loom-admission-pipeline-");
    dirs.push(root);
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    const dag = join(root, "orders.dag.authored.json");
    writeFileSync(dag, JSON.stringify({ nodes: [{ id: "fetch-order" }] }));
    const plan = join(root, "plan.md");
    writeFileSync(plan, [
      "# Plan", "", "## Pipeline", "", `**AuthoredDag:** \`${dag}\``, "",
      "| Node | Kind | Purpose |", "|---|---|---|", "| fetch-order | fetch | load order |", "",
    ].join("\n"));
    const authority: AdmissionAuthority = {
      plan: recorded(plan),
      testFiles: DEFAULT_TEST_FILE_RULE,
      projectRoot: root,
      bindingDeps: modelBindingDepsAt(root),
    };
    return { plan, authority };
  }

  const task = (id: string, fields: Readonly<Record<string, JsonValue>>): JsonValue => ({
    id, description: `implement ${id}`, agent: "code-implementer-agent", wave: 1, depends_on: [],
    spec_anchors: [], spec_contributions: [],
    verification_policy: { regression: { kind: "required" }, new_tests: { kind: "waived", reason: "existing-tests-sufficient" } },
    plan_context: "", file_list: [`src/${id.toLowerCase()}.ts`], ...NO_OBLIGATIONS, ...fields,
  });

  /** `singleTaskPayload`'s T1 (it completes every Requirement), plus `tasks`. */
  const withTasks = (plan: string, tasks: readonly JsonValue[]): JsonValue => {
    const base = singleTaskPayload(plan);
    return { ...base, tasks: [...base.tasks, ...tasks] };
  };

  it("refuses a roster with no codegen Task and no node Task, naming both", () => {
    const { plan, authority } = pipelineRepository();
    expect(admit(withTasks(plan, []), authority)).toEqual({
      kind: "refused",
      defects: [
        "Plan obligation unanswered: the pipeline codegen has no Task; add the wave-1 codegen Task (decompose rule 8) " +
          "with plan_obligations [{\"kind\":\"pipeline-codegen\"}]",
        "Plan obligation unanswered: pipeline node 'fetch-order' has no Task; add the Task that fills its body " +
          "(decompose rule 8) with plan_obligations [{\"kind\":\"pipeline-node\",\"node\":\"fetch-order\"}]",
      ],
    });
  });

  it("admits a codegen Task and a node Task that depends on it", () => {
    const { plan, authority } = pipelineRepository();
    // Wave 2 must trace to a Requirement too: the node Task completes AS-002, which T1 then leaves to it.
    const base = singleTaskPayload(plan, { depends_on: [], spec_anchors: ["FR-001", "FR-002", "AS-001"] });
    const admission = admit({ ...base, tasks: [
      ...base.tasks,
      task("T2", { plan_obligations: [{ kind: "pipeline-codegen" }] }),
      task("T3", { wave: 2, depends_on: ["T2"], spec_anchors: ["AS-002"], plan_obligations: [{ kind: "pipeline-node", node: "fetch-order" }] }),
    ] }, authority);
    expect(admission.kind === "refused" ? admission.defects : []).toEqual([]);
    expect(admission.kind).toBe("admitted");
  });
});
