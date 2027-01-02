# ADR-0199: The guards read brace expansion one word at a time

## Status
Accepted (2026-12-26). Changes how the matching views of [ADR-0148](ADR-0148-the-state-guard-cuts-a-glob-at-a-metacharacter.md)
expand braces, and with it one verdict of [ADR-0142](ADR-0142-a-file-list-entry-is-a-repository-path-never-a-glob.md).
Amended 2026-12-30: both guards read a whole command within one budget.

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
   - Pros: the choices of two words never multiply. No guarded name holds a blank, so each lies within one word.
   - Cons: a view no longer shows which blanks were quoted, so both readings are needed.

## Decision
**`braceWords` finds every word that brace expansion can make of a view, and each word is matched by itself.**

- **Where a group ends is bash's rule.** It ends at the first `}` of its own level with a comma, or a `..`, of that level
  before it, and an earlier `}` is text. A `{` that opens neither a list nor a sequence is text, and the groups after it are
  read as if it were not there. Only what follows a `{` decides this.
- **What was quoted is read both ways.** A view no longer shows quotes, and the text may be another shell's program. So a view
  with braces or a bracket is made twice: once as before, and once with each quoted brace, comma, blank, metacharacter and
  class character marked as the text it is to this shell. The word normalizer writes the mark, since it alone knows the quotes.
- **A word is read in the parts a name can lie in.** A guarded name holds no comma and no metacharacter either, so a word is cut
  there too, outside its groups. Without that, one line of JSON is one word whose objects multiply. A part keeps the comma it
  was cut at, so `.*,` in a pattern does not become the glob `.*`.
- **A name reaches over such a character in two ways.** In a bracket class: so where a part ends within one, by the text its groups
  have made of it, the part is read on. Its class is then one that matches any character if it could be several, or the objects of
  a JSON array would multiply in it. And by a parent segment that folds it away: a word with one is read whole as well.
- **A word that ends inside a group is read by itself too.** To bash the `{` is then text: in `s[{t,x]ate }` the `}` belongs to
  another word.
- **A bracket class is bash's:** a `]` that comes first is a member, `[[:alpha:]]` is read as any character, and a quoted `!`,
  `^`, `-` or `]` is itself.
- **A part may begin inside what looks like a group:** after a blank or a metacharacter. Its groups owe nothing to the braces
  before it. A `{}` is text where bash begins to read, at the start of a word and after a group. A view shows `{''}` the same
  way, and that is no such text, so a word with one is read both ways.
- **Where versions of bash differ, both are read.** bash 5.2 drops the braces of `sta{te/..{,}}`, which holds a `..` and a comma
  that is quoted or of a deeper level. bash 5.3 keeps them.
- **A range too long to count through is the glob `[-0-9]*`**, which matches every number in it.
- **Two bounds fail closed.** The choices of groups in one part may multiply to 256. And one decision may spell out 128 million
  characters over all the texts it reads, a budget that every view spends from, so that neither brace groups nor optional
  parameters can keep the guard reading without end. The amendment below makes that budget the whole decision's.
- **A configured directory whose name holds a blank, a comma or a metacharacter** is matched against the text as one word.

The backslash that a letter sequence passes is read now as well. And folding a path's parent segments takes one pass, where it
took a time that grew with the square of the length.

**Rejected on the way:** finding the classes that hold a comma in the text before its groups are read. A group can offer the `[` or
the `]`, and `{Y..a..2}` spells one without holding it, so such names were allowed. The lookahead it needed took cubic time.

## Consequences
- Allowed now: a script, or a list of paths, whose groups stand in separate words. On 176,887 real command lines the change
  freed 483, each refused for the size of its expansion alone. It refused one that was allowed, which spells a guarded path in
  nested braces. The heaviest spent less than a third of the budget.
- Blocked now: a guarded name completed by a group inside braces that are no group, by a group that ends at a later `}` or
  holds a quoted brace, or by a group that an earlier word's `{` took the end from.
