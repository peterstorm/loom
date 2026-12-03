# PR #309 remediation (loom#258 slice 3, Pi expansion)

- Branch: `feat/258-slice-3-pi-expansion`, reviewed head 80da6204
- Scope: `all` over the branch diff against origin/main (33 files)
- Review run: `.claude/reviews/review-and-fix-runs/rf-309-1`. It found 0 criticals and 9 advisories. Two reviewer slots were retried once for read coverage, and both retries were admitted.
- Policy publication: `rf-309-1-policy` (standalone-disposition-published). All 9 advisories were accepted.
- Surviving criticals: none. Refuted criticals: none. Defect family: not-required.

## Advisory dispositions (DECLARED)

| Finding | Decision | Fix |
|---|---|---|
| pr-test-analyzer-1 | accepted | `spawn-mode-readers.test.ts` covers the launch slot (`{tasks, chain:[]}` → parallel; ambiguous and out-of-range inputs throw). `piTaskExecutionMode` was extracted and tested. |
| type-design-analyzer-1 | accepted | A rewrite now targets a branded `PiSpawnEntryAddress` that only the selection mints. |
| type-design-analyzer-2 | accepted | The selection returns a frozen read view in every mode. The live writer handle is `livePiSpawnEntry`. |
| code-simplifier-1 | accepted | `PiSpawnMode.input` carries the selected record, which removes the duplicate `isRecord` narrowing. |
| architecture-tech-lead-1 | accepted | One pure stage, `expandSpawnMarkers` (`pi/spawn-marker-expansion.ts`). It decides every marker before any write, attributes each refusal or crash to its own guard, and its shell applies the rewrites once. |
| architecture-tech-lead-2 | accepted | The `spawnBatchEntries` and `spawnEntryAt` pass-throughs are retired. Callers use `selectPiSpawnMode`. |
| comment-analyzer-1 | accepted | Removed with the shim. |
| comment-analyzer-2 | accepted | The selection docs now name the non-record `null` case. |
| code-simplifier-2 | accepted | A local `rewrite` helper in review-request-expansion.test.ts. |

## Support paths (outside the frozen scope)

- `.claude/plans/2026-12-03-pr309-remediation.md`
- `pi/spawn-marker-expansion.ts`
- `pi/implementation-brief-expansion.ts`
- `pi/tool-input.ts`
- `engine/tests/pi/spawn-marker-expansion.test.ts`
- `engine/tests/pi/spawn-mode-readers.test.ts`
- `engine/tests/pi/implementation-brief-expansion.test.ts`

## Validation (operator runs, not remediation evidence)

| Check | Result |
|---|---|
| Typecheck | exit 0 |
| Lint | no violations |
| Targeted: tests/pi, tests/core, tests/docs, route-gate, emission-program-path | 12690 passed |
| Full unit suite | 23667 passed, 2 skipped |
