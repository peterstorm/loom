# ADR-0217: Parts of a split review are cut along imports

## Status
Accepted (2026-12-28). Part of loom#295.

- Extends [ADR-0166](ADR-0166-a-branch-is-reviewed-when-its-present-bytes-were-read.md): it changes how `helper branch-review`
  cuts a change over the budget of [ADR-0022](ADR-0022-engine-observed-standalone-read-coverage.md), and nothing about
  what counts as reviewed.

## Context
A change over the read-coverage budget is read in parts, each by reviewers of its own. A defect in how one file uses
another shows only to a reviewer who has both. In a large Java change read in 23 slices, three such defects passed every
slice: a cached "store is ready" in one slice, trusted by a pure planner in another and never cleared on a reconnect; a
lock held across an unbounded build, made by two earlier fixes together, which blocked the close; and a helper documented
as not parsing, trusted as if it did.

The engine cut parts in path order. Two instructions told operators to cut by hand when `start` refused for size, which
passed the engine's cut by.

## Options Considered
1. **Cut along imports, from path order (chosen).** Costs no reviewer anything.
2. **Grow each part from one file by its closest ties.** Measured: over the 30 merges below it left more source imports
   on changed names crossing than path order did. Filling one part well strands the rest.
3. **Print the imports that cross into another part in each part's packet.** Worth having for what the cut cannot join.
   It changes the packet and the start path, so it is a second pull request: done by
   [ADR-0219](ADR-0219-a-reviewer-of-a-part-is-shown-the-imports-that-leave-it.md).
4. **Oblige a reviewer to acknowledge each crossing import.** Rejected. The engine can prove that a page was read, not
   that a hand-off was considered, so this is a box to tick. Obliging them to read the other side can be proved, but in
   the largest change measured that is nearly another part.
5. **Require one more review over the crossing imports before a branch counts as reviewed.** Rejected. It costs two to six
   reviewers for each split branch, and "reviewed" is a fact about one file's bytes: this would need a record about pairs
   of files that goes stale with either. After the cut it would have nothing to read in 10 of the 14 split changes below.

## Decision
**`helper branch-review` starts from path order and moves or trades files between parts while that lowers the weight of
the imports crossing between them.**

- **Never worse.** Each step takes the one move or trade that lowers the weight most and keeps both parts within the
  budget; the first in path order among equals. So the cut crosses no more weight than path order, makes no more parts,
  and is the same for the same change. It ends when no step helps, or after `CUT_STEP_LIMIT` steps, 200: each compares
  every pair of files. The longest cut measured, of 664 files, took 135. A cut that stops at the limit says so. One that ends before it is not the best there is: two files that
  would fit in one part can stay apart when only several moves together would join them. The
  owed files the branch does not change come after the changed ones in that order.
- **Weight.** An import between two sources weighs ten times one that a test is an end of. With equal weights, the cut
  joined tests to their sources and parted more sources than path order did in some changes. A test is a file named
  `.test` or `.spec` before a TypeScript or JavaScript extension, or one under a Java test source root. The suffixes a
  project declares in its Verification Manifest are not read: they would only change how good the cut is.
- **The imports** (`core/change-imports.ts`) come from the readers the engine has: the module edges of TypeScript and
  JavaScript, resolved with the `paths` and `baseUrl` of the nearest tsconfig.json or jsconfig.json, and Java's rule for
  which classes a file names. A type-only import counts. Only an import straight from one owed file to another does.
- **Unknown is said.** A file of a kind the engine reads no imports of, one that does not parse and one whose import
  aliases cannot be resolved may import more than the engine knows. So may one with an import that names no file of the
  repository, when it is relative or is not shown to come from outside, by the runtime's own names, a scheme such as
  `node:`, or a `package.json` above the file. An import that names a file the change leaves alone is known, and ties
  nothing. The answer counts them all, and names each that a reader should have read. It never says that all
  imports are known, only that Loom could place every one it found.
- **The operator's instructions** for a refused start, and the refusal itself, point to `helper branch-review`. Only a
  scope that is not the branch's change is still cut by hand.
- **What no cut can show is asked for in the lenses.** `architecture-tech-lead` looks for a cached answer nothing clears,
  shell state a pure decision takes as fact, a lock held across a call with no time limit, and a close that waits for
  one. `type-design-analyzer` does not let a comment excuse an unchecked result. A Fix Review asks whether the repairs
  work together. Each line sits with the one role that owns it, so no other reviewer reads it.

## Measurement
Merged branches replayed at their last commit, each as one full review of all it changed. Crossing imports are given as
path order's, then this cut's.

| Changes | Split | Crossing | Crossing between sources |
|---|---|---|---|
| This repository, last 30 merges | 9 | 425 → 178 | 117 → 12 |
| This repository, last 120 merges | 14 | 1,245 → 587 | 352 → 80 |
| A private Java repository, 19 merges | 3 | 36 → 7 | 0 → 0 |
| The same, a branch of 402 files, 18 parts | | 1,352 → 1,030 | 233 → 122 |
| The same, a branch of 483 files, 22 parts | | 2,030 → 1,735 | 428 → 298 |
| The same, a branch of 664 files, 34 parts | | 1,554 → 1,229 | 290 → 150 |

A second Java repository had no change large enough to split in 58 merges. The three branches share history and were
taken whole, before any merge to the main branch.

## Consequences
**Positive:**
- In 10 of the 14 split changes here, no import between two sources crosses parts any more.
- Every harness gets the same cut: it is the engine's answer, and no other copy of it exists.
- The Change Gate's direct tests ([ADR-0208](ADR-0208-a-mutant-meets-the-tests-that-import-its-file-before-the-whole-affected-run.md))
  share the alias lookup, so they now follow `baseUrl` and jsconfig.json too. A test that imports a mutated file that way
  is found, where before it was not.

**Negative:**
- A shared part makes a defect visible, not found. A value handed on through a third file, or through a barrel the
  branch did not change, ties nothing together.
- An npm workspace declares a package of the repository by a plain version, so an import of it passes for one from
  outside. A package that is imported but not declared is named as unknown although it is outside.
- A change of twenty parts keeps more than half of its crossing imports. That is where option 3 is needed.
- An edit to an import can move files between parts, so a plan printed earlier may differ from the next. Recorded reviews
  stand, because they are per file.
- Reading Java imports took 6 to 14 seconds for a branch of 400 to 660 files. It happens only when a change is split.
