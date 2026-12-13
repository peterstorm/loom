# ADR-0148: The state guard cuts a glob at a metacharacter, and substitution output alone names nothing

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

Cutting at the metacharacters exposed a second question. A substitution's output is the opaque tag, matched like
`*` so that it can complete a guarded name (`.claude/stat$(printf e)`). Standing alone as a word, the tag matches
every one-segment guarded directory (`.loom`). So any line using a substitution's output as a word was in scope:
`kill $(pgrep x)`, `cd $(git rev-parse --show-toplevel) && npm test`, and `rm -rf $(cat f)`. The same line with a
variable (`kill $X`, `rm -rf $X`) was not. Glued to a metacharacter (`for f in $(git diff --name-only); do`), the
output had escaped only because the old cut never separated it.

## Options Considered
1. **Cut each token at the metacharacters, and test only the parts.**
   - Cons: the views are quote-collapsed, so a quoted metacharacter is cut too. `find / -path
     '/tmp/[!;]laude-subagents' -delete` would lose the bracket expression that matched the subagent directory.
2. **Test the parts beside the uncut token, and keep the opaque tag matching alone.**
   - Cons: moved 229 golden verdicts, 225 of them from allow to block. Most were everyday loops such as
     `for f in $(git diff --name-only); do npx prettier --write $f; done`.
3. **As 2, but never cut a part that is only substitution output loose.**
   - Cons: `rm -rf $(cat f);` is out of scope while `rm -rf $(cat f) ;` is in scope. Every everyday spaced use
     stays blocked.
4. **As 2, and a token that is only substitution output names nothing (chosen).**
   - Pro: a substitution's output is judged as a variable's value is. Spaced and glued spellings agree.
   - Cons: `rm -rf $(cat f)` is allowed though `cat f` may print `.loom`, as `rm -rf $X` already is.

## Decision
- `globTokens` tests each whitespace token, and beside it each part a run of word-ending metacharacters cuts from
  it. Never instead of it: the quoted pattern of option 1 keeps its reading.
- `tokenGlobHitsGuardedDir` refuses a token whose every path segment is only substitution output
  (`onlySubstitutionOutput`, `.` segments dropped). Such a token carries no literal text, so it names nothing, as
  `$X` names nothing. A word-ending metacharacter counts as no text too, since no guarded name holds one. That
  makes the uncut token `$(cat f)/$(cat g))` agree with its cut part.
- A substitution's output still reaches guarded state in two ways. It can complete the literal text beside it
  (`.claude/stat$(printf e)`, `$(cat f)/state`), and the opaque tag still matches like `*` there. And the text its
  body spells is read by the substitutions-literal view (`$(echo .loom)`), where a body that writes is judged
  recursively.

The state guard is defence in depth, not the proof (`docs/security-audit.md`). It already admits a variable whose
value it cannot see. Treating an opaque output the same way removes a false positive on most loops, `kill` and
`cd` lines, and gives up nothing a variable did not already give up.

## Consequences
- Blocked now: a glob with literal text glued to a metacharacter, in every position. That covers a subshell, a
  group, a background job, a pipe, a list, a redirect glued after the glob, and a glob a subshell or pipe runs.
  `tests/core/guard-state-file-write-targets.test.ts` pins each form, plus a property over every wrapping of a
  guarded glob.
- Allowed now: a line whose only reference to guarded state was a word of substitution output. That covers
  `kill $(pgrep x)`, `cd $(git rev-parse --show-toplevel) && npm test`, every `for f in $(…); do` loop,
  `rm -rf $(cat f)` and `eval "$(cat /tmp/v)"`. A property pins that such a word gets the verdict of the same
  word spelled with variables, in every wrapping tested, glued or spaced.
- The guard differential golden moved on 574 commands, on the state verdict alone:
  - 33 from allow to block, from the glob cut. Each is a glob glued to a metacharacter.
  - 433 from block to allow, from the substitution-output rule. Each was a line whose one front-gate reference was
    a word of substitution output, and its core is already allowed when spelled with a variable.
  - 108 kept block and changed only the recorded reason.
  `tests/core/guard-differential.test.ts` pins examples of each kind beside the spelling whose verdict it now
  equals.
- A read inside a subshell stays blocked, as main blocks `(ls .claude/state)`. So `(ls .claude/stat*)` is now
  blocked too, where the fail-open had allowed it.
- **Residual:** `cd $(cat f) && rm -rf state`, and even `cd $(printf .claude) && rm -rf state`, are allowed. A
  move to an unknown target puts a line's chains in scope only when the line names guarded state somewhere else.
  That is the existing working-directory residual (`docs/feature-guard-map.md`), now reached through an output as
  it already was through a variable (`cd $X && rm -rf state`).
