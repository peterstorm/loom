# ADR-0143: A removal travels with the files that reference it

## Status
Accepted (2026-12-10). Closes loom#365 (its root fix 1; root fix 2 is declined below). Amends
[ADR-0133](ADR-0133-a-task-that-removes-a-symbol-holds-its-callers.md): its rule now judges every kind of Removal,
and a file another Task deletes is in scope. Amends
[ADR-0134](ADR-0134-a-task-declares-the-files-it-deletes.md): a Declared Deletion's references are judged at
admission and at every plan edit that can orphan one.

## Context
reclaw-enterprise's phase 1a run, Wave 4 (the fork strip), had two Tasks, T8 and T9, that deleted about 120 files.
Kept files that imported or named them were in no Task's `file_list`:

- src/infra/session-store.ts and its test, three fixtures, an integration test and four more modules. Six failed
  `tsc`, and five still held the deleted domain's terms.
- The operator found them by running `tsc` by hand. They added a repair Task with `add-task` and rescoped it again
  when T9's run found two more.
- T11 removed the "output-read" AgentFailure kind. T8's backend-fallback.ts still matched it exhaustively, so T8
  was reopened.
- The README and docs named the deleted files, so the documentation Task and the Distill Task were reopened at the
  Wave Gate.

ADR-0133 already refuses a decomposition whose Task removes a symbol while a caller is out of its scope. A deleted
file had no such rule: ADR-0134 made `deleted_files` a declaration that settlement observes, but nothing asked what
still referenced the file. A string-literal member like `"output-read"` had no rule either: it is not an identifier,
so `removed_symbols` could not declare it.

Every strip, rename or refactor Wave meets this. The break surfaces only in the completion suite at the Wave Gate, or
by hand, after every Task has settled.

## Options Considered
1. **A second rule for deletions beside ADR-0133's, with its own read and its own refusal.**
   - Pros: no change to the symbol rule.
   - Cons: two scope definitions, two reads of the repository, two renderers that drift. A Task that deletes a file
     and renames a symbol would be judged twice, by rules that disagree about what is in scope.
2. **Resolve references through each language's compiler (the TypeScript program, a JVM build).**
   - Pros: exact module resolution, including `tsconfig` `paths`.
   - Cons: it needs a configured build for every family in the repository, at decompose time, before the plan's
     own build files exist. It fails on the repository in mid-refactor that a strip leaves, and it still says nothing
     about a document or a config file naming the path.
3. **A waiver on `deleted_files`, as `removed_symbols` has.**
   - Pros: answers a false reference.
   - Cons: a file reference is resolved, not spelled, so it has no false references a waiver would need to answer
     (below). A waiver would be a hatch for real orphans.
4. **Scope is the deleting Task's Wave, as the issue words it.**
   - Pros: catches the Wave 4 shape.
   - Cons: a sibling the deleting Task does not depend on may land after it, so the deleting Task's own proof still
     runs against a broken importer. ADR-0133 rejected the same scope for symbols (its option 3).
5. **One Removal, one rule, one read (chosen).** A symbol, a string literal and a file are three kinds of one
   Removal, judged by one rule over one read of the repository, wherever a graph is admitted or edited.

## Decision
- **A Removal is one of three** (`Removal` in `core/removals.ts`):
  - a symbol, `{symbol, path, waivers}` in `removed_symbols`, as ADR-0133 defines it;
  - a literal, `{literal, path, waivers}` in `removed_symbols`: a string-literal member that is not an identifier
    (below);
  - a file: each path of `deleted_files`, which stays the only declaration of a deletion.
- **One rule judges them all** (`removalProblems`). Every file that references a Removal, other than its own defining
  file, is in scope. Scope is:
  - the Task's `file_list`;
  - the `file_list` of every Task it depends on, directly or transitively;
  - any file a Task of the roster declares deleted, since a file that leaves the repository cannot be left broken.
    This also holds for a symbol's callers, which widens ADR-0133.

  A file referenced only by other deleted files therefore needs nothing: a deletion set travels together.
