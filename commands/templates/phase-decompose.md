# Decompose Phase Context

Template for spawning decompose-agent. All template variables must be substituted before use.

---

## Decompose: {feature_description}

**Spec:** {spec_file_path}
**Plan:** {plan_file_path}

Read the spec and the plan, then decompose the plan into a parallel task graph. You write no files. Do not read `.claude/hooks/` or `.claude/state/`.

---

## Available Agents

| Agent (subagent_type) | Use When |
|---|---|
| code-implementer-agent | implement, create, build, add, write code, model — **writes tests too** |
| java-test-agent | add missing tests to EXISTING Java code only |
| ts-test-agent | add missing tests to EXISTING TypeScript code only |
| security-agent | security, auth, jwt, oauth, vulnerability |
| frontend-agent | frontend, ui, react, next.js, component — **writes tests too** |
| adr-writer-agent | write a single ADR document, for the tasks that expand plan AD-N entries (one task per AD) |

Use only these agents; validation rejects any other name. Never assign `distill-agent`: the engine adds each Wave's distill pass itself at population, and a payload Task naming it is refused.

---

## Decompose Rules

1. **Impl tasks include tests.** `code-implementer-agent` and `frontend-agent` write both implementation and tests. Do not create a separate test task for new code; it deadlocks. The one exception is a plan Contract's contract task (rule 12), which writes acceptance tests that later tasks turn green. A task whose `new_tests` arm is `required` lists at least one test file in its `file_list` (a path ending in a test suffix such as `.test.ts`); population refuses one that lists none, because it could only ever fail with `no-test-files`.
    - Put each test file where the project's test runner collects it: read the include patterns of its configuration. When a task's tests need a directory the runner leaves out, the task that changes that configuration sits in the same wave or an earlier one and lists the runner's main configuration file. Admission runs the project's runner and refuses a new test file it does not collect.
    - When `.loom/verification-manifest.json` declares `toolchains`, each owns one directory: a test beneath it ends in that toolchain's `testFileSuffixes`, and a test anywhere else in the manifest's own. A test in any other place counts as an implementation file, and no run can prove it. One task may hold files of several toolchains; it is proven when every one of its tests passes.
2. **Test-only agents** (`ts-test-agent`, `java-test-agent`): only for adding tests to EXISTING code that lacks coverage.
3. **Sizing.** Decompose further when a task touches more than 5 files, mixes unrelated concerns, or needs "and" to describe.
4. **Verification policy.** Every task carries a `verification_policy` with two independent arms. Each arm is exactly `{"kind": "required"}` or `{"kind": "waived", "reason": "<typed reason>"}`; never `{"required": true}` or `{"waived": "..."}`. The other rules name these four policies:
   - **required / required** (new behavior): `{"regression":{"kind":"required"},"new_tests":{"kind":"required"}}`
   - **existing-tests-sufficient** (refactor, rename, config, schema, migration or interface update whose existing coverage is sufficient): `{"regression":{"kind":"required"},"new_tests":{"kind":"waived","reason":"existing-tests-sufficient"}}`
   - **documentation-only** (docs, ADRs): `{"regression":{"kind":"waived","reason":"documentation-only"},"new_tests":{"kind":"waived","reason":"documentation-only"}}`
   - **generated-artifact** (deterministic generated output): `{"regression":{"kind":"waived","reason":"generated-artifact"},"new_tests":{"kind":"waived","reason":"generated-artifact"}}`

   The typed reasons are `existing-tests-sufficient`, `documentation-only`, `generated-artifact` and, for `new_tests` only, `covered-by-acceptance-contract` (rule 12). Never author `legacy-new-tests-required-false` or `acceptance-red-window`; the engine rejects the first and stamps the second itself.

   A waiver must agree with the class of every path in the task's `file_list`; the engine judges the paths, not the description:
   - **documentation-only** admits only documentation files (`.md`, `.mdx`, `.markdown`, `.rst`, `.adoc`, `.txt`). A task that also touches a source, test or config file needs another policy, or the other path moves to another task.
   - **generated-artifact** is only for the pipeline codegen task of rule 8 (the task whose `plan_obligations` hold `{"kind":"pipeline-codegen"}`), and its paths must be source paths, not tests or documents. Any other task that changes no behavior waives new tests as `existing-tests-sufficient` instead.

   Admission (when you stop, and again at population) refuses a waiver that disagrees with a declared path's class, naming the task, the path and its class.
