# Remediation Plan — Issue #619 (`feat/619-mutation-operators-and-risk-selection`)

**Source review run:** `run.20270102T161200Z.619` (`resultDigest: ff0288f7f1861c83f7d59e0fe6f8baa6ac6a80ec45f098d6bc2d7e304e0dc40c`)
**Disposition run:** `run.policy.20270102T162200Z.619`

## Surviving Criticals

None (0 surviving criticals across all 7 reviewers).

## Accepted Advisories (20/20 accepted, 0 deferred)

1. **Spread-element guard in `sliceUpperBoundOf`** (`code-reviewer-1`, `pr-test-analyzer-3`, `code-simplifier-4`, `code-simplifier-5`):
   Replace length+undefined checks with tuple destructuring `[startArg, endArg, extra]`, reject `ts.isSpreadElement(endArg)`, and add `xs.slice(0, ...rest)` plus re-parse assertions in `owner-verification-mutation-plan.test.ts`.
2. **Safe parenthesization for `await-drop`** (`code-reviewer-2`):
   Parenthesize `await-drop` replacements starting with `{`, `function`, `async`, or `class` (in addition to `+`/`-`) so concise arrow bodies and statement-position `await` expressions remain valid syntax.
3. **Chained string concatenation guard** (`code-reviewer-3`):
   Make `isStringLike` recurse over `+` binary expressions so `"prefix" + x + 1` is not mutated by arithmetic `boundary-shift`.
4. **Type totality & single source of truth** (`type-design-analyzer-1`, `type-design-analyzer-2`, `type-design-analyzer-3`, `architecture-tech-lead-1`, `code-simplifier-1`, `code-simplifier-2`, `code-simplifier-3`):
   Derive `MutationRiskTier` from `const RISK_TIERS = Object.freeze([1, 2, 3] as const)`, enforce compile-time exhaustiveness on `TASK_MUTATION_OPERATORS`, collapse `evenlySpaced`/`evenlySpacedCount` into one `MutantCap`-typed helper, and drop redundant `text` parameter threading in favor of `node.getText(source)`.
5. **Comments & documentation** (`comment-analyzer-1`..`4`, `code-simplifier-6`):
   Update `java-syntax.ts` module doc, `TaskMutant` JSDoc, `mutation-plan.ts` parse-only string-expression comment, and `docs/verification.md` TS/JS vs Java operator note.
6. **Stronger risk-weighted selection tests** (`pr-test-analyzer-1`, `pr-test-analyzer-2`):
   Test 4 Tier-3 statements under cap 4 (proving even spacing beats prefix slicing), verify exact `floor(i * inTier.length / remaining)` saturating-tier selection in the property test, pin `OPERATOR_RISK_TIER` membership directly, and test mixed Tier-1/Tier-2/Tier-3 precedence including `await-drop`.
