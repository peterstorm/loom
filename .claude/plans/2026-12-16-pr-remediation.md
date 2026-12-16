# PR #401 remediation (review-and-fix)

- **Branch:** `fix/java-boundary-imports-ignore-strings`
- **Scope:** the PR diff against `main` — `engine/src/linter/programmatic/no-cross-boundary-imports.ts`,
  `engine/tests/linter/programmatic/no-cross-boundary-imports.test.ts`, `scripts/lint-project.ts`
- **Review run:** `.claude/reviews/review-and-fix-runs/rf-401-review-1` (kind `all`, 6 reviewers)
- **Policy publication:** `.claude/reviews/review-and-fix-runs/rf-401-policy-1`
  (`artifacts/disposition.json`, digest `36d490501e52d839258e284a58542695d8e21c58d64bdb3087dbd5bee26888d0`)

## Criticals

None surviving, none refuted (engine counts: 10 total, 10 advisory). No Declared Repair Group;
remediation starts with `defectFamily: not-required`.

## Advisory dispositions (DECLARED, all accepted)

| Finding | Decision | Fix |
|---|---|---|
| code-reviewer-1, silent-failure-hunter-1, type-design-analyzer-1, architecture-tech-lead-1 | accepted | The `jvm` grammar claimed Kotlin/Scala while its reader needs `;`. The rule reads only script files and `.java` (`programmatic/index.ts`), so the grammar narrows to `"java" \| "script"`; only `.java` maps to `java`. |
| pr-test-analyzer-1 | accepted | The extension test no longer asserts `.kt`/`.scala` support; the docs say a semicolon-less language needs its own reader before the rule reads it. |
| type-design-analyzer-2 | accepted | `importGrammarOf` names exactly the rule's extensions. Case-folding and `.kts`/`.groovy` need nothing: the rule's registered extensions never deliver such files. |
| architecture-tech-lead-2, pr-test-analyzer-2 | accepted | `importsOfFile(path, content)` owns the path-to-grammar pairing once; the rule handler and `lint-project.ts --init` both call it; a test drives it with a `.java` string literal and a `.ts` import. |
| code-simplifier-1 | accepted | Dropped the reader parameter annotations the `Record` type already supplies. |
| code-simplifier-2 | accepted | Per-describe `scriptImports` / `javaImports` helpers; grammar-selection tests keep the explicit argument. |

## Refuted findings

None.

## Validation (run by the operator; not remediation evidence)

- `npx vitest run tests/linter` — 47 files, 2317 tests pass.
- `bun scripts/typecheck.ts` — the same 9 errors in `pi/` as on `main`, none in the changed files.
- `bun scripts/lint-project.ts` on Loom — 0 violations; on keycloakConfigAsCode — 0 violations.