5. **Wave scheduling.** Wave 1 holds tasks with no dependencies; wave N holds tasks depending on earlier waves. A dependency is always in an earlier wave. Tasks in one wave run in parallel.
    - When several tasks of one wave need the same new test helper, name one file for it and one task that owns it, in an earlier wave, and make the others depend on that task. Otherwise each writes its own copy.
6. **ADR tasks.** For each `### AD-N: <Title>` block in the plan's `## Architectural Decisions` (skip the rule when the section is absent or empty), create exactly one task:
   - `agent`: `adr-writer-agent`
   - `wave`: the highest implementation wave plus 1. ADRs run in their own final wave so they document what shipped.
   - `depends_on`: every implementation task id
   - `verification_policy`: documentation-only
   - `plan_context`: the full AD-N block (Choice / Why / Rejected, verbatim)
   - `file_list`: one path under `docs/adr/` that follows the existing filename convention there. Read the directory (Glob), find the highest number in use, and continue the sequence in plan order with the same prefix, zero-padding and kebab-case slug style as the existing files. If the directory has no ADRs, use `docs/adr/0001-<slug>.md`. The slug comes from the AD title ("Hono framework choice" → `hono-framework-choice`); append `-2`, `-3` on a collision within this run.
   - `description`: `"Write ADR-<number>: <AD title>"`
   - `spec_anchors` and `spec_contributions`: normally `[]`. Claim or contribute only when the spec itself makes the ADR part of a Requirement completed in this final wave.
   - `plan_obligations`: `[{"kind":"decision","id":"AD-N"}]`, the AD it writes.

   Admission (when you stop, and again at population) refuses a plan decision with no ADR task, a decision answered by two tasks, and a task answering an AD the plan does not declare, naming the AD.
7. **Lifecycle tasks.** For each `### LC-N:` block in the plan's `## Lifecycles` (skip when absent):
   - Create exactly one task that implements the declared `**Machine file:**` (the statechart or typed reducer, plus its tests): `code-implementer-agent`, policy required / required, in the earliest possible wave (usually 1).
   - `file_list` includes the `**Machine file:**` path exactly as declared, plus its test file. A task path matches a declared path when it equals it or ends with `/<declared path>` (after `./` normalization): a deeper or absolute prefix on the task path is fine; a shallower path or a bare basename never matches a pathed declaration; a declaration with no directory segment matches only exactly.
   - `plan_context`: the full LC-N block verbatim, plus the line `You are implementing this machine. Write property tests proving no undeclared transition is representable or accepted.`
   - Every other task touching the lifecycle depends on the machine task (so it sits in a later wave) and has the LC-N block prepended to its `plan_context` with the line `The lifecycle machine at <machine file path> is the single source of truth — import it; never re-implement transitions or duplicate state literals.`
8. **Pipeline tasks.** If the plan has a `## Pipeline` section with an `**AuthoredDag:**` path (skip when absent), read the AuthoredDag JSON, then:
   - Create one wave-1 codegen task: `code-implementer-agent`, policy generated-artifact, `plan_obligations` `[{"kind":"pipeline-codegen"}]`, description `Pipeline codegen: run 'fugue new --from <dag path>' to generate the graph code`. `file_list` is the generated output paths if the dag declares them, else `[]`. `plan_context` is the AuthoredDag path plus `If 'fugue new --from' fails its validation gauntlet, the authored dag itself is defective — report the failure verbatim and stop. Never hand-patch generated graph code to make it pass.`
   - Create one task per node of the plan's `## Pipeline` table (fetch implementations, `buildInput`, prompts), depending on the codegen task, policy required / required, `plan_obligations` `[{"kind":"pipeline-node","node":"<the node, spelled as the table spells it>"}]`. Its `plan_context` includes the node's purpose and its declared input and output schemas from the AuthoredDag, plus `Fill only the node body. Never hand-write or edit defineDag/graph wiring — it is generated. The declared schemas are binding contracts.`
