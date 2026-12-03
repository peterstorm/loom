# ADR-0117: Substitution outputs are tagged word parts

## Status
Accepted (2026-12-02). Amends ADR-0113 (known heredoc words and the state guard's placeholders) and ADR-0067 (the
subagent authority guard's spliceable values). loom#286 item 1. Amended (2026-12-02) by "Item 3: one walk, both
views" below (loom#286 item 3). Amended (2026-12-03) by ADR-0125 (loom#314): each tag is now a reserved
noncharacter code unit that no outside text can spell, and `∗` and `≡` are only the glyphs a refusal shows.

## Context
Both Bash guards judge a command line through one shell grammar of text scanners. Before either guard splits a
line into segments and words, `scanSubstitutions` replaces each `$(…)`, backtick and process substitution with a
placeholder. The placeholder stands for output the guard did not read from the line. It was spelled in band:

- the opaque output as the character `∗` (U+2217), exported as a string constant;
- the state guard's guarded placeholder as `active_task_graph_` followed by the letters \_\_subst\_\_, and its
  protected-directory placeholder as the subagent dir followed by /\_\_subst\_\_;
- a known heredoc word as the letters known\_heredoc\_text.

Later stages found these by comparing text. `hasRuntimePart` searched for `∗` and \_\_subst\_\_. `literalSpelling`
searched for all three. The glob character class and the subagent guard's spliceable-value pattern spliced `∗`
into a regex, escaped. `authorityShaped` listed `∗` in a character class.

The type-design review of loom#282 (finding type-design-analyzer-3, deferred to loom#286) named the cost:

- "This segment is unknown at guard time" was a byte pattern, not a type. Any stage that forgot one of the
  compares read the placeholder as literal text. Two of the three spellings are letters, which a pattern or a
  classifier reads as a word. The awk classifier, for example, would read the program known\_heredoc\_text.
  `literalSpelling` refused that only because it listed the spelling.
- The sentinel had to be escaped wherever it was reused in a regex.
- A command that spelled a placeholder itself was misread. `git log x__subst__` holds no runtime part, but the
  guard judged the word as runtime text.

## Options Considered

1. **A closed word-part union, rendered and read by one codec (chosen).**
   - Pros: the scanner's caller says what replaces a body as parts (literal text, the opaque tag, the known-word
     tag), and nothing else writes a tag. Every stage that needs a tag asks the codec, and every match over a part
     or a tag is exhaustive. No tag is spelled with letters.
   - Cons: the shell grammar is still text, so a tag still travels as a character inside the text. A command line
     that holds that character reads as the tag. The Decision says why that is safe.
2. **Carry word parts through the whole grammar** (segment splitter, tokenizer, redirect scan, normalizer, brace
   expansion, glob intersection).
   - Cons: every scanner of the shared grammar would be rewritten at once, and their fail-open history is a
     history of divergence between such scanners. The tag would also cross the regex stages as text in the end.
3. **Keep the spellings and move every compare into one module.**
   - Cons: the letters stay letters, so a stage that reads a word by its characters still reads the placeholder as
     a word. Commands that spell a placeholder stay misread.

## Decision
- **The type.** `core/shell-word-parts.ts` is pure. It defines `WordPart`: `literal` (text the guard read),
  `opaque` (output unknown at guard time) and `known-word` (a known heredoc word, a static operand whose text the
  guard reads from the body, never from the tag). `WordTag` is the union of the two tag kinds.
- **The codec.** Only this module knows the tag characters: `∗` (U+2217) for `opaque`, kept so that refusals still
  show `∗` where a substitution's output goes, and `≡` (U+2261) for `known-word`. Each is one character outside
  every shell syntax class, so a word holding a tag stays one word and the line keeps its segments. *Amended by
  ADR-0125: each tag is now a code unit of the noncharacter block U+FDD0–U+FDEF (opaque U+FDD0, known-word
  U+FDD1), and `∗` and `≡` are the glyphs a refusal shows it as.* One table,
  total over `WordTag`, pairs each tag with its character, its part and its meaning (`TagMeaning`: whether it
  stands in like `*`, may produce a leading `.`, is completed at runtime, and splices as what a substitution
  prints). `renderWordParts` writes parts through it, and `tagAt`, `wordParts`, `holdsAnyTag`, `holdsRuntimeTag`,
  `tagMeaning` and `tagMeaningAt` read them through it. No stage outside the codec compares a tag's name: each
  asks the table what the tag means. A new tag is one table entry, and the code does not compile until it has
  one. The table refuses, when the module loads, a tag character that is not exactly one UTF-16 code unit.
