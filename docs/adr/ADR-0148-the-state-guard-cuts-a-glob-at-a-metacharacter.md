# ADR-0148: The state guard cuts a glob at a metacharacter

## Status
Accepted (2026-12-13). Follows up on a fail-open the loom#378 golden review found in `guard-state-file`
(PR #383 fixes the same class in the subagent guard).

## Context
The state guard's front gate (`referencesPattern` in `core/shell-match-views.ts`) decides whether a line names
guarded state. Part of that test cuts every matching view into tokens and asks whether a glob token may reach a
guarded directory (`tokenGlobHitsGuardedDir`). It cut tokens on whitespace alone.

bash ends a word at an unquoted metacharacter (`;`, `&`, `|`, `(`, `)`, `<`, `>`). So in `(rm -rf .claude/stat*)`
the word `.claude/stat*` is a glob over the state directory. As a token, though, the glued `)` stayed in the last
path segment. `stat*)` matches no guarded name, the front gate saw nothing guarded, and the line was allowed. The
same held for `{ rm -rf .claude/stat*;}`, `rm -rf .claude/stat*|cat`, `(rm -rf /tmp/claude-sub*)` and a glob a
subshell runs (`(.claude/stat*/run)`). The spaced spellings were all blocked.

## Options Considered
1. **Cut each token at the metacharacters, and test only the parts.**
   - Cons: the views are quote-collapsed, so a quoted metacharacter is cut too. `find / -path
     '/tmp/[!;]laude-subagents' -delete` would lose the bracket expression that matched the subagent directory.
2. **Test the parts beside the uncut token, every part (the first cut).**
   - Pro: every glued spelling gets its spaced spelling's verdict.
   - Cons: a part that is only a substitution's output (`$(cat f);`) stands alone as the opaque tag. The tag matches
     every one-segment guarded directory (`.loom`). The first cut moved 229 golden verdicts, 225 of them from allow
     to block. Most were loops such as `for f in $(git diff --name-only); do npx prettier --write $f; done` and
     `cd $(git rev-parse --show-toplevel); npm test`. Main already blocks the spaced form of each, but not the
     common glued one.
3. **Test the parts beside the uncut token, except a part that is only substitution output (chosen).**

## Decision
- `globTokens` tests each whitespace token, and beside it each part a run of word-ending metacharacters cuts from
  it. Never instead of it: the quoted pattern of option 1 keeps its reading.
- A part made only of substitution outputs (`onlySubstitutionOutput`) is not tested on its own. Whether a
  standalone opaque output should put a line in scope is a precision decision about the opaque tag, not about
  word boundaries. This change does not make it.

## Consequences
- Blocked now: a glob with literal text glued to a metacharacter, in every position. That covers a subshell, a
  group, a background job, a pipe, a list, a redirect glued after the glob, and a glob a subshell or pipe runs.
  `tests/core/guard-state-file-write-targets.test.ts` pins each form, plus a property over every wrapping of a
  guarded glob. The guard differential golden moved on 36 commands; 33 moved from allow to block, each a glob
  glued to a metacharacter.
- A read inside a subshell stays blocked, as main blocks `(ls .claude/state)`. So `(ls .claude/stat*)` is now
  blocked too, where the fail-open had allowed it.
- **Known gap (unchanged):** a substitution's output glued to a metacharacter (`rm -rf $(cat f);`) is out of scope,
  while `rm -rf $(cat f) ;` is in scope. The output may be `.loom`.
- **Open question:** a standalone substitution output puts a line in scope (`kill $(pgrep x)`,
  `cd $(git rev-parse --show-toplevel) && npm test`). That is because it may name a one-segment guarded
  directory. Narrowing it, or widening the cut to its glued form, is a decision about the opaque tag's precision
  that is still open.
