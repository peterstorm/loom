# PR #275 remediation (loom#274)

- **Branch:** `fix/274-ts-callable-skeleton-aliases`
- **Scope:** `all` over the branch diff against `origin/main` (17 files)
- **Review Run Directory:** `.claude/reviews/review-and-fix-runs/pr275-review-1` (result digest `a453922383fd9f23e1973394d94e46bb59febec09270007d18bf72f4a1cb6901`)
- **Policy publication:** `.claude/reviews/review-and-fix-runs/pr275-disposition-1` (disposition digest `620eb969d25a0542fbb18bbe53179523afa4473ddbde3bb81b80adc9a640f54c`)

## Critical Findings

None surviving, none refuted. Defect family: `not-required`.

## Advisory dispositions (DECLARED)

| Finding | Decision | Reason |
|---|---|---|
| pr-test-analyzer-1 | accepted | Pin `Readonly<{ (x: number): void; (x: string): void }>` as not-a-function, as ADR-0108 states. |
| type-design-analyzer-1 | deferred | Splitting `AliasShape` into per-language variants touches both surface readers, `ResolvedExport` and every pinned shape. That is a deepen pass. |
| comment-analyzer-1 | accepted | The stage-two sentence in `docs/executable-models-enforcement.md` must also state the Java rule. |
| architecture-tech-lead-1 | accepted | A type-predicate signature passed resolution, but the throwing skeleton fails against it (TS2322). It must be refused by name and covered by the compiler-backed test. |
| architecture-tech-lead-2 | deferred | The shared `parameterCount` predates this PR, and its TypeScript value is documented as unread. This is the same deepen pass as type-design-analyzer-1. |

## Accepted fixes

- `ts-surface.ts`:
  - `callSignaturesOf` returns `NonEmpty`, so the non-empty invariant is in the type.
  - `returnsTypePredicate` refuses `x is T` and `this is T`. Assertion signatures stay bindable.
  - `aliasShapeOf` returns the new `type-predicate` shape.
- `types.ts`: adds the `AliasShape` variant `type-predicate` and the `ResolutionProblem` kind `predicate-alias`.
- `resolve.ts`: maps `type-predicate` to `predicate-alias`. `problems.ts` renders it.
- Tests:
  - Surface: predicate, overload-predicate, `this`-guard and assertion rows, plus the `Readonly` overload row.
  - Resolve: `predicate-alias` refusal and law fixtures.
  - Compiler-backed: an assertion alias resolves and compiles, and a predicate alias is refused, with a TS2322 control.
  - `skeleton-repo.ts`: `RESOLUTION_KINDS` gains the new kind.
- Docs: ADR-0108, `generate.ts` and `resolve.ts` headers, `references/executable-models.md`, `docs/executable-models-enforcement.md` (TypeScript and Java rules), the acceptance-contracts CONTEXT.md, and the guard map's derived line count.

## Validation (my runs; not remediation evidence)

- `bun scripts/typecheck.ts`: exit 0.
- `bun ../scripts/lint-project.ts` (full tier): no violations.
- `vitest run skeleton tests/docs contract-revision contract-stub`: 33 files, 1,130 tests. The one failure was the guard-map count, now fixed, and the docs suite then passed 123/123.