- **A literal part holds no tag character.** The literal part is a class the codec does not export, and
  `wordParts` is its only minter. It mints one only from the text between tag characters, so every part list
  renders and reads back to itself by construction. The class carries a private mark that no object built
  elsewhere can carry, whatever it is cast to. `renderWordParts` reads a literal's text only through that mark and
  throws on a part the codec did not mint, so a forged literal never becomes guard text. An object literal does
  not even type as a `WordPart`. There is no constructor that takes text and refuses a tag character. Such a
  constructor had no caller, and its refusal would only have restated what `wordParts` already guarantees. The
  choice is still to never escape a tag character. The grammar is text and has no escape for one, so an escaped tag
  would still be read as the tag by every later stage.
- **Text from outside the codec is read, never wrapped.** *Superseded by ADR-0125: outside text is first read
  through `literalText`, which reads every reserved code unit as U+FFFD, so it never holds a tag.* The command line
  and operator configuration go through `wordParts`, which is total and reads a tag character as its tag. `renderWordParts(wordParts(text))` is always
  `text`. The protected placeholder spells `LOOM_SUBAGENT_DIR`, which is operator input, so it reads the dir with
  `wordParts`. A tag character in that dir is then judged exactly as one typed on the command line, which never
  widens a verdict (see "Tag characters typed on the line" below). A test pins it: for each tag, directories that
  hold the tag keep the placeholder's bytes and protected class, still block a write through a substitution, and
  block every command that the same directory with `é` in place of the tag blocks.
- **The scanner.** `scanSubstitutions(text, onBody)` takes an `onBody` that returns `readonly WordPart[]` and
  renders them itself. `substitutionOutput(context)` in `shell-substitution.ts` is the one mapping from a
  substitution to its output part. It replaces the knownWordOutput function that ADR-0113 described. A known
  word whose literal starts with `-` is opaque, as ADR-0113 decided.
- **The consumers.**
  - `hasRuntimePart`: a `$`, a backtick or an `opaque` part.
  - `isWildcardStandIn` is true for one character that carries no literal text: `*`, `?` or an `opaque` part.
    `holdsGlob` replaces the exported glob character class. It holds a wildcard stand-in or a `[`. Both live in
    `shell-match-views.ts`, so the glob characters are listed in one place.
  - `segmentGlobMatches` and `leadingDotReachable` read each character's tag. `opaque` matches like `*` and may
    produce a leading `.`. `known-word` matches only itself.
  - `literalSpelling` is null for any word that holds a tag.
  - The subagent guard's `authorityShaped` counts a segment only if it holds a character that is not a wildcard
    stand-in.
  - `spliceable` matches each part. Literal text splices when it is path text or a plain reference. An `opaque`
    part always splices, as ADR-0113 decided. A `known-word` part never splices.
  - Beside the golden, a named test covers each tag arm of `segmentGlobMatches`, the opaque tag's exemption from
    the leading-dot rule, and both tag arms of `spliceable`.
- **The placeholders.** The state guard's placeholder is a part list. The guarded placeholder is the literal
  `active_task_graph_` followed by the output part. The protected placeholder is the subagent dir and `/`
  followed by the output part. A guarded opaque word still has a runtime part and no static spelling. A guarded
  known word is still one static operand.
- **Tag characters typed on the line.** *Superseded by ADR-0125. The claim below failed: a typed `≡` had no
  value inside quotes and made a body's move unknown, where `é` did neither (loom#314). A typed glyph is now the
  literal character it is.* The codec cannot tell a tag character the command holds from one the scanner wrote,
  so it reads it as its tag. This errs in one direction only:
  - `∗` reads as unknown text, which is never judged less strictly than literal text. Old and new code agree here.
  - `≡` reads as a static character outside the literal class, exactly as any such character is read. A property
    test pins this by comparing each corpus command holding `≡` with the same command holding `é`. *Amended by
    ADR-0120: as a directory move's target, `≡` makes the move unknown, because the guard did not read the text
    a real known-word tag stands for. An unknown move still lands where the `é` spelling would, so the decision is
    never more lenient; the property compares the two exactly wherever the guards read the same moves.*