9. **Invariants create no tasks, but an owned family shapes the graph.** Checkable `INV-N` invariants are already lint rules. For each owned invariant (its `**Owner module:**` is a path):
   - Every task whose `file_list` includes a `**Sibling entry points:**` path depends, directly or transitively, on the task whose `file_list` includes the owner, whenever a task builds the owner.
   - Whenever a task's `file_list` includes the owner or a sibling, some task's `file_list` includes the `**Matrix test:**` path. Put that matrix-test change in the same wave as the owner or sibling change it covers: the Wave Gate judges the matrix test as that wave leaves it. Say in that task's description that the matrix test imports every sibling and covers the owner's changed lines.
   - Do not copy invariant text into `plan_context`. The engine renders each task's ownership role and duties into its brief from the plan.

   Validation refuses a sibling task that does not depend on the owner's task, a family change with no matrix-test task, and a declared path that neither exists nor is in any task's `file_list`. Population refuses a plan with a non-exempt owned invariant unless the verification manifest has an `affectedRunner`; do not work around that in the graph.
10. **Requirement trace v2 (binding):**
    - Emit top-level `spec_trace_version: 2` and BOTH trace arrays on every Task.
    - `spec_contributions` records partial work only. It is traceability, never Wave Gate completion scope.
    - `spec_anchors` is a Requirement Completion Claim: the containing Wave MUST fully satisfy that Requirement. Assign it only to the culminating Task/Wave.
    - A Task cannot contribute to and complete the same Requirement. Multiple completion Tasks are allowed only in the same culmination Wave.
    - Every contribution must have exactly one completion Wave at or after it; no contribution may appear after completion.
    - Every Wave traces to a Requirement: at least one of its Tasks claims completion (`spec_anchors`) or contributes (`spec_contributions`). A Wave made only of ADR Tasks (the final ADR Wave) is the only exception. Admission refuses a Wave that traces nowhere, naming it and its Tasks: its Wave Gate's spec-check would settle it CRITICAL, and no work in the Wave could fix that (ADR-0132).
    - Every `FR-NNN` and `AS-NNN` the spec defines is claimed in some Task's `spec_anchors`; population refuses a Requirement with no completion owner, which every Wave Gate's spec-check would otherwise report. A contribution does not own a Requirement.
    - Both arrays name only `FR-NNN` and `AS-NNN` ids the spec defines. Non-functional requirements, success criteria (`NFR-`, `SC-`) and Out-of-Scope entries cannot be claimed or contributed to; population refuses any id the Spec Index does not define as a completable entry, and refuses a spec that does not parse as canonical.
11. **Protected verification paths:** Decompose NEVER assigns the operator manifest `.loom/verification-manifest.json` or any engine report path beneath `.loom/completion-reports/` to a Task's `file_list`. These paths are engine/operator-owned, not implementation artifacts. This rule does not prohibit unrelated `.loom/` paths.
    Every `file_list` entry is one repository path. A plan's File Structure may name a set of files as a pattern (`src/core/{a,b}.ts`, `scripts/*`) or a directory (a path ending in `/`); list each file it names as its own entry (Glob the repository for files to delete). Validation refuses an entry holding `*`, `?`, a brace list, a bracket class, or a trailing `/`, naming the Task and the entry. A framework route segment such as `[id]` or `[...slug]` is a path.