- **What references a Removal:**
  - a symbol: a file of the defining file's Reference Family that spells it as a whole identifier (ADR-0133);
  - a literal: a file of that family that spells its text between single, double or backtick quotes;
  - a file: any repository text file that references it (`referencesFile` in `core/file-reference.ts`).
- **A file reference is resolved, so a file removal has no waiver.** `referencesFile` is the detector the Pinning
  Test rule already used (renamed from test-reference.ts, its matcher shared rather than copied). A file
  references a target when:
  - **Path spelled, any text file.** It spells the target's repository path, or its path relative to the file's
    own directory, as a whole path (never inside a longer one). A file below the target's directory may also quote
    its basename. This catches a README, an ADR, a `tsconfig.json`, a biome.json or a `.gitignore` that names the
    file.
  - **TS/JS import.** A relative `from` (type-only imports and re-exports included), `import()`, `require()`,
    bare `import` or `vi.mock`/`jest.mock` specifier resolves, as TypeScript maps it, to the target: with or without
    its extension, a `.js` specifier naming the `.ts` source, and a directory naming its `index` file. An `@/` or
    `~/` alias matches the path it ends, and a `baseUrl` path the path it spells. A package specifier never names a
    repository file.
  - **JVM.** The class's fully qualified name (an import or a qualified use), a wildcard or Scala selector import of
    its package, or its simple name in a file of the same package. The class is the one a `.java`, `.kt`, `.scala`
    or `.groovy` file under a java/, kotlin/, scala/ or groovy/ source root names.
  - **Rust.** A `::` path ending in the file's module path under `src/`, or `mod <name>;` beside it.

  The detector over-approximates in two documented ways: `./config` references both config.ts and
  config/index.ts, and a quoted basename in a file below the target's directory counts. Neither leaves a kept file
  broken, and the remedy is the same: hold the file, or delete it too. It does not resolve `tsconfig` `paths`
  aliases other than `@/` and `~/`, a JVM file outside a language-named source root or whose package its directories
  do not spell, a Kotlin or Scala top-level declaration other than the one the file's stem names, a directory or
  glob that covers the file without spelling it, or any other language's module system. Those references are
  missed, as every reference was before this ADR; none needs a waiver.
- **A literal removal is a string-literal member that is not an identifier** (`"output-read"`, `"a.b"`). Its text
  is trimmed, on one line, and has no quote or backslash. A member that is an identifier (`"pending"`) is refused at
  parse, naming `{"symbol": …}` as the declaration: a TypeScript use may spell it unquoted (`Kind.pending`, an enum
  member, an object key), and the symbol rule already finds its quoted spellings. The defining file must quote the
  literal, so a misspelt member is refused instead of scanning for nothing. A literal keeps the symbol rule's
  waivers, because a quoted text can be a false reference (an unrelated log message).
- **An Orchestration Record is never a reference.** The engine's own state, Run Directories and completion reports
  (`engineOwnedPathClass`), and the specs, plans and retrospectives under `.claude/specs`, `.claude/plans` and
  .claude/retros, describe the change rather than depend on it. Every plan of a deletion names the deleted file, so
  without this exclusion no deletion could be admitted. The rule applies it itself, not only the reader, so a
  caller that hands it a record still reads none.
- **One read, scoped by what the roster removes** (`removalReadScope`, `utils/removal-scan.ts`). A roster that
  removes nothing reads nothing. Named removals read their families. Any file removal reads every repository text
  file, Git's tracked and untracked files or a bounded walk outside Git, through the listing and guarded read the
  pinning scan already shares. A file whose first 8000 bytes hold a NUL is binary and is skipped, whatever its size,
  so a large image never makes admission unavailable. A text file over 4 MiB, a non-regular file or a symlink out of
  the repository still makes admission unavailable, never reading as referencing nothing. The read is a value
  (`RemovalSources`) that carries the scope it covers.
