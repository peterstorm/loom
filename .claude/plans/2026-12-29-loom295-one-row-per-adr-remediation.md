# Remediation: one row per ADR in the index (loom#295)

Source review: `rf-295q`, one critical, upheld by all three lenses.

## Root cause

The doubled row of ADR-0217 in the table of `docs/adr/README.md` came from a merge. The script that settled it kept every differing line of both sides, so an
ADR whose row had gained a relation was listed twice.

## Invariant

`docs/adr/README.md` has exactly one row per ADR file, in file order, and the row with the newest relations is the one
kept. `engine/tests/docs/adr-index.test.ts` checks it. It was not run between the merge and the review.

## Siblings

The branch of loom#332 had the same fault from the same script (ADR-0202 and ADR-0203) and repairs it in its own
change. The script now keeps one row per ADR.
