# Remediation: a patch is recorded once (loom#259)

Source review: `rf-259a1`, two criticals from two reviewers for one defect, both upheld by all three lenses.

## Root cause

A repeated `revise-contract --apply` was planned against the bytes the first run had just frozen. Nothing compared the
patch with the one the latest revision recorded, and a hunk with context on one side only was accepted anywhere its
lines matched. An append at the end of a file therefore fitted its own result, and a second revision recorded it.

## Invariant

- The same patch over the freeze it produced writes nothing and answers which revision recorded it.
- A hunk with less context on one side lies at that end of the file; one with none touches both ends.
- No patch changes its own result.

An equal digest of an earlier revision is a new revision: a patch, its reverse and the patch again are three.

## Siblings

A revision without a patch refuses unchanged bytes already. The refresh of skeletons goes by the digest each file has.