12. **Contract tasks.** For each `### CT-N:` block in the plan's `## Contracts` (skip when absent):
    - Create exactly one **contract task**: `code-implementer-agent`, policy required / required, in an early wave, before any task that completes a Requirement the contract's acceptance files list.
    - Its `file_list` includes every frozen path, exactly as declared: the `**Types file:**` (unless `none`) and every `**Acceptance tests:**` path. No other task lists a frozen path.
    - **The engine writes the contract stubs; the contract task never writes a stub.** A bound path never goes in the contract task's `file_list`.
    - **Export bindings.** The plan's `## File Structure` carries `**Export bindings:**` lines, one file per line and one contract per file. Put each bound path in the `file_list` of exactly one non-contract task, the one that implements it, and make that task depend, directly or transitively, on the contract task of the binding's CT. That task may not waive regression as `documentation-only` or `generated-artifact`. If a task's `plan_context` mentions its bindings, copy the `**Export bindings:**` lines verbatim; the engine stamps them from the plan and refuses a brief that drifted.
    - **Frozen ADTs.** A type the contract's types file declares is a frozen ADT. Never plan a task that adds its own copy of one.
    - The contract task lists the covered Requirements in `spec_contributions`, never in `spec_anchors`: it writes the tests, it does not satisfy them.
    - Each task completing a covered Requirement (that Requirement in its `spec_anchors`) depends, directly or transitively, on the contract task. When the contract declares an `**Entry point:**`, that task also writes the entry-point file or depends on a task other than the contract task that does; put the claim on the task that builds the entry point, or on one after it.
    - Such a task may waive new tests with `"new_tests":{"kind":"waived","reason":"covered-by-acceptance-contract"}`, but only when it claims a covered Requirement of a contract it depends on and the frozen tests cover everything it adds.
    - Do not copy the contract into `plan_context`. The engine renders each task's role into its brief.
    - **Test each contract early.** No Wave Gate can require one of a contract's tests before the first wave that completes a covered Requirement. Count the waves before it whose tasks, contract tasks aside, contribute to a covered Requirement. When there are two or more, the contract is **late**: complete one covered Requirement in the second of those waves or earlier, by a thin path through the real entry point. Claim it there only if that wave truly satisfies it.
    - Only when the plan makes that impossible, keep the contract late and say why in the top-level `late_contracts`: `{"contract": "CT-1", "reason": "<one line: what the tests need that no earlier wave can deliver>"}`. The reason is stored and shown to the operator and to every task that builds before the first test. Emit `late_contracts: []` when no contract is late. Never leave out a contribution to make a contract look early.

    Validation refuses a late contract without a reason, a reason for a contract that is not late or not in the plan, a contract no single task writes, a frozen path written by any other task, a bound path on the contract task, a bound path no non-contract task lists, a holder that does not depend on the contract task, a bound path on a task with a `documentation-only` or `generated-artifact` regression waiver, a contract task claiming a covered Requirement, a covered Requirement no task claims, a claimant that does not depend on the contract task, a claimant that neither writes the declared entry point nor waits for its writer, and a misused `covered-by-acceptance-contract` waiver.
13. **Judged paths: a judgement lands while its subject's Wave is open.** A task **judges** a path when its tests decide whether code another task writes is acceptable: a memory, latency or size budget, a benchmark gate, an end-to-end acceptance run over another task's module. Emit `judged_paths` on every task: the paths it judges and does not write (`[]` when it judges none).
    - A judgement can only be fixed while the writer's Wave is open: a completed Wave is verified history, and no task of the run may change it afterwards. So every task that writes a judged path sits in the judge's Wave or a **later** one.
    - Prefer the Acceptance Contract shape: the budget or acceptance tests are written first (by a contract task, rule 12, when the plan declares the CT; otherwise by the judge in an earlier Wave), and the task that writes the judged code claims the Requirement and turns them green. A Requirement that constrains the behavior of code (a budget, a latency bound) is claimed by the task that writes that code, never by a later measuring task alone.
    - A later task may still *report* on earlier code (a real-data benchmark write-up), but then it gates nothing: it claims no Requirement the earlier code must meet, and its tests do not fail on that code's breach.
    - A judged path must be in some other task's `file_list`. If no task writes it, give it to the judge (then it is ordinary ownership, not a judgement) or to the task that should change it.

    - A judge in its writer's own Wave runs beside it (a dependency is always on an earlier Wave), so its tests may meet unfinished code. That stays repairable because the Wave is still open, but it costs an attempt; when the judgement gates the Requirement, prefer the earlier-Wave contract shape above.

    Validation refuses a judged path written in an earlier Wave than its judge, a judged path no task writes, and a judged path in the judge's own `file_list`.
14. **The test that pins a file travels with it.** Before you finalize, Grep the repository's test files for every non-test path in a task's `file_list` that already exists: its import specifier, its repository path, its path relative to the test, and for Java or Rust its package, class or module path. Each test that references the file **pins** it: the task cannot change the file without that test noticing.
    - Put one of the pinning tests in the same task's `file_list`, or in the `file_list` of a task in an earlier Wave.
    - Only when the change provably leaves every pinning test green (a comment, a rename the test does not see), waive each pair in the task's `pinning_waivers`: `{"path": "<the declared file>", "test": "<the pinning test>", "reason": "<why the test stays green>"}`. Emit `pinning_waivers: []` when the task waives none.
    - A task that adds a file or an import can break a test that names neither: an architecture test that lists the allowed imports, owners or files of a directory. Grep the test files for the directory's path and name, and put such a test in the task's `file_list`. Admission does not find it for you.

    Admission (when you stop, and again at population) scans the repository and refuses a declared file whose pinning tests are all out of scope, naming them, and refuses a waiver for a file that does not exist, a test that does not reference the file, or a pair already in scope.