- Refused: a part whose groups multiply past 256, or a word with a parent segment whose groups do. None of those lines holds one.
- Still open: a parent segment that a command prints (`.claude/a/$(echo ..)/state`). The views of
  [ADR-0148](ADR-0148-the-state-guard-cuts-a-glob-at-a-metacharacter.md) do not fold a substitution's output.
- `rescope-task --remove-file` with unquoted globs over unguarded paths is allowed: the reason it was refused was the size of
  its lists.
- The guard differential golden moved on 13 commands. 9 went from allow to block, each with `.claude/{state,x}` in a function
  body or a group command. In 4 the authority guard names the first path of a group where it named the last.
- `tests/core/guard-brace-words.test.ts` takes bash as the judge: every name in a word that bash makes of a random line is
  found, and one word with nested groups is read as exactly the words bash makes of it.

## Amendment (2026-12-30): one budget for a whole decision, in both guards
The State File guard spent one budget over all it spelled out. The subagent authority guard gave each word a budget of its
own, and nothing bounded what the words of a line cost together. Other work multiplies there too: each `cd` that may fail
doubles the directories a later word is placed in, and each of those paths is resolved in the filesystem.

**Options**
1. **A bound for each kind of work** (so many directories, so many paths, so many words).
   - Cons: the kinds multiply with each other, so each bound must be low enough for the worst of the others, and then
     refuses commands that are cheap to read.
2. **A time limit.**
   - Cons: the answer depends on the machine and its load. The same command is then allowed once and refused once, and no
     test can hold it.
3. **One budget of units that all work of a decision spends from (chosen).**
   - Pros: the same command gets the same answer everywhere, and a test can assert what was spent.
   - Cons: the price of each kind of work is an estimate, set by measuring.

**Decision**
- **One decision holds one budget of 128 million units**, a unit being one character spelled out (`ReadingBudget` in
  `core/shell-match-views.ts`). Every reader takes the decision's budget as a parameter that it cannot leave out.
- **Work is charged before it is done:** spelling out, matching, parsing, placing a path in a directory, resolving a path
  (for each of its levels, since the filesystem is asked at each), and reading a script. A value is charged at its length
  for each place it is written in, and a directory at its length for each place it is reached from, before either is
  built: a guard whose process is killed for its memory refuses nothing.
- **What is not charged grows with the text and no faster.** A product is bounded before it is made, not cut after; a walk
  that looks for the end of something finds all the ends once; and a list is added to another one item at a time, since a
  call takes only so many arguments.
- **A spent budget refuses.** A reader that cannot pay answers as if its text could name anything, and whoever asked stops
  there. The refusal has a reason of its own, `too-much-to-read` in the authority guard. It does not say that the command
  changes authority; it says to split the command, and to write long text with the Write tool.
- **Every reading of the same walk answers for it:** the decision, the Git pass of an implementation attempt
  ([ADR-0221](ADR-0221-an-implementation-attempt-writes-no-git-state.md)) and Pi's check of `verify --from`.
- **A refusal found before the budget is spent stands**, with its own reason.
- **What repeats is judged once:** the equal pieces of one word, a move that cannot be placed, a path that was resolved
  before, and whether a line may concern authority at all. A property test holds that judging the distinct pieces finds the
  same first piece as judging all of them.

**Consequences**
- On 335,223 real command lines the authority guard refuses 6 that it allowed, each for its size, and allows none that it
  refused. Those 6 are between 919 and 6,521 characters long: what counts is how the parts multiply, not the length. 5 more
  were refused before and now get this reason.
- The State File guard changes no answer on those lines. One spends its whole budget, and it was blocked before.
- Half of the lines cost the authority guard less than 68,000 units, and 999 of 1,000 less than 2.1 million.
- The Git pass and the check of `verify --from` spend at most 8 million units on any of them.
- 79 kinds of text built to cost the most, each at 16, 64 and 256 KB, were read by both guards and by those two in a
  process that is given 3 GB. None was killed, the largest took 1.1 GB, and the slowest 16 seconds. Before every product was
  charged first, some were killed at 64 KB.
- Loops and long scripts that change directory many times are what meets the bound. Absolute paths, or one `cd` at the
  start, keep a command far below it.
