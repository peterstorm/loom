# ADR-0205: A segment is let out of scope only when the line is followed

## Status
Accepted (2026-12-27). Closes loom#400. Amends
[ADR-0113](ADR-0113-the-shell-guards-judge-awk-cd-and-loops-by-what-they-write.md).

## Context
The state-file guard judges a line that names guarded state one pipe-chain at a time. A chain that names none is not
judged, so `npm test; jq . <state>` runs. Two rules put more in scope:

- A line that binds a name has every chain judged, because the name could carry a guarded path into any of them.
- A chain is one unit, because a pipe carries what the left side prints into the right side.

Both also refused lines that carry nothing. loom#400 reports four such refusals: a helper beside a state read, a
background helper logging to a scratch directory, a test run redirected to a scratch file, and `sed` with `|` as its
delimiter. With their paths written out, all four were already allowed. They were still refused with the scratch
directory or the file in a variable (`T=/tmp/s; … > $T/out; jq . <state>`), and so was a program piped into a read.

## Options Considered
1. **Judge each segment alone.** Rejected. Names, moves, descriptors, files and pipes carry from one segment to the
   next, so a segment's own text does not say what it does.
2. **List what carries, and allow every other line.** Rejected: what the list misses is allowed.
3. **Release a segment only when the line is proven to give it nothing (chosen).** What the proof does not cover is
   judged as before. A gap in the proof costs a retry.

## Decision
A segment that names no guarded state is *released*, meaning it runs whatever program it is, when all of this holds:

- **The line is followed** (`followedValues` in `core/shell-followed-values.ts`):
  - Its bindings lead it. Each is `NAME=value`, ends with `;`, a newline or `&&`, and is the only one of its name. So
    the value is held, in this shell, before the first command runs.
  - Each value is one plain literal, and does not lead toward guarded state.
  - The rest is a flat list of simple commands, with no here-document.
  - No command mentions a bound name except to read it as `$NAME` or `${NAME}`, or uses any other `${…}`. None runs a
    builtin that can bind a name the line does not show, or `exec`.
- **The segment's words are known.** With the values written in, each word has one static spelling. None names guarded
  state or a directory above it, also behind a fused option or inside a quoted program. A `$NAME` this shell does not
  expand, in single quotes or escaped, is not known.
- **Nothing is piped into it.** It stands alone, or it starts a chain whose next segment names guarded state and is
  judged.
- **No directory change may lead toward guarded state, and no state read is saved to a file.**

A released segment does what the same command does on a line that binds nothing, and such a line was already allowed.
Every other segment is judged as before, and so are the bindings.

## Consequences
- The four commands of loom#400 are allowed, with their paths written out or in a variable.
- These stay refused, because the guard cannot know enough:
  - `T=$(mktemp -d)`, whose value exists only at runtime. Write the directory out instead.
  - A binding after another command (`cd <dir> && T=…`). Put the bindings first.
  - A line that binds and also pipes one program into another, or holds a loop, condition or group around a program.
  - A program whose own text names a state path, such as a `sed` script. Its text is not told apart from its targets.
- The subagent authority guard is not changed. It shares the shell readers, and none of them changed.
- Claude Code and Pi call the same decision, so both get the rule.
