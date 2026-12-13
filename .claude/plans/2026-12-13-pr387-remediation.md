# PR #387 remediation (review-and-fix)

- **Branch:** `fix/315-guard-friction` (PR #387, closes #315)
- **Scope:** the PR diff against `origin/main`, 23 files (`all` review)
- **Review run:** `.claude/reviews/review-and-fix-runs/run.pr387-review`, result digest `60f4931b…f236`
- **Policy publication:** `.claude/reviews/review-and-fix-runs/run.pr387-policy`, disposition digest `b6248f3c…df2c`

## Engine-observed counts (inspection)
0 critical emitted, 17 advisory; after refutation 0 surviving critical, 0 refuted critical, 17 advisory.

## Surviving criticals
None. Defect family: `not-required`.

## Advisory dispositions (DECLARED)

| Finding | Decision | Fix |
| --- | --- | --- |
| code-reviewer-1, architecture-tech-lead-3 | accepted | `SessionScratchpad` carries canonical `tempRoots`; `inSessionScratchpad` matches `<root>/claude-<uid>/<project>/<sid>/scratchpad/<file>` only directly under one. The handler resolves `os.tmpdir()`, `/tmp` and `CLAUDE_CODE_TMPDIR`. |
| silent-failure-hunter-1 | accepted | `bashCodeMutationTargets` returns every code path a command writes; `targetToGate` gates the first outside the scratchpad. |
| silent-failure-hunter-2 | accepted | `canonicalOf` resolves the nearest existing ancestor through symlinks and re-appends the missing rest. |
| pr-test-analyzer-1 | accepted | `bash -ec` / `sh -xc` negative rows in `tests/machine/sandbox-invocation.test.ts`. |
| pr-test-analyzer-2 | accepted | Grammar rows: pwsh `-EncodedCommand`, powershell `-ec`/`-e`, octave `--exec`/`--eval`, groovy, ruby `-I`/`-C`/`-x`/`-rjson`, gawk `--include`/`--file`. |
| pr-test-analyzer-3 | accepted | Handler tests: a new file via Write, a symlink out of the scratchpad, a mixed Bash command, a project look-alike. |
| type-design-analyzer-1 | accepted | `grammarOf` looks up own keys only; prototype-named heads tested in the grammar and the guard. |
| type-design-analyzer-2 | deferred | Inert field combinations, not misreads; a union reshaping of the grammar table is beyond ADR-0150. |
| comment-analyzer-1 | accepted | Reworded the stale "On main" comment. |
| comment-analyzer-2 | accepted | Rewrote and reflowed `inlineProgramRun`'s doc. |
| architecture-tech-lead-1 | deferred | Folding file/module program flags into the grammar changes heredoc classification for every interpreter; the cases named fail toward judging more. |
| architecture-tech-lead-2 | deferred | One interpreter-family table across three modules is a cross-module refactor; each list errs toward judging code. |
| code-simplifier-1 | accepted | Deleted `takesInlinePrograms`. |
| code-simplifier-2 | accepted | `isFusedRedirect` states the null case. |
| code-simplifier-3 | accepted | One first-operand reset in `readOption`. |
| code-simplifier-4 | accepted | `POWERSHELL` grammar constant. |

## Refuted findings
None.

## Support paths (outside the frozen scope)
- `engine/src/core/bash-code-mutation.ts`, `engine/tests/core/bash-code-mutation.test.ts` (silent-failure-hunter-1)
- `engine/tests/machine/sandbox-invocation.test.ts` (pr-test-analyzer-1)
- this plan

## Validation
`bun scripts/typecheck.ts`, `npm run lint`, `npm run test:unit` (engine).
