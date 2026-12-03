# PR #316 remediation (loom#314, word tags as reserved code units)

- Branch: `fix/314-known-word-tag-fail-open`, reviewed at head 83b4af56.
- Review run: `rf-316-1`. The scope is every changed file except `engine/tests/fixtures/guard-differential/golden.json`, a generated 315k-unit fixture that exceeds the 240k read budget on its own. That fixture is verified mechanically: all 14,657 entries reproduce byte for byte, and only lines holding a typed glyph moved.
- Findings: 0 criticals, 10 advisories. Two slots were retried once for read coverage, and both retries were admitted.
- Policy `rf-316-1-policy`: all 10 advisories accepted.
- No criticals survived and none were refuted. Defect family: not-required.

## Advisory dispositions (DECLARED; all accepted)

| Advisory | Change |
|---|---|
| type-design-analyzer-1, architecture-tech-lead-1 | Brands `GuardText`, `LiteralText` and `DisplayText`, plus one private walk (`mapTexts`) that underlies `literalFields<T>` and `displayFields<T>`. `guardScope` takes only `LiteralLocations`. `readAuthorityLine` builds the read context once, and every judgment takes `LiteralContext`. The hand-written `literalContext` is deleted. Deviation: spans cut from guard text inside the grammar stay `string`, because branding them would need an unchecked cast at every slice. ADR-0125 records this. |
| type-design-analyzer-2, architecture-tech-lead-2 | The internal `JudgedRefusal` and `FoundVerifyInvocation` hold guard text. The exported types are `DisplayFields<…>` built by a single `displayFields` call, so a new field cannot leak a reserved unit. |
| pr-test-analyzer-1 | Each of the 7 refusal rules and both verify-invocation kinds is pinned exactly, with `$(…)` in every word: the glyph is shown and no reserved unit appears. |
| pr-test-analyzer-2 | One case per context field: cwd, home, protectedDirectories, readOnlyScripts, cdSearchPath and script text. Reserved units must decide the same as U+FFFD. The state guard's `In chain:` line is pinned. This work also fixed a defect: an unreadable-script reason was not read and showed as `∗`. |
| code-simplifier-1 | `decodeAnsiC = literalText ∘ decodeRaw`, so the wrap happens once. |
| code-simplifier-2 | One `GLYPHS` table. The shared constants moved to `tests/fixtures/word-tags.ts`. |
| comment-analyzer-1, comment-analyzer-2 | Comments state current behaviour; the history lives in ADR-0125. |

## Support paths (outside the frozen scope)

- `.claude/plans/2026-12-03-pr316-remediation.md`
- `engine/tests/core/guard-state-file-walkers.test.ts`

## Validation (operator runs)

- Typecheck: clean.
- Lint: clean.
- Full suite: 23,981 passed, 2 skipped.
- Smoke: passing.
- `golden.json`: unchanged.