- **Admission refuses with the remedy.** A file removal's refusal names the deleting Task, the deleted file and
  every orphan, and says what answers it:

  > Task T8 deletes 'src/core/a.ts', but src/infra/b.ts references it and is in no file_list of T8 or a Task it
  > depends on, and declared deleted by no Task: the Task would leave that file broken outside its scope. Add each to
  > T8's file_list (or to a Task T8 depends on), or, when it goes too, declare it deleted in the deleted_files of a
  > Task that lists it

  Symbol refusals render exactly as ADR-0133's did.
- **The rule runs wherever a graph is admitted or its scope can shrink:**
  - Decompose Admission (`admitDecomposition`): the decompose agent's stop, `populate-task-graph` and
    `validate-task-graph --decompose-payload`;
  - `rescope-task`, whose `--delete-file` declares a deletion and whose `--remove-file` takes a path off a Task;
  - `withdraw-task`, which drops a Task whose files a dependent's scope held, and `add-task`, which shares its
    shell. An added Task deletes nothing and only grows scopes, so the guard reads nothing for it.

  `add-dependency` only grows a scope and `amend-export-binding` touches no file list, so neither can orphan a
  reference, and neither is routed through the guard.
- **A plan edit refuses only what it introduces** (`planEditRemovalRefusal`, `core/plan-edit-removals.ts`). It
  judges the stored graph's Removals, which are its Declared Deletions (`removed_symbols` is not stored, per
  ADR-0133), before and after the edit, and refuses a reference out of scope after that was not before. A graph
  populated before this ADR still loads, and an edit is never refused for a reference the graph already left out:
  the rule applies at admission and at edits, never retroactively. An edit that exposes no Removal (none new to its
  Task, none judged in a scope that lost a path) reads nothing at all. The read happens outside the State File lock,
  from a preview of the edit. Under the lock the edit is decided again, and if the locked edit owes a read the
  preview's read does not cover, it is refused as stale, asking for a retry; it is never judged on files nobody
  read.

## Not decided here: a Wave-scoped typecheck at Task stop
loom#365's root fix 2 would run the manifest's typecheck over the Wave's working tree at each Task's stop, so a
cross-Task break (T11 against T8) surfaces at the stop that caused it. This ADR declines it while
[loom#248](https://github.com/peterstorm/loom/issues/248) stands. Tasks of one Wave share one working tree and one
build, and a sibling's half-edited file is visible to every Task's run (loom#248's evidence: a Task's acceptance run
crashed compiling a sibling's mid-edit file). A stop-time typecheck would attribute siblings' unfinished edits to the
stopping Task: noise, not a signal, and a new way for a Task to be blocked by work it cannot touch. The declared
cases it would catch are caught earlier by this ADR: T11's removed kind is a literal removal, refused at decompose
unless T8's file is in T11's scope. Revisit once loom#248 isolates each Task's attempt.

## Consequences
- The Wave 4 shape is refused at decompose, naming T8, each deleted file and each kept importer, fixture and
  document, with the two remedies. It no longer costs a repair Task, an operator `tsc` and reopened Tasks at the gate.
- The decompose agent must find what references each file it deletes, and hold it or delete it too (template rule
  16), as it already finds a removed symbol's callers. Admission checks the search; it does not replace it.
- A roster that deletes a file reads every text file of the repository once per admission. Each file's import
  specifiers are extracted once and reused for every deleted file.
- An operator's `rescope-task --remove-file` of a deleted file's importer, or `withdraw-task` of the Task that held
  it, is refused with the same text. Adding files, Tasks or dependencies never reads the repository.
- A symbol's caller that another Task deletes is now in scope. A roster ADR-0133 refused for that reason is admitted.
- An Orchestration Record no longer counts as a reference for a symbol either: a spec under `.claude/specs` that
  spells a removed TypeScript name no longer has to be held.
- Removals the agent does not declare are still not checked, and a file reference the detector does not resolve
  (above) is still missed. The completion suite at the Wave Gate stays the backstop for both.