- **The differential golden.** `engine/tests/fixtures/guard-differential/golden.json` pins 14,657 command lines.
  As recorded for this item it held 11,164 (5,365 captured from every guard test suite plus 5,799 sampled with
  seed 286 from a fast-check grammar of the guards' fail-open history, `corpus.ts`). ADR-0120 added the
  directory-change half, and item 3 re-recorded it byte-identical (see "Amendment (2026-12-02), Item 3"). For each
  line it records 5 verdicts: the state guard's decision, the subagent guard's decision in three contexts, and its
  verify invocations. Each verdict is kept as its kind and a digest of its exact JSON.
  `tests/core/guard-differential.test.ts` asserts every verdict byte for byte. `record.ts` re-records the golden,
  and re-recording is the only way to accept a change. The test and the recorder read `golden.json` through one
  parser, `parseGolden` in `verdicts.ts`.

## Verdict changes
The golden was recorded from the implementation before this change and then replayed against the new one:

- 10,791 lines: every verdict byte-identical.
- 313 lines: same verdicts, but a state-guard block message renders a placeholder in its offending segment, and
  the rendering changed. active\_task\_graph\_\_\_subst\_\_ now reads `active_task_graph_∗`, /\_\_subst\_\_ reads `/∗`,
  and known\_heredoc\_text reads `≡`.
- 60 lines hold the literal word \_\_subst\_\_ or known\_heredoc\_text. The old guard read the word as a
  placeholder. Each of the 60 now gets exactly the decisions the old guard gave the same line with the word
  respelled (\_\_sbust\_\_, known\_heredoc\_txet). This was checked on all 11,164 lines. A property test keeps it
  pinned. In four of the 60 a decision's kind changes:
  - ``T=`find -active_task_graph__subst__` `` is now allowed by the state guard (it was blocked). `find` with an
    unknown primary writes nothing.
  - `… then bun cli.ts helper set-phase active_task_graph__subst__ >| >(echo x); fi` is now allowed by the
    subagent guard in two of its three contexts (it was refused as an unresolved helper). `set-phase` is no
    authority helper.
  - ``env `mv '/repo/build.sh'` >(echo submit) >| __subst__ …`` is allowed in two contexts and refused as an
    authority-path write in the third, where it was refused as an unresolved helper in all three. The redirect
    target is the file \_\_subst\_\_.
  - A line holding `${HOME?__subst__}` loses its one unresolved verify invocation, because no word can now be read
    as `security-audit verify`.

  The first three are refusals that became allows. None is a fail-open. The word is literal text in bash, and each
  new verdict is the one the guard already gave every other literal word of the same shape. Each is pinned in
  `guard-differential.test.ts`.

No line whose text does not spell an old placeholder changes any verdict.

## Consequences
- No stage compares text against a placeholder spelling. The only place a tag character appears is the codec's
  table, so the regex escape is gone with the shared sentinel.
- A literal part cannot hold a tag character, so no part list reads back as anything but itself. Text the code
  did not spell itself becomes parts only through `wordParts`.
- A word that spells an old placeholder is judged as the literal word it is.
- A known heredoc word renders as `≡` in a block message, where it rendered as known\_heredoc\_text.
- Tags are still characters in text, because the grammar is text. Typing a tag character never makes a word read
  as more literal than it is. A grammar that carries parts end to end remains option 2, not taken.
- loom#286 item 2 (ADR-0120) holds the verdicts its move resolver moved to the neutral-respelling standard above.
- Later work on loom#286 reuses `substitutionOutput`. The opaque view and the known view render the same parts,
  so one scan can emit both views from a single part list. Item 3 below does that.

## Amendment (2026-12-02), Item 3: one walk, both views
loom#286 item 3 (architecture-tech-lead-3 of the loom#282 review).

### Context
The subagent authority guard reads each line two ways. Every path judgment reads the **opaque view**, where each
substitution is the opaque tag. The read-only classifiers read the **known view**, where a known heredoc word is the
known-word tag. Before this amendment `parseLine` built the two views with two walks:

- it scanned the line with every output opaque and cut the result into pipe-chains;
- it scanned the line a second time with `substitutionOutput`, and cut that text again;
- it kept the second cut's segments only when its chain and segment counts matched the first. Otherwise every
  segment fell back to its opaque text.

The second cut had no basis in bash. A substitution's output never introduces a separator or a segment, so a line
has exactly one cut. Pairing two cuts by counting made "the known view of this segment" a lookup that could miss.

The fallback was never reached. A known word has never stood in the known view as its literal body. Since loom#282
it stood as letters with no separator, and since item 1 as the one tag character `≡`. So the two cuts always agreed.
The risk was structural: a later rendering that took more than one position, or that held a separator, would
silently have turned the known view off, or paired segments wrongly.

### Decision
- **One walk.** `findSubstitutions(text)` is the one quote-aware walk. It returns the text as pieces in order
  (`SubstitutionPiece`), each written run and each substitution with its body and `SubstitutionContext`, ending
  before an unclosed opener. `renderSubstitutions(found, onBody)` derives any rendering from those pieces.
  `scanSubstitutions` is one walk rendered once, and keeps its signature for its callers.
- **Both views from it.** `substitutionViews(text)` renders the one walk twice. In `opaque`, each substitution is the
  opaque tag. In `known`, each is its output part, through `outputRendering`, the one exported rendering of a
  substitution as its `substitutionOutput`. Both renderings are `TagRendering`s, which return exactly one `TagPart`,
  and the codec's table refuses a tag character that is not one code unit. The two views therefore have the same
  length and differ only where a known word stands. `substitutionOutput` now returns a `TagPart`, so a rendering
  that is not one tag does not compile. `SubstitutionViews` is branded, and only `substitutionViews` makes one; it
  checks the two lengths as it mints them and throws on a mismatch, so a misaligned pair is a loud defect at the
  seam, never a distant miscut segment.
- **One cut.** The splitter records where each segment starts (`CommandSegment.start`, `PlacedSegment.start`).
  `viewedPipeChains(views)` in `shell-command-head.ts` cuts the opaque view once and gives each segment
  (`ViewedSegment`) its span of the known view. It takes only the views, so a segment cut from any other text
  cannot be paired with them. `parseLine` reads each `SegmentSite.known` from it. The span cannot miss, because the
  views are aligned position for position. The second cut, the alignment check and the fallback are deleted.
- **The state guard.** It runs no such double scan. `flattenSubstitutions` walks once. `referencesPattern` tests
  whole-text matching bases (literal, empty, wildcard) that are never cut and never paired, so they need no
  alignment. Its empty and wildcard bases now render from one walk, and the wildcard base is `outputRendering`
  itself: the known view's rendering, not a copy of it.
- **Tags by meaning.** Every stage that treats a tag differently from another (the matching views, the
  authority guard's check that a bound value splices faithfully, `splicesFaithfully`) asks the codec what it means (`tagMeaning`, `tagMeaningAt`,
  `holdsRuntimeTag`) instead of comparing its name, so the table is the one place a tag's semantics live.
- **Left alone.** `classifyTestCommandDetailed` in `machine/extract-evidence.ts` compares the raw line's segment
  count with the emptied line's. That check asks a different question: whether a substitution hides a separator in
  the raw cut. It refuses to classify when one does.

### Verdict changes
None. The differential golden was re-recorded from this implementation. It is byte-identical to the one recorded
before, sha256 `d9fe01c9ab8cb773e336323f49e58ba463fc4b5bf5324d47c518216a88d3071e`, 14,657 lines.

A verdict can hide a changed known segment, so the known segments were also compared directly. The old two-cut
code and the new one-cut code read every golden line and, recursively, every heredoc and substitution body:

- 22,963 texts and 50,771 segments;
- 552 segments hold a known word;
- the old code found no misalignment, and no segment's opaque or known text differs.

### Tests
- `tests/core/shell-substitution-views.test.ts`:
  - unit pins: a known word whose body holds every separator, quotes, parens, backticks or `#`; several known
    words in several segments; a typed tag beside a known word; an unclosed opener; one position per tag;
  - properties, on generated lines whose static heredoc words hold separators, quotes and parens, mixed with
    arbitrary shell text:
    - each view equals what the old second scan rendered;
    - the known view has the opaque view's chain and segment shape;
    - each segment's span equals its re-cut known segment;
    - a known segment differs from its opaque segment only at a substitution's output position;
    - in generated lines, the views differ at exactly the known words the generator placed (with a floor against
      a vacuous run);
  - the mint check: a codec whose known-word tag renders as two code units makes `substitutionViews` throw.
- `tests/core/shell-word-parts.test.ts`: each tag's meaning, read from its part and from its character, against an
  independent oracle; each tag character is one code unit; literal text has no tag meaning.
- `tests/core/subagent-authority.test.ts`, "a known word's body never cuts its line": verdict pins for the forms
  the fallback existed for. A body holding every separator is still allowed. A writer before or after such a word
  is still refused. A typed opaque tag beside a known word stays opaque.
- `tests/core/shell-command.test.ts` pins `start` on every splitter case, and its rebuild property checks it.

### Consequences
- "The known view of this segment" is a total function of one walk and one cut. Two cuts that disagree cannot
  be represented.
- A new rendering of a substitution in the known view must be one tag, or the code does not compile.
- Every rendering of a text derives from one walk, so no two renderings can place a substitution differently.