15. **A removed symbol travels with its callers.** When a task deletes or renames a symbol other files use (a function, type, constant, class or other export), declare it in the task's `removed_symbols`: `{"symbol": "<the name callers spell; for a rename, the old name>", "path": "<the declared file that defines it>", "waivers": []}`. Emit `removed_symbols: []` when the task removes or renames nothing.
    - Grep the repository for the symbol as a whole word, in the files of the defining file's language family: TypeScript, JavaScript and their component files (`.vue`, `.svelte`) are one family; Java, Kotlin, Scala and Groovy are one; any other file's family is its extension. A document never counts.
    - Put every file that spells it in the same task's `file_list`, or in the `file_list` of a task it depends on, directly or transitively. A later task cannot hold a caller: the removing task's own build and tests would break against a file it cannot change.
    - Only for a file the change cannot break (its own local or member happens to share the name), waive it in that entry's `waivers`: `{"path": "<the file>", "reason": "<why it stays correct>"}`.
    - A removed string-literal member that is not an identifier (a union member such as `"output-read"`, matched by an exhaustive `switch` elsewhere) is declared the same way with `literal` in place of `symbol`: `{"literal": "output-read", "path": "<the declared file that defines it>", "waivers": []}`. Its callers are the files of the family that quote it. A member that is an identifier (`"pending"`) is declared as a `symbol`, which finds its quoted spellings too.
    - A file a task of the same wave or an earlier one deletes (rule 17) is in scope: it goes with the removal. A later wave's deletion is not: the file stays broken through every wave between.

    Admission (when you stop, and again at population) reads the repository and refuses a removal whose callers are out of scope, naming them; a defining file that does not exist or does not spell the name; and a waiver for a file that does not spell it or is already in scope.
16. **A reshaped type or function travels with the files that depend on it.** When a task changes the shape of a type that already exists, so that other files may stop compiling, declare it in the task's `reshaped_types`: `{"type": "<its name>", "path": "<the declared file that defines it>", "change": "<case, construction or implementation>", "waivers": []}`. Emit `reshaped_types: []` when the task changes no such shape and no such function (below); a new type or function, an optional field or parameter, a default method and a new subtype of an open type are none.
    - `case`: a sealed type, enum or union gains a case. Grep the type's language family (rule 15) for files that spell the type and branch over it (`switch`, `match`, `when`, `case`, `instanceof`, `satisfies`, `assertNever`, `Record`, a mapped type).
    - `construction`: a record component, constructor parameter or required field is added or changed. On the JVM, Grep for constructor calls, record patterns, `Type::new` and subclasses; in any other language, for every file that spells the type.
    - `implementation`: an interface or abstract class gains a required member. Grep for every file that spells the type: a test's anonymous class or lambda implements it too.
    - A function, method or constructor function that already exists and whose callers must change (a required parameter added, parameters reordered, another return type or error mode) goes in the same list with `function` in place of `type` and no `change`. Name it as callers spell it, one identifier, or an owner and a name joined by `.` or `::`: `{"function": "Review.new", "path": "lua/review.lua", "waivers": []}`. Grep the language family for every file that spells the name, and the owner too when there is one: a shared test helper that calls it is the file most often missed. When callers bind the owner to another name or call the method on an instance, declare the bare method name. A class's own constructor is a type entry with `construction`.
    - Put every such file, tests and fixtures included, in the **same** task's `file_list`. A task it depends on does not count: it cannot fit a shape or signature that does not exist yet. A file a task of the same wave or an earlier one deletes is answered.
    - Only for a file the change cannot break (a default arm, a use that never builds the type, a comment that only mentions the function), waive it in that entry's `waivers`: `{"path": "<the file>", "reason": "<why it still compiles and stays correct>"}`.
    - A type that changes in two ways has one entry for each.

    Admission (when you stop, and again at population) reads the repository and refuses a reshaped type or function whose dependent files are left out, naming them; a defining file that does not exist or does not spell the name; a function's owner that no file of the language family spells while other files spell the bare name (correct the owner, or declare the bare name); and a waiver for a file that does not depend on the change or is already in scope. The declaration is stored, and the Task's first attempt is refused while a file an earlier wave wrote depends on the change and is not answered, so put a file an earlier task of this plan creates in the reshaping task's `file_list` too when it will use the type or function.
