# Remediation: a pattern held in a name is judged whatever else its call spells (loom#418)

Source review: `rf-418a`. Both criticals were upheld 3 to 0.

## Root cause

Whether a call's pattern is known was decided from the whole argument list, and what counts as a pattern was written
twice. So an option with a wildcard (`{ ignore: "*.md" }`) made a named pattern count as known, and a brace-only pattern
held in a name was not seen as one.

## Invariant

A call one of whose patterns is a name, and spells no wildcard itself, may expand every pattern-shaped literal of the
code. One predicate, `holdsPattern`, says what is pattern-shaped.

## Repair

- `readArguments` follows the call's patterns one at a time. Options never decide.
- An array is read element by element, and `Dir[a, b]` argument by argument.
- `patternLiterals` uses `holdsPattern`.

## Siblings

Every form a pattern can take in a known call was tried. A name that shares one argument with a literal pattern
(`p || "*.md"`) stays a known gap, in ADR-0147 and pinned in the tests.
