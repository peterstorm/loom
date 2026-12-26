# ADR-0199: The guards read brace expansion one word at a time

## Status
Accepted (2026-12-26). Changes how the matching views of [ADR-0148](ADR-0148-the-state-guard-cuts-a-glob-at-a-metacharacter.md)
expand braces, and with it one verdict of [ADR-0142](ADR-0142-a-file-list-entry-is-a-repository-path-never-a-glob.md).

## Context
The state guard asks whether a line could name guarded state under any expansion bash may make of it
(`referencesPattern` in `core/shell-match-views.ts`). For braces it spelled the whole line out once for every combination of
its groups, at most 256 times. A line with more combinations counted as a reference to guarded state, so it had to be
read-only.

That was wrong in both directions.

- **It refused harmless lines.** The groups of unrelated words multiply over a line, though bash expands each word by itself.
  A `node -e` script with six object literals of two or three fields is past 256. Agents that tried a design out in a few
  lines of JavaScript were refused, and told that they had touched Loom's state.
- **It allowed harmful ones.** A `{…}` without a comma of its own was passed over with all it held. A group command and a
  function body are such braces, so `{ rm -rf .claude/sta{te,x}; }` was allowed, while the same `rm` alone was blocked.
- A numeric range of more than 256 was read as the literal text `{1..300}`, though its comment said that it failed closed.

## Options Considered
1. **Raise the bound.**
   - Cons: the product grows with every object literal, so any bound is soon met, and the time grows with it. The hole stays.
2. **Read an inline program's quoted text without brace expansion.**
   - Cons: a view no longer shows quotes, and `bash -c 'rm -rf .claude/sta{te,x}'` must stay blocked. The hole stays.
3. **Read the words of a view, each by itself, as bash does (chosen).**
   - Pros: the choices of two words never multiply, and nothing is left out. No guarded name holds a blank, so each lies within
     one word.
   - Cons: a view no longer shows which blanks were quoted, so both readings are needed.

## Decision
**`braceWords` finds every word that brace expansion can make of a view, and each word is matched by itself.**

- **Where a group ends is bash's rule.** It ends at the first `}` of its own level with a comma, or a `..`, of that level
  before it, and an earlier `}` is text. A `{` that opens neither a list nor a sequence is text, and the groups after it are
  read as if it were not there. Only what follows a `{` decides this.
- **What was quoted is read both ways.** A view no longer shows quotes, and the text may be another shell's program. So a view
  with braces or a bracket is made twice: once as before, and once with each quoted brace, comma and blank marked as the text
  it is to this shell. The word normalizer writes the mark, since it alone knows the quotes.
- **A word may begin inside what looks like a group:** after a blank, after a metacharacter, and after a `{}`, which bash reads
  as text where it begins a word. Such a word is read by itself too when the braces before it may hide what it names: when
  they take the `}` of a group in it, or cut it at a comma that a bracket class or a parent segment reaches over. Reading every
  such word would refuse a line of JSON: a word that begins in one object runs on through the objects after it.
- **A range too long to count through is the glob `[-0-9]*`**, which matches every number in it.
- **Two bounds fail closed.** The choices of groups in one word may multiply to 256. And one decision may spell out 128 million
  characters over all the texts it reads, a budget that every view spends from, so that neither brace groups nor optional
  parameters can keep the guard reading until its hook is ended.
- **A configured directory whose name holds a blank** is matched against the text as one word, as before.

Three spellings near this one were open as well, and are read now: the backslash that a letter sequence passes, a bracket class
that holds a `[`, and a path with many parent segments, which took a time that grew with the square of its length.

## Consequences
- Allowed now: a script, or a list of paths, whose groups stand in separate words. On 88,444 real command lines the change
  freed 230, each refused for the size of its expansion alone. It refused one that was allowed, which spells a guarded path in
  nested braces. The heaviest spent a ninth of the budget.
- Blocked now: a guarded name completed by a group inside braces that are no group, by a group that ends at a later `}` or
  holds a quoted brace, or by a group that an earlier word's `{` took the end from.
- Refused: one word whose groups multiply past 256, such as a script written without a single blank. A few of these were
  allowed before, where braces that are no group hid the groups in them. None of 176,887 real command lines is one.
- `rescope-task --remove-file` with unquoted globs over unguarded paths is allowed: the reason it was refused was the size of
  its lists.
- The guard differential golden moved on 13 commands. 9 went from allow to block, each with `.claude/{state,x}` in a function
  body or a group command. In 4 the authority guard names the first path of a group where it named the last.
- `tests/core/guard-brace-words.test.ts` takes bash as the judge: every name in a word that bash makes of a random line is
  found, and one word with nested groups is read as exactly the words bash makes of it.
