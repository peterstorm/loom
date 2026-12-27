# ADR-0168: A reshaped type travels with the files that depend on its shape

## Status
Accepted (2026-12-24), for loom#375; the judgement before a Task's first attempt was added the same day. Amends the Task field set of
[ADR-0129](ADR-0129-a-decomposition-is-admitted-only-when-every-obligation-is-answered.md), from fifteen fields to
sixteen. Extends the reasoning of
[ADR-0133](ADR-0133-a-task-that-removes-a-symbol-holds-its-callers.md) from what a Task takes away to what a type gains.
Amended 2026-12-27 for loom#530: `reshaped_types` also declares a function whose callers must change
([below](#functions-whose-callers-must-change)).

## Context
A Task can break files it does not own without removing anything. In alert-bridge's website-monitors run:

- one Task added cases to sealed types and enums, and 14 files outside its list stopped compiling: two exhaustive
  switches in main code, 12 tests and fixtures;
- one added a method to an interface that three tests implement anonymously;
- one added a constructor parameter that a lifecycle test calls.

Maven compiles a module's tests together, so each such file failed every engine run of its Wave. Rust crates and
TypeScript project references do the same. Most of the run's 24 plan edits repaired this one class.

ADR-0133 and ADR-0143 cover the other half: a name or file that goes. Nothing asked decompose about a type that grows.

## Options Considered
1. **Compute the compile closure with a compiler or language server.** Exact, but it needs a toolchain per language
   before any Task has run, and the changed code does not exist yet (ADR-0133, option 2).
2. **Treat every declared file that defines a type as reshaped.** No declaration to forget. But most changes to a
   type's file break nobody (a new function, an optional field), so nearly every Task would owe waivers, and waivers
   written by the dozen say nothing.
3. **One declaration without the kind of change.** Every file that spells the type is a reference. For a widely used
   type most of those only pass it on, and a new case cannot break them.
4. **A typed declaration that says what the type gains (chosen).** The kind decides which files depend on it.

## Decision
- **Every decompose Task answers `reshaped_types`**, `[]` for none. Each entry is exactly
  `{type, path, change, waivers}`: the type's name, the file in the Task's own `file_list` that defines it, what it
  gains, and `{path, reason}` waivers as in ADR-0133.
- **What depends on the shape** is a file of the defining file's Reference Family that spells the type as a whole
  identifier and, by `change`:

  | `change` | The type gains | Also needed |
  |---|---|---|
  | `case` | a case of a sealed type, enum or union | the file spells a construct that covers cases (`switch`, `match`, `when`, `case`, `instanceof`, `satisfies`, `assertNever`, `Record`, a mapped type) |
  | `construction` | a record component, constructor parameter or required field | on the JVM, the file calls the constructor, takes the record apart, names `Type::new` or `::Type`, or extends the type; elsewhere nothing, since an object literal builds a type it only annotates |
  | `implementation` | a required member of an interface or abstract class | nothing, since a lambda implements a type it only annotates |

- **The Task itself answers.** Each such file is in the Task's own `file_list`, in the `deleted_files` of a Task of its
  Wave or an earlier one, or waived. A Task it depends on does not answer, unlike for a Removal: a caller can stop
  using a name before the name goes, but it cannot fit a shape that does not exist yet.
- **Admission refuses** a type whose file does not exist, does not spell it or is deleted by the same Task, every dependent file left out (all
  named together), and a waiver that answers nothing.
- **One read, one judge.** The scan is the Removals' (`readScopeWith` adds the families), and `parseWaivers` and
  `judgeReferences` in `core/removals.ts` serve both rules. The rule is `core/type-reshapes.ts`.
- **The declaration is stored and judged again before the Task's first attempt** (`core/reshape-start.ts`). Population
  writes a non-empty `reshaped_types` on the Task, and the State File parses it back by the same rules. Registering the
  attempt, the one path both harnesses take, reads the repository as earlier Waves left it. It is refused, before
  anything is reserved, while a file that depends on the changed shape is unanswered. Only files count here: a type that
  moved since its declaration is still spelled by the files that depend on it, and a waiver that answers nothing breaks
  nobody.
- **Only the first attempt is judged.** Once an agent has run for the Task, or a scoped Reopening returned it, the
  repository may hold the change itself and files written for the new shape. A later attempt is not judged even when the
  earlier one left nothing behind, nor is one that starts by reclaiming the reservation of an agent that ran and was
  lost. A reservation no agent ran under (its spawn withdrawn, never claimed or never started) is no attempt.
- **The refusal carries its remedy**: one `rescope-task` command that takes every file the Task may take, sealed ones
  with `--add-sealed-file`, and why it cannot take each of the others. `rescope-task --waive-file <path>` waives a file
  for everything the Task reshapes, and the audit records it. Taking a defining file off a Task drops its entry,
  which the command says. Taking a waived file into the Task drops that waiver.

### Functions whose callers must change
*(Amended 2026-12-27, loom#530.)* A function can break its callers without its name going (ADR-0133) and without a type
changing: a required parameter is added, parameters are reordered, or the return type or error mode is another. In one
run a constructor function gained a required dependency, and the shared test helper that calls it was in no Task's list.

- **A second entry shape, not a second field.** Each entry is a Reshape: a Type Reshape as above, or a Function Reshape,
  which declares such a function, method or constructor function as exactly `{function, path, waivers}`. The `function` key tells the two shapes apart, as `literal`
  does in `removed_symbols`. Entries of types keep their meaning and their stored form.
- **`function` is the name as callers spell it**: one identifier, or an owner and a name joined by `.` or `::`
  (`Review.new`, `Dir::glob`). The two separators name one function, so declaring both is a repeat.
- **What depends on it** is every file of the defining file's Reference Family that spells the name as a whole
  identifier, and the owner too when there is one. A use is not told from a mention. A function is also passed on as a
  value, imported, or called without parentheses, and no text reading separates those from a comment in every language.
  A file that only mentions it is waived: a needless waiver costs one line, a missed caller costs a Wave.
- **The defining file must spell the name, not the owner.** A Lua module defines `function M.new` and its callers write
  `Review.new`.
- **Everything else is the rule above**: who answers, the other refusals, the storage, the judgement before the first
  attempt, and `--waive-file`.

- **An owner no file spells is refused at admission.** When neither the defining file nor any other file of the family
  spells the owner, while other files spell the bare name, the declaration would find nothing: the owner is misspelt, or
  every caller binds it to another name. The refusal names those files, five at most, and says to correct the owner or
  declare the bare name. The judgement before the first attempt counts files only, as for a type, and does not repeat it.

What stays missed: a caller that never spells the owner, because it binds it to another name or calls the method on an
instance, while some other file does spell it (declare the bare method name for those); and a misspelt owner that some
file of the family happens to spell. A name with a letter outside ASCII cannot be declared. A Ruby `valid?` can, as
`valid`, which also finds the files that spell a bare `valid`.

## Consequences
- The three Tasks above are refused at decompose, with the files named, where those files already exist, and before
  their first attempt where an earlier Wave wrote them.
- **Plan edits do not judge the rule**, and need not before the first attempt: whatever `rescope-task` or
  `withdraw-task` left out, the start names. After it, an edit that takes a dependent file off the Task is not judged.
- **A sibling that starts to depend on the type while the Task runs is not seen.** The Wave's own checks find it.
- A Task added with `add-task` declares no reshape, and a graph populated before this rule stores none.
- A type an earlier Wave renamed is not seen at the start: no file spells the old name, so nothing is found for it.
- A Task that reshapes a type starts with a read of that type's language family. No other start reads anything more.
- The reading is lexical. A switch over a value that never spells its type is missed. A file that spells it for another
  reason needs a waiver.
- A change nobody must answer (an optional field, a default method, a new subtype of an open type) is not declared.
  An undeclared breaking change is not detected; the rule makes a declared one safe.
