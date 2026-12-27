# ADR-0133: A Task that removes a symbol holds its callers

## Status
Accepted (2026-12-07). Closes loom#346. Amends the Task field set of
[ADR-0129](ADR-0129-a-decomposition-is-admitted-only-when-every-obligation-is-answered.md), from thirteen fields to
fourteen.

Amended by [ADR-0143](ADR-0143-a-removal-travels-with-the-files-that-reference-it.md) (2026-12-10): a symbol is one
of three kinds of Removal (with a string literal and a Declared Deletion), judged by one rule over one read. A file
a Task of the same Wave or an earlier one deletes is in scope, and an Orchestration Record is never a reference. The modules below are now
`core/removals.ts` (`parseRemovedSymbols`, `removalProblems`, `removalReadScope`) and `utils/repository-files.ts` (`observeRepository`);
`utils/removal-scan.ts` reads for plan edits and a Task's start.

## Context
alert-bridge's stateless-noc run (69 Tasks, 12 Waves) took 54 Wave Plan Edits. Several were the same repair:

- Wave 9, T38 (the cutover), deleted the stateful machinery. Its `file_list` missed the callers, and it was rescoped
  mid-attempt.
- Wave 10, T39, renamed the catalogue's incident event id type to a condition event id and removed the hysteresis
  helper.
  Its `file_list` held none of the helper's callers. The Task compiled red outside its scope and was rescoped and
  reopened.

The class: a Task deletes or renames a symbol, and the files that still spell the old name are in no `file_list` the
Task can change. Its own build and tests fail on files outside its scope. Each occurrence cost one attempt plus an
operator `rescope-task` and `reopen-task`.

Decompose cannot know a symbol's callers without searching, and nothing checked the list it produced. Decompose
Admission (ADR-0129) already scans the repository for one obligation of this kind: the pinning tests of a declared
file (loom#300).

## Options Considered
1. **Grep the Task's description for removed identifiers and warn at population** (the issue's cheap
   approximation). A description is prose. Its identifiers are guesses, a warning changes nothing the agent sees,
   and ADR-0128 retired warnings the engine does not act on.
2. **Resolve the removed symbols from the code, with a compiler or language server.** This is exact, but it needs a
   toolchain per language at decompose time, before any Task has run, and the code that removes the symbol does not
   exist yet.
3. **Accept a caller in a later dependent Task** (the issue's "or a later dependent Task's list"). The removing Task
   runs first. Its proof (build, typecheck, tests) runs against the whole repository while the callers still spell
   the old name, so the proof breaks before the later Task can fix them. That is the T39 failure in another order.
4. **A typed declaration, checked against the repository at admission (chosen).** Decompose declares what each Task
   removes. Admission refuses the roster unless every file that spells the removed name is in scope when the
   removing Task runs, or the agent waives it with a reason.

## Decision
- **Every decompose Task answers `removed_symbols`**, `[]` when it removes nothing (ADR-0129's "every field is an
  answer"). Each entry is exactly `{symbol, path, waivers}`:
  - `symbol` is one identifier: the name callers spell, which for a rename is the old name;
  - `path` is a file in the Task's own `file_list` that defines it;
  - `waivers` holds `{path, reason}` entries, `[]` for none. The reason is a non-empty trimmed sentence, the
    defining file cannot be waived, and no path is waived twice.

  A pair `(path, symbol)` is declared at most once. The parse lives in `core/removals.ts`
  (`parseRemovedSymbols`).
- **A Reference Family bounds the search.** TypeScript, JavaScript and the component files that import them
  (`.ts .tsx .mts .cts .js .jsx .mjs .cjs .vue .svelte`) are one family. The JVM languages
  (`.java .kt .kts .scala .groovy`) are another. Any other file's family is its extension. A document is never in a
  source file's family, so a name an ADR mentions is not a reference.
- **A reference is a whole-identifier match** (`spellsSymbol`): the name, not inside a longer identifier. The match is
  lexical, and its two kinds of error are each answered:
  - a file whose own local or member shares the name is a false reference, answered by a waiver;
  - a caller that never spells the name (a dynamic lookup, a wildcard import) is missed, as it was before this
    ADR.

  A removed name is an ASCII identifier (`[A-Za-z_$][A-Za-z0-9_$]*`). A non-ASCII name is refused at parse, so it
  cannot be declared rather than being scanned with the wrong word boundaries.
- **Admission refuses** (`removalProblems`, in Task order, then removal order, then waiver order):
  - a defining file that does not exist, or that does not spell the symbol, so a misspelt name is refused instead
    of scanning for nothing;
  - every other file of the family that spells the symbol and is neither in scope nor waived, listing them all.
    Scope is the Task's `file_list` and the `file_list` of every Task it depends on, directly or transitively. A
    later or unrelated Task is never scope (option 3). A dependency cycle ends the walk; the cycle itself is refused
    by the dependency rules;
  - a waiver for a file that does not spell the symbol, and a waiver for a file already in scope.
- **The shell reads only what a removal needs.** `removalReadScope` names the families of the declared defining
  files. The shell reads every repository file of those families: Git's tracked and untracked
  files, or a bounded walk outside Git. A roster that removes nothing reads nothing for this rule. Admission observes
  the repository once for this rule and the pinning tests together: one listing, each file read at most once
  (`observeRepository` in `utils/repository-files.ts`, loom#349). A file it cannot read makes admission
  unavailable, the engine's failure, and is never read as referencing nothing. That covers a file over 4 MiB, a
  non-regular file, and a symlink out of the repository. A file deleted after the listing is absent.
- **The rule runs wherever admission runs:** the decompose agent's stop, `populate-task-graph`, and
  `validate-task-graph --decompose-payload`. All three call `admitDecomposition`. Population does not persist
  `removed_symbols` on the stored Task: it is a decompose-time answer, like `pinning_waivers`.

## Consequences
- A Task like T39 is refused at decompose, with each out-of-scope caller named and the two remedies spelled out.
  It no longer fails a Wave later and costs an attempt and an operator rescope.
- The decompose agent must search for callers itself (template rule 15). Admission checks the search; it does not
  replace it.
- The field set grows to fourteen. A payload that omits `removed_symbols` is refused by name, like every other
  omitted field. No graph stored before this ADR is affected, because the field is never stored.
- A large repository costs one read of each source file of the named families per admission, and only for a roster
  that declares a removal.
- Removals the agent does not declare are not checked. The rule makes a declared removal safe; it does not detect an
  undeclared one. Inferring removals from the code would need option 2.