17. **A deleted file is declared, not left to fail.** When a task deletes a file from the repository (a retired module, the legacy test a rewrite replaces), list it in the task's `file_list` and name it in `deleted_files`. Emit `deleted_files: []` when the task deletes no file.
    - A deleted test file is no test the task's runs must pass: once it is gone, red-then-green, the brief's engine-run command and the mutation check leave it out. A deleted test file still on disk when the attempt settles is a test file like any other, so the declaration alone excuses nothing.
    - A deleted implementation file stays an implementation file: removing code is still a change the task's tests must cover.
    - A task that owes new tests must keep a test file it does not delete. When a test file is replaced, list both: the old one in `deleted_files`, the new one beside it.
    - Remove the symbols the deleted file defined in `removed_symbols` (rule 15) when other files use them.
    - **A deleted file travels with the files that reference it.** Grep the repository for every file that imports it (a TS/JS import resolves as TypeScript resolves it, to one file: the path, then its extensions, where a `.js` specifier names the `.ts` source, then its directory's `index` file, so `./config` names config.ts before config/index.ts; an alias through the tsconfig or jsconfig `paths` and `baseUrl`; a JVM fully qualified class name or package import; a Rust module path) or names its path (a README, an ADR, `tsconfig.json`, a lint or ignore file). Put each in the same task's `file_list` or the `file_list` of a task it depends on, directly or transitively, or, when it goes too, in the `deleted_files` of a task of the same wave or an earlier one. There is no waiver: a file that names a deleted file is changed or deleted with it. Specs, plans, retrospectives and engine state never count.

    Admission (when you stop, and again at population) reads the repository and refuses a deletion whose referencing files are out of scope, naming the task, the deleted file and each of them; and refuses a `deleted_files` path outside the task's `file_list`, a path named twice, and an omitted field; it records the list in `file_list` order. A later `rescope-task` or `withdraw-task` that would take such a file out of scope is refused the same way.
18. **A file the task may leave as it is says so.** Every file of `file_list` must have changed when the task settles, or the attempt fails. When the task may write a file but may rightly not need to, name it in `may_change_files`: the test that pins a file whose change may not reach it (rule 14), a lockfile, a document or fixture that may be right already. Emit `may_change_files: []` when every file must change.
    - At least one file must owe a change, and a file in `deleted_files` always does. Never name the file the task exists to write, nor the test file it owes new tests in.

    Admission (when you stop, and again at population) refuses a `may_change_files` path outside the task's `file_list`, a deleted one, a path named twice, a list that names every file, and an omitted field.
19. **Every field is an answer.** Every task carries exactly the fields of the Per-Task table: no field may be left out, and no other field may be added. Say "none" explicitly: `[]` for an empty list, `""` for no plan context. Admission (when you stop, and again at population) refuses an omitted field and an unknown field (such as `status` or `findings`), naming the field and the task, and refuses any top-level field outside `spec_trace_version`, `plan_title`, `plan_file`, `spec_file`, `late_contracts` and `tasks` beside the Task defects; it never fills a default, drops a field or repairs the graph.

---

## Required Output

Your entire final message is exactly ONE physical line of pure JSON: no newline characters anywhere inside it, no markdown fences, no prose before or after. A multi-line final message is dropped by the agent transport and the run is lost. Single-line output returns even at about 100KB, so emit a long graph as one line too. The shape example below is pretty-printed only for reading.

The engine admits your final message when you stop. If it refuses it, you receive a `## Refused decomposition` block listing every defect: reply again with the whole corrected graph, fixing each one, in the same one-line form. When this prompt already carries such a block, the previous decomposition was refused: answer every defect it lists.

In your output, replace `ABSOLUTE_SPEC_FILE_PATH` and `ABSOLUTE_PLAN_FILE_PATH` with the absolute spec and plan paths given at the top of this prompt.

<!-- wire-example: decompose-task-graph -->
```json
{
  "spec_trace_version": 2,
  "plan_title": "Short title for GH issue",
  "spec_file": "ABSOLUTE_SPEC_FILE_PATH",
  "plan_file": "ABSOLUTE_PLAN_FILE_PATH",
  "late_contracts": [],
  "tasks": [
    {
      "id": "T1",
      "description": "What to implement (imperative)",
      "agent": "code-implementer-agent",
      "wave": 1,
      "depends_on": [],
      "spec_anchors": ["FR-001", "AS-001"],
      "spec_contributions": [],
      "verification_policy": {
        "regression": { "kind": "required" },
        "new_tests": { "kind": "required" }
      },
      "plan_context": "Relevant section from plan (paste key points)",
      "file_list": ["src/models/User.ts", "src/models/User.test.ts"],
      "judged_paths": [],
      "plan_obligations": [],
      "pinning_waivers": [],
      "removed_symbols": [],
      "reshaped_types": [],
      "deleted_files": [],
      "may_change_files": []
    }
  ]
}
```

### Top-Level Fields

| Field | Required | Format | Notes |
|---|---|---|---|
| `spec_trace_version` | yes | literal `2` | Fresh decomposition trace contract |
| `plan_title` | yes | string | Short title for GitHub issue |
| `spec_file` | yes | string | Absolute path to spec.md |
| `plan_file` | yes | string | Absolute path to plan.md |
| `late_contracts` | yes | object[] | `{"contract","reason"}` for each contract two or more waves build toward before a gate can require one of its tests (rule 12); can be empty `[]` |

### Per-Task Fields

| Field | Required | Format | Notes |
|---|---|---|---|
| `id` | yes | `T` + digits (T1, T2, ...) | Sequential |
| `description` | yes | string | Imperative, concise |
| `agent` | yes | string | Must be from agent table above |
| `wave` | yes | int >= 1 | Tasks in same wave run in parallel |
| `depends_on` | yes | string[] | Task IDs from earlier waves only |
| `spec_anchors` | yes | string[] | Requirement Completion Claims fully satisfied by this Wave (can be empty `[]`) |
| `spec_contributions` | yes | string[] | Partial Requirement Contributions; never completion scope (can be empty `[]`) |
| `verification_policy` | yes | object | One of the policies of rule 4, or a rule 12 new-tests waiver |
| `plan_context` | yes | string | Key points from plan for this task (can be empty `""`) |
| `file_list` | yes | string[] | Files to create/modify (can be empty `[]`) |
| `judged_paths` | yes | string[] | Paths whose behavior this task's tests judge but another task writes, in this Wave or a later one (rule 13; can be empty `[]`) |
| `plan_obligations` | yes | object[] | The plan obligations this task answers: `{"kind":"decision","id":"AD-N"}` (rule 6), `{"kind":"pipeline-codegen"}` or `{"kind":"pipeline-node","node":"…"}` (rule 8); can be empty `[]` |
| `pinning_waivers` | yes | object[] | `{"path","test","reason"}` pairs waiving a pinning test of a declared file (rule 14); can be empty `[]` |
| `removed_symbols` | yes | object[] | `{"symbol","path","waivers"}`: a symbol this task deletes or renames (the old name), or `{"literal","path","waivers"}`: a string-literal member that is not an identifier; the declared file defining it, and `{"path","reason"}` waivers for files it cannot break (rule 15); can be empty `[]` |
| `reshaped_types` | yes | object[] | `{"type","path","change","waivers"}`: an existing type whose shape this task changes (`case`, `construction` or `implementation`), or `{"function","path","waivers"}`: an existing function whose callers must change; the declared file defining it, and `{"path","reason"}` waivers for files the change cannot break (rule 16); can be empty `[]` |
| `deleted_files` | yes | string[] | Paths of this task's `file_list` it deletes from the repository; every file that references one is in scope or deleted too by a task of the same wave or an earlier one (rule 17); can be empty `[]` |
| `may_change_files` | yes | string[] | Paths of this task's `file_list` it may write but may rightly leave unchanged; never all of them (rule 18); can be empty `[]` |

No other field is admitted on a task (rule 19).
