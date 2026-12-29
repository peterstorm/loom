# ADR-0223: A failure nobody reads is refused at the edit

## Status
Accepted (2026-12-29). Implements loom#598. Follows ADR-0072 (the text rule at the edit) and ADR-0095
(what the edit tier may parse).

## Context
A study of what review found in the first version of recent changes had one class of defect at the top:
code that asks whether something failed, and goes on without looking at the failure. An unreadable
`tsconfig.json` became "no aliases" (loom#561). A missing sandbox was answered with a success (loom#447).
A failed quota read became "nobody holds it" (loom#444). Twelve such drops were found, each by a reviewer,
after the code had settled.

The compiler is satisfied by all of them: `found.ok ? found.value : []` is well typed. `no-catch-ignore`
matches an empty block only. A prompt already asks implementers to handle errors.

The code base holds about 4,400 names tested by `.ok` or `.success`, and 900 `catch` clauses.

## Options Considered

1. **Ask the type checker which values are Results.**
   - Pros: sees a destructured Result, and one tested without a name.
   - Cons: needs a program per edit, which the edit hook's budget cannot hold (ADR-0072, option 2), and a list of
     each project's Result types.
2. **A text rule that reports every Result whose error is never read.**
   - Pros: simple to state.
   - Cons: measured, and too loud. Of 441 sites, a sample of 40 held 5 real drops. In 21 the failed branch
     threw or returned a failure in its own words.
3. **The same rule, silent where the failure survives (chosen).**

## Decision

### 1. What is reported
`no-unread-failure` (`engine/src/linter/programmatic/no-unread-failure.ts`) runs in the `immediate` tier
over every non-test TypeScript file. It reports:

- a **Result** whose failure is never read. A Result is a plain name, declared or a parameter, whose `.ok`
  or `.success` is tested. No type name and no name of this repository is in the rule. A name any method
  is called on is an object with behaviour, not a Result;
- a **`catch` clause** that never uses what it caught;
- a **`.catch(…)`**, or the second argument of a **`.then(…)`**, whose inline handler never uses the
  rejection.

The failure is **read** when, where it can still be a failure, the whole value goes on or any property but
the tag and the payload (`value`, `data`) is read. A read where the test has already proven success says
nothing about the failure and does not count.

### 2. What is let through
Three shapes leave a failure unread and are not drops:

- **The failure stays a failure.** Every way out of every branch it can reach throws, or returns a value
  tagged `ok: false` or `success: false`, a call to a function named like a failure, or a string of more
  than one word. Falling off the end, `continue`, `break` and `process.exit` are ways out that do not fail,
  and each arm of a returned ternary is a way out of its own. The string may be handed to the call that is
  returned (`return bad("the scope is not canonical")`), but nothing handed to a log call counts: not to a
  method of a logger or of `console`, and not to a function named like one (`log`, `warn`, `print`).
  The cause is lost, which is the weaker defect: whoever called still learns that it failed.
- **The caller asked whether.** The function that holds the Result returns the test itself:
  `return found.ok && found.value.open`.
- **The list was split.** Another callback or loop over the same collection reads its failures, or asks
  for one (`rows.some((row) => !row.ok)`, `rows.every((row) => row.ok)`). One that picks only the
  successes does not count.

### 3. The waiver
An intended drop is explained where it happens:

```typescript
// unread-failure: a missing cache file only means a cold start
```

Every other exemption in the linter is a config entry with a reason, because it speaks for a file or a
directory. This one speaks for a single line, and its reason belongs beside that line. The two properties
the config entries have are kept: the reason is mandatory (fewer than three words is a violation), and an
entry that excuses nothing is reported.

### 4. The backlog
Pre-existing sites are grandfathered in `unreadFailureBaseline`, like the other baselined rules', and
the full tier fails on an entry no site consumes.

## Consequences

- **What the samples say.** The narrowing left 196 sites in `engine/src`; closing the holes review found
  in it made them 201. In a sample of 40 of the 196, drawn with a fresh seed, one reader judged 5 real drops, 13 intended ones that are tiresome to explain
  (a second attempt at another shape, a check whose failure a neighbouring check reports), and 22 intended
  ones that one short sentence explains, many of which already have that sentence as a comment. So most
  sites the rule reports are intended. What it buys is that the reason is written down when the code is.
- **What it catches of the twelve.** Seven: loom#447, loom#440 (two), loom#444, loom#561, loom#497 and
  loom#534. The tests hold each shape.
- **What it cannot see of the twelve.** Five: a second field of a success discarded (loom#513), an error
  that is read and then misjudged (loom#541, loom#505), an earlier failure left out of a message
  (loom#505), and work skipped with no failure in hand (loom#440).
- **Other limits.** A destructured Result, one tested without being bound, a union with another tag, and
  a second declarator of one `const` are not seen. Where text cannot prove success, a read counts, so the
  rule errs toward silence. A failure told in a vague sentence passes as a failure in its own words.
- **A test whose answer is kept is not followed.** `const good = found.ok` and a test of `good` later, and
  `rows.filter((row) => row.ok).map((row) => row.value)`, are not reported. The filter is left alone on
  purpose: a predicate only asks, and what its caller does with the shorter list is outside its text.
- **A call is judged by its name.** A log helper whose name says nothing of logging passes when it is
  handed a sentence and its answer returned, and so does any other call handed one
  (`return parse(raw, "the first record")`).
- **Only a ternary is split into its outcomes.** `return strict && err(NO_ORDER)` passes as a failure.
- **Cost.** The rule shares one reading of the file with `no-wire-cast` (`engine/src/linter/script-text.ts`),
  because every rule of an edit shares one deadline. Measured in a fresh process on a machine under
  light load, the median of all these rules together rose by up to 14 ms on nine of the ten largest source
  files, and by 20 ms on the largest (255 KB: 60 to 80 ms). Four of the ten then had a median
  over the 50 ms the hook allowed, and two had one before this rule, so the hook now allows 100 ms (ADR-0002).
