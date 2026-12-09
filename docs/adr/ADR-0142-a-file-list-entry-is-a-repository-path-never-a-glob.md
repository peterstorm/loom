# ADR-0142: A file-list entry is a repository path, never a glob

## Status
Accepted (2026-12-09).

## Context
A plan's File Structure may name a set of files as a shell pattern, such as `src/core/{garmin-*,instagram-*,learning-*}.ts` or `scripts/*`, or as a directory (src/infra/agent-backends/, with its trailing slash). Decompose copied those lines into `file_list` unchanged. `parseReviewPath` admitted them, because a pattern is a canonical relative spelling, so population stored them. The Wave's Distill Task then inherited them as Distill Scope. Skeleton observation, the declared-artifact snapshot and the distill snapshot each lstat'ed every entry. A forty-way brace list is one path segment longer than any file name may be, so lstat failed with `ENAMETOOLONG`. `helper orchestration status` and `brief` then refused the Distill Task's dispatch, and the Wave could not finish.

The operator's repair, `rescope-task --remove-file '<pattern>'`, was blocked by the state guard. The guard does not whitelist `helper orchestration`, so it judges that line's text. Its matching views brace-expand every word, quoted ones included. Four quoted forty-way lists overflow the expansion bound, and an unbounded expansion fails closed. A command bash would never expand was refused as if it might write guarded state.

## Options Considered

1. **Narrow `parseReviewPath` itself to refuse patterns.**
   - Pros: one parser for every path.
   - Cons: it is the State File boundary, so a graph that already holds a pattern would no longer load. That is the graph that needs repairing.

2. **One file-list entry parser over `parseReviewPath`, enforced where entries are authored; readers skip patterns lexically (chosen).**
   - Pros: new graphs never store a pattern, old graphs load, and every reader asks one rule.
   - Cons: an old graph's pattern stays until an operator removes it.

3. **Persist a new snapshot kind (`not-a-path`) for a pattern entry.**
   - Pros: the snapshot says why the entry was not read.
   - Cons: it adds a State File wire variant for a shape the authoring boundary now refuses. `missing` is already the truthful snapshot of a spelling that names no file.

4. **Refuse every `[` and `]`.**
   - Pros: the simplest rule.
   - Cons: Next.js, SvelteKit and Astro name route files `[id]`, `[...slug]`, `[[...slug]]` and `[slug=matcher]`. Those are real paths.

5. **Read every quoted pattern on any command line as a literal in the state guard.**
   - Pros: one rule for all commands.
   - Cons: `bash -c`, `find -path`, a Git pathspec and `eval` expand a quoted pattern themselves, so `bash -c 'rm .claude/sta{te,x}'` would pass.

## Decision
**A `file_list` entry is one repository path. A glob or directory is refused where entries are authored, and is skipped, never lstat'ed, where they are read.**

`parseFileListEntry` in `engine/src/core/file-list-entry.ts` is the one rule, applied in this order:
1. An entry ending in `/` (longer than one character) is a `directory`.
2. An entry `parseReviewPath` refuses is `malformed`, with that parser's errors.
3. An entry with `*`, `?`, a brace expansion (`{…}` holding `,` or `..`) or a bracket class is a `glob`. Its shapes are listed in order: brace, star, question, bracket-class.

A bracket group that spells a route parameter is literal when it starts a segment, or when it follows another parameter with at most one `-`, `_` or `.` between them. Also literal: a lone brace or bracket, a single-character range excepted, and a brace pair with no `,` or `..` (`{{cookiecutter.slug}}`). Everything else is a `FileListPath`, a refinement of `ReviewPath`.

**Enforced at:**
- decompose validation (`parseFileList`): `Task T3: file_list entry 'scripts/*' is not a repository path (a glob: star); list each file it names as its own file_list entry`;
- population, both the roster parser and `populateTaskGraph` (`not-a-path-entry`);
- `add-task --file/--sealed-file`;
- `rescope-task --add-file/--add-sealed-file/--delete-file`.

`--remove-file` still takes any stored entry, because removing a pattern is the repair.

**Readers of an already-populated graph** skip only a glob using a brace, star or question shape (`unobservableGlobOf`, lexical: a stored entry already passed `parseReviewPath`). No file name plausibly spells one, and a brace list can be longer than any name may be. A stored directory or bracket-class entry is still a spelling lstat reads literally: the declared-artifact snapshot pins directory artifacts and literal `x[1]` names. So such an entry is observed as it always was. For each skipped glob:
- The skeleton model's production files, the distill snapshot scope and the brief's distill appendix drop it. The Distill Scope plan drops every pattern, as population would refuse it.
- The declared-artifact snapshot returns `missing` for it, without lstat or a Git pathspec.
- Status lists it under `notPaths`, as `T9 scripts/*: not a repository path (a glob: star), not observed`. The brief's Frozen Signatures lists it as `` - `scripts/*` — not a repository path (a glob: star), not observed ``. Neither line blocks.

**The state guard** (`inertHelperPatterns`) applies to a pipe-chain that is one engine helper invocation (`bun …/cli.ts helper …`) with no substitution. Inside it, the glob and brace characters of a single-quoted region, or of a double-quoted region with no `$`, backtick or backslash, are replaced by an inert character in the matching view. The engine parses its own arguments and hands none to a shell, so the word is the literal it spells. These keep their current verdicts:
- an unquoted pattern;
- a pattern after `$`;
- a substitution;
- a pipe from the helper into another command;
- a quoted pattern given to any other command;
- a literal guarded spelling, such as `'.claude/state/x'`.

## Consequences

**Positive:**
- A new graph never stores a pattern, so no reader can stat one.
- A graph that already holds one loads, reports it and dispatches. Its Distill Task registers and settles over its real paths.
- `rescope-task --remove-file '<forty-way brace list>'` passes the guard like a call naming plain paths.

**Negative:**
- An authored Task in an old graph that lists a pattern still owes it `declared-artifact-changed`. That obligation can never be satisfied, because the pattern snapshots as `missing` on both sides, so the operator removes the pattern with `rescope-task --remove-file` before the Task settles. A Distill Task cannot be rescoped, but it owes `behaviour-preserved`, not a per-file change.
- A whole segment of the form `[abc]` reads as a route parameter, so it is admitted as a path. A directory named without a trailing slash, such as src/workspace, is indistinguishable from a file and is admitted.
- In an engine helper's quoted argument, a guarded name spelled through a pattern (`'.claude/stat*'`) is now a literal word, and the engine refuses it as an entry. The guard no longer refuses the whole line.
