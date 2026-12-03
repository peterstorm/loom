# ADR-0125: Word tags are reserved code units no outside text can spell

## Status
Accepted (2026-12-03). Amends ADR-0117 (how a tag is represented, and how text from outside the codec is read) and
ADR-0120 (a typed `≡` as a move's target). Closes loom#314.

## Context
ADR-0117 made a substitution's output a tagged word part, carried through the text grammar as one character: `∗`
(U+2217) for an opaque output and `≡` (U+2261) for a known heredoc word. The codec read any text, the command line
included, through `wordParts`, so a `∗` or `≡` the agent typed was read as the tag. ADR-0117 accepted this on one
claim: the collision "errs in one direction only". A typed `∗` is unknown text, which is never judged less strictly.
A typed `≡` is "judged exactly as a literal character outside the literal class". ADR-0120 then carved out one
exception: a typed `≡` as a move's target makes the move unknown.

A property test checked the claim by comparing each corpus line that holds `≡` with the same line holding `é`. Two
seeds broke it (loom#314):

- **Seed -1738217191**, `rm -rf && awk -F'"' '{t+=$2} END {print t}' '≡' < ${x:+.claude/state}`. The state guard
  blocked the line with `≡` and allowed it with `é`. `literalSpelling` returns null for any word that holds a tag,
  so the awk classifier (`readsAwkLiterally` → `isReadOnlyAwkInvocation`) found an operand with no value and
  refused to call the line read-only. Inside single quotes `é` has a value. So "judged exactly as `é`" was false
  wherever a word is read through its quotes.
- **Seed 1402625251**, `sh <<EOF⏎cd ≡⏎EOF && rm -rf >> *.json`. The heredoc never closes, so its body is
  `cd ≡` and then `EOF && rm -rf >> *.json`, both run by `sh`. With `≡`, the body's move was unknown (ADR-0120's
  carve-out), and all three subagent contexts refused the write. With `é`, the move was placed, and only the
  context with no known working directory refused. The property's escape hatch compared only the moves of a line's
  own segments, never those in a body that a shell runs. So the carve-out leaked into a verdict the property held
  to strict equality.

The issue reported both lines as fail-opens, with `≡` allowed and `é` refused. A direct probe shows the opposite.
Vitest's `toBe` diff names the `≡` line's decisions "Expected" and the `é` line's "Received", and the report swapped
them. In both lines the `≡` spelling was stricter, so neither is a fail-open. The defect is still real. A guard
must not read the agent's own text as a word part it did not write. A collision that happens to err strictly here
is one stage away from erring the other way. It also made the guards refuse lines bash runs harmlessly, such as
`ls /opt/loom/mach∗`, where `∗` is a literal byte sequence, not a glob.

The same collision had siblings:

- **ANSI-C escapes.** `decodeAnsiC` decoded `$'\u2217'` and `$'\u2261'` into the tag characters, so an escape
  could spell a tag too.
- **A crash.** `$'\U110000'`, or any `\U` escape past U+10FFFF, made `String.fromCodePoint` throw. Both guards
  crashed on any line holding one. The hook fails a crash closed (exit 2), so the line was refused for a reason no
  rule states. Bash itself just writes bytes for it.
- **Operator configuration and script text.** `LOOM_SUBAGENT_DIR` was read through `wordParts`, and so was every
  script the subagent guard reads. Both could therefore hold a tag.

## Options Considered

1. **Tags are reserved code units, and outside text is parsed into text that cannot hold one (chosen).**
   - Pros: the collision is impossible by construction, not argued safe. Every stage keeps reading tags exactly as
     it does today, because the grammar is still text. The guards' decisions show tags as the same glyphs as
     before, so no decision moves except on a line that holds a typed glyph.
   - Cons: a refusal must render tags for display. A typed reserved code unit is shown as U+FFFD.
2. **Tags are lone surrogates, which no well-formed text holds.**
   - Cons: a code-unit reader (`segmentGlobMatches` walks `glob[i]`) sees the low half of any astral character
     the agent types. If a tag were a surrogate, such a reader would take that half for the tag. Every reader
     would have to walk code points, and a future code-unit reader would bring the collision back.
3. **Keep the glyphs as tags and escape the glyphs in outside text.**
   - Cons: the escape must itself be a reserved character, so this is option 1 with the roles reversed. Decisions
     would also show the escape character wherever the agent typed a glyph.
4. **Carry word parts through the whole grammar.** This is ADR-0117's option 2, rejected there for the same
   reasons.

## Decision
- **The representation.** Each tag is one code unit of the noncharacter block U+FDD0–U+FDEF, which Unicode reserves
  for a program's internal use. Opaque is U+FDD0, known-word is U+FDD1. No such code unit is half of a surrogate
  pair, so code-unit readers and code-point readers read the same tags. The tag table's `tagRow` refuses, when the
  module loads, a tag character outside the block or not exactly one code unit. It also refuses a glyph that holds
  a reserved code unit. Source spells each reserved code unit as an escape, never as the invisible character.
- **The boundary parse.** `literalText(raw): LiteralText` in `core/shell-word-parts.ts` is the only way outside
  text becomes guard text. It reads every code unit of the reserved block as U+FFFD, a literal character outside
  the literal class, and keeps every other code unit in place. It is total, idempotent and length-preserving.
- **The parse in the types.** Three brands in `core/shell-word-parts.ts` carry the parse:
  - `GuardText`: text the guard judges, every tag in it one the codec wrote. `literalText` and `renderWordParts`
    mint it.
  - `LiteralText`: guard text with no reserved code unit at all. Only `literalText` mints it.
  - `DisplayText`: text a refusal shows. Only `displayText` mints it, and no grammar entry takes it.

  A structure of outside text is read by one walk, `literalFields`. It reads every string the structure holds:
  fields, array items, set entries, map keys and values, and what its functions return. Its type,
  `LiteralFields<T>`, is `T` with every free string as `LiteralText`. A field added to the structure is read with
  the rest, because no caller lists the fields. The entries take only parsed types:
  - `guardStateFileDecision` reads the command line (`literalText`) and the configured locations (`literalFields`).
    `guardScope` takes only `LiteralLocations`, and the decision's root (`decide`) takes only `LiteralText`.
  - `readAuthorityLine`, the one entry of both subagent decisions, reads the command line and the whole context
    once. The parser's root (`lineParser`) takes only `LiteralText`. Every judgment takes only the read context
    (`LiteralContext`), never the observed one. The walk reads the working directory, home, run and protected
    directories, read-only scripts and the search path, and whatever the filesystem port answers: a canonical
    path, a script's text and a reason. A canonical path is compared only literally, with roots read the same
    way, so a run whose real name holds a reserved code unit still matches its alias.
  - `decodeAnsiC` reads what it decodes, once, on the way out.

  The brand stops at the grammar's entries. A body, program or word the grammar cuts from guard text is guard
  text too, but it stays a plain `string`. Branding it would make every slice and join in the scanners re-mint
  the brand with a cast that checks nothing. So `wordParts` takes a `string` as well: its callers in the grammar
  pass derived text, and the one caller that spells configuration (the protected placeholder) gets its
  directory from `LiteralLocations`.
- **Display.** Each tag row carries its glyph: `∗` for opaque, `≡` for known-word. `displayText(guardText)`
  renders each tag as its glyph and returns `DisplayText`. The state guard's block message (`blockFor`) shows
  the offending segment and every link of its chain this way. A subagent refusal and a verify invocation are
  shown by one walk, `displayFields`, over every string field they hold. `SubagentAuthorityRefusal` is the
  display form of the judged refusal, and `SecurityAuditVerifyInvocation` is the display form of the found
  invocation. A field added to a rule is shown with the rest. A static invocation's arguments come from the
  opaque view, where a word holding a tag is unresolved, so they never hold one, and showing them leaves them
  as they are. Display text is never judged again: no grammar entry takes it.
- **ANSI-C.** A code point past U+10FFFF decodes to U+FFFD instead of throwing, which crashed both guards on any
  line holding one. Every decoded body goes through `literalText`.
- **Typed glyphs.** A `∗` or `≡` typed on the line, written in a script, set in configuration or decoded from an
  escape is the literal character it is. It is judged exactly as `é` is, as a move's target too, because ADR-0120's
  carve-out now applies only to a tag the scan wrote. A typed reserved code unit is judged as U+FFFD.

## Verdict changes
The golden (`engine/tests/fixtures/guard-differential/golden.json`, 14,657 lines) was replayed against this change:

- 13,830 lines hold no glyph. Every verdict is byte-identical, block messages included, because tags still show
  as `∗` and `≡`.
- 827 lines hold a typed glyph. Each now gets exactly the decisions of the same line with `∗` spelled `ö` and `≡`
  spelled `é`, with the glyphs shown back. This is ADR-0117's neutral-respelling standard. The replay checked all
  827 lines byte for byte.
- 127 of those lines moved, and the golden was re-recorded. The new sha256 is
  `6281ee5eb44c4cea4ab2ee22d53f460c0e8dc6c2b4ebd4ac8be368ef9127d657`.
  - 59 lines moved only a digest. A message or path names the glyph where it named a tag's reading.
  - 68 lines moved a decision kind:
    - 98 verdicts moved toward allow, 1 toward refusal, and 29 changed only their refusing rule;
    - 1 verify invocation count went from 1 to 0, because no word can now be read as a runtime part there.

  Every move toward allow is a line where a typed `∗` was read as a wildcard or a typed `≡` as an unreadable word
  or an unknown move. Bash reads both as literal characters. Two examples:
  - `PATH=/opt/loom/mach∗` was refused as reaching the machine definitions, but it names the literal file
    `mach∗`.
  - `sh -c 'sh' <<EOF⏎CDPATH=/tmp cd "∗"⏎EOF` was blocked as an unknown move, but it moves to a directory
    literally named `∗`.

  None of these moves is a fail-open: each new verdict is the one the guards already gave the same line spelled
  with an ordinary non-ASCII letter.

The review follow-up (rf-316-1) moved the parse into the types and replaced the hand-listed context read and
display mappings with the two walks. It moved no golden line. It changed one message: a reason the filesystem port
gives for an unreadable script is now read as outside text too. A reserved code unit in that reason shows as
U+FFFD, where the hand-listed read had left it unread and the display mapping then showed it as `∗`.

## Tests
- `tests/core/guard-differential.test.ts`, "tag glyphs and reserved code units typed on the line":
  - both loom#314 lines, judged with `≡`, `∗`, `é`, `ä`, U+FDD0, U+FDD1, U+FDEF and U+FFFD. Each spelling must get
    the same decision kinds and the same decisions byte for byte (a reserved code unit shows as U+FFFD);
  - both seeds replayed through the property's own arbitrary (`commandLine.filter(includes "≡")`), each asserting
    that the replay drew the loom#314 line;
  - the property itself, over corpus lines holding either glyph. Each line must get exactly its neutral
    respelling's decisions. The same line with reserved code units must get exactly the decisions of U+FFFD. No
    decision may show a reserved code unit. A floor of refusing lines keeps it from passing vacuously;
  - a substitution's output still completes a guarded path, and a refusal shows it as `∗`, in the state guard's
    offending segment and in every link of its `In chain:` line;
  - a move to a real known word is unknown, while a move to a typed `≡` is the move it is;
  - ANSI-C escapes of a glyph, of a reserved code unit and of a code point past U+10FFFF read as their neutral
    spelling and never crash.
- `tests/core/shell-word-parts.test.ts`:
  - each tag is a reserved code unit and is not its glyph;
  - `literalText` leaves no tag, replaces exactly the reserved code units position for position, and is idempotent;
  - `displayText` shows each tag as its glyph and everything else as it is;
  - `literalFields` leaves no reserved code unit anywhere in a structure, sets and maps included. It is
    idempotent, and it reads what a function returns while passing the function's arguments through unchanged.
    `displayFields` leaves no reserved code unit, and it shows a structure that was read as it is;
  - `@ts-expect-error` pins the brands: a plain string is not `LiteralText`, display text is not guard text,
    guard text is not display text, and a scope refuses locations that were not read;
  - a subagent dir holding a reserved code unit or a glyph gets exactly the decisions of its neutral spelling.
- `tests/core/shell-normalize.test.ts`: `decodeAnsiC` reads reserved code units and out-of-range code points as
  U+FFFD and glyphs as themselves.
- `tests/core/subagent-authority.test.ts`:
  - the splice tests use real substitutions, and a typed glyph in a bound value or beside a known word is judged
    as `é`;
  - a run directory whose name holds a reserved code unit is refused named directly, named with U+FFFD and
    reached through a symlinked alias. A mutant that leaves the canonical path unread fails the alias case;
  - one case for each refusal rule and each verify invocation, with `$(…)` in every word. Each field that carries
    the line's text shows `∗`, and no field holds a reserved code unit;
  - one case for each context field: cwd, home, protected directories, read-only scripts, the search path and a
    script's text. A reserved code unit there gets exactly the decision of U+FFFD, and an ordinary spelling gets
    a different one. A reason the filesystem gives with a reserved code unit shows U+FFFD, not a glyph.
- Mutants of the walks fail these tests:
  - a context walk that reads nothing fails every per-field case;
  - one that leaves functions unread fails the script-text, reason and alias cases;
  - a display walk that shows nothing fails every rule and invocation case whose fields hold a tag.
- Every new test above fails on the code before this change, except the display pins, which pin behavior that did
  not change.
- The property ran at 20,000 runs for each of three seeds (314 and both loom#314 seeds) with no counterexample.

## Consequences
- No text from outside the codec can spell a tag. A tag in guard text is always one the substitution scan wrote.
- Outside text that skips the parse does not compile at an entry. Each entry takes `LiteralText`,
  `LiteralLocations` or `LiteralContext`. A new field of the context or the locations is read by the walk, and a
  new field of a refusal is shown by the walk. One obligation stays outside the types: a new decoder inside the
  grammar, whose input is derived and so unbranded, must return `LiteralText`, as `decodeAnsiC` does.
- In a binding's value, a known-word tag is now reached only by its meaning. Values are read from the opaque view,
  which holds no known-word tag. The table's `splices: false` is pinned by the codec's meaning tests.
- Refusals still show `∗` and `≡`, so a message cannot tell a typed glyph from a tag. It is display only, and no
  stage judges it.
