# ADR-0219: A reviewer of a part is shown the imports that leave it

## Status
Accepted (2026-12-29). The second part of loom#295.

- Extends [ADR-0217](ADR-0217-parts-of-a-split-review-are-cut-along-imports.md): this is its option 3.
- Changes nothing about what counts as reviewed ([ADR-0166](ADR-0166-a-branch-is-reviewed-when-its-present-bytes-were-read.md))
  or what must be read ([ADR-0022](ADR-0022-engine-observed-standalone-read-coverage.md)).

## Context
ADR-0217 cuts a change that is too large for one review so as to bring files together with those they import. It cannot
join them all: a change of twenty parts keeps more than half of its crossing imports. A reviewer of one part was not told
which of its files are used by, or use, changed files that another review reads. It could not know where to look.

## Options Considered
1. **Show the reviewer the crossing imports, and ask for nothing back (chosen).**
2. **Oblige an answer for each import, or one more review over them.** Rejected in ADR-0217: the first is a box to tick,
   the second costs two to six reviewers for each split branch.
3. **Print the section from the branch plan.** Rejected. The plan is made before a review starts and is not bound to the
   bytes the packet freezes. A part cut by hand would get no section either.
4. **Give it to Fix Reviews too.** Rejected. A Fix Review reads everything that changed since its baseline, so no changed
   file is outside its scope and the section would be empty. Its lens already asks whether a repair handles every caller.

## Decision
**When a review of the branch's change names files, and changed files are left out, every reviewer's packet has a
`crossing-imports` section.** It lists the imports between the files in scope and the changed files outside it.

- **Which reviews.** The kinds whose roster follows the scope (`all`, `code` and the single lenses), when the scope holds
  some of the change but not all of it. The review kind's profile says so (`showsCrossingImports`). A review of the whole
  change, a Fix Review, a plan design review and a contract review get no section, and their packets keep their bytes. A
  successor review gets none: its packet is proved again from its own inputs.
- **What it says.** For each file outside: which file in scope imports it or is imported by it, and up to eight of the
  names taken. Imports between two sources come first, then those with a test at one end.
- **Bounded.** At most 4,000 units, so one page of the packet reader (4,096) shows all of it. Imports that do not fit are
  counted, with how many of them join two sources.
- **Unknown is said.** Up to five files in scope that Loom could not read in full are named, each with the reason, before
  imports take the space. The section counts the others that may import more than Loom knows: those it could not read in
  full, and those of kinds it reads no imports of. It also counts the files outside whose uncommitted changes it does not
  see.
- **The change cannot speak in it.** The section is the engine's word, but names, paths and reasons come from the files
  under review, and JavaScript allows any text as an imported name. A name that is no plain identifier, a path with a
  character that is not seen, and every reason are written as one JSON string on one line, and names and reasons are cut
  at 80 and 200 characters.
- **From what the packet is bound to.** A file in scope is read from its frozen bytes. Every other file, a tsconfig.json
  and a package.json too, is read as the packet's head revision has it. The live worktree outside the scope is not read.
  A symlink outside the scope is followed within that revision, as `helper branch-review` follows it on disk. Only an
  absolute target differs: it is taken for one outside the repository.
- **One instruction.** Where an import bears on what the reviewer judges, open the other side with `git show` at that
  revision and judge the hand-off: who invalidates a value that is kept, whether a value taken as parsed was parsed, who
  bounds a wait. No answer is owed, and a finding still names a file in scope.
- **One import reader.** The names come from the module edges `import-graph.ts` already reads. Java's rule finds a class
  by its name, which is its file's, so a Java import shows no further name.

## Consequences
**Positive:**
- Reviewers on Claude Code, on Pi and on the `agy` and `claude` backends read the same bytes: the section is engine text
  inside the digested packet, read with the one packet reader. `agy` cuts a command's output above about 10 KB
  ([ADR-0192](ADR-0192-agy-and-claude-run-reviewers-and-agents-that-run-commands.md)), which this one page stays under.
- The read obligation and its budget are unchanged: they count the frozen diff alone.

**Negative:**
- The section is a pointer. Whether a reviewer followed it is not observed.
- Only direct imports are listed. A value handed on through a file the branch did not change is not.
- In a very large change most crossing imports may be left out. They are taken by path, not by importance.
- Every start of a part reads the imports of the whole change, though no file of a kind it reads no imports of. ADR-0217 measured 6 to 14 seconds for the Java imports of a
  branch of 400 to 660 files; each part of such a branch now pays that once more.
- A stray untracked file outside the scope makes a review that names every other file a review of a part.
