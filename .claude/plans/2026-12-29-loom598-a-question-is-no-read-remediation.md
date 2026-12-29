# Remediation: asking whether a Result is there does not read its failure (loom#598)

Source review: `rf-598-b`, one critical, upheld 3 to 0.

## Root cause

A use of the whole value was defined by what it was not: any bare name that was neither a key nor an assignment target
counted as handing the value on. So `!found || !found.ok` counted as reading the failure, and the drop after it passed.

## Invariant

A whole value is read only where it goes on: returned, passed, stored, spread, thrown or awaited on, also inside a
literal or a template. A question about it (null, truthiness, `typeof`, `instanceof`, equality) is no read.
`value-use.ts` decides where a value ends up, and nothing else does.

## Siblings

- Ordinary spellings of a dropped and of a handed-on Result are written out in one table,
  `no-unread-failure.spellings.test.ts`, about 200 rows. Each row states what the rule answers, the known misses too.
- From the table: `switch (found.ok)`, `found!.ok`, `(found as T).ok` and `Boolean(found.ok)` are read as tests of the tag.
- A guard that also asks whether the value is there proves the same as one that does not.
- The spellings that stay silent are listed in ADR-0223, which says that the rule reads text and that a miss proves
  nothing.

## Evidence

- Red first: `no-unread-failure.test.ts`, "is still reported when code only asks whether it is there".
- Every row of the table, cut off at any point, ends without an error.
- The check `project:unread-failure-question-repair` runs these suites.
