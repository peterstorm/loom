# PR #411 remediation (loom#368, ADR-0156)

- **Branch:** `feat/368-spawn-chunks`
- **Scope:** the PR diff against `origin/main`, 27 files. The standalone review was `all` with `files: null`.
- **Review run:** `.claude/reviews/review-and-fix-runs/run.pr411-review`
  - result digest `7409befce757e8e68c64d3a64df69f4cf4c4d90870d54c43d8d92144abf06505`
  - 9 Findings, all advisory.
- **Policy publication:** `.claude/reviews/review-and-fix-runs/run.pr411-policy`
  - disposition digest `b4c86fae9a97d89eb591693675e9d235140cff5b0cbafe615bab97a9e6e88760`

## Criticals

- **Surviving criticals:** none.
- **Defect-family accounting:** `not-required`.
- **Refuted criticals:** none. No Refutation Panel ran.

## Advisory dispositions (DECLARED)

| Finding | Decision | Reason |
|---|---|---|
| pr-test-analyzer-1 | accepted | No test pinned the status wiring `spawnWidthOf(emissionParentOf(process.env))`. |
| pr-test-analyzer-2 | accepted | Two ADR-0156 consequences were unpinned: `brief --task` past the headroom, and a Distill Task under the width. |
| type-design-analyzer-1 | accepted | The sizing was spread over a separately derived id list, and `printedPanelStep` returned `unknown`. |
| type-design-analyzer-2 | dismissed | See "Dismissed" below. |
| type-design-analyzer-3 | accepted | The unannounced width restated the literal 8. |
| architecture-tech-lead-1 | dismissed | Same as type-design-analyzer-2. |
| architecture-tech-lead-2 | accepted | Two shells each implemented the printing rule. |
| code-simplifier-1 | accepted | Same root as type-design-analyzer-3. |
| code-simplifier-2 | accepted | The unreachable guard now has a comment explaining it. |

### Dismissed: `StatusDeps.spawnWidth` stays optional

Both dismissed findings ask to make `StatusDeps.spawnWidth` required.

- Every status-only observation in `StatusDeps` is optional by design: `implementationReservations` and `skeletons` default to unobserved.
- A trial that made the field required broke 69 status derivations across 12 test files. Those tests cover gate and readiness concerns that have nothing to do with width.
- Without a width, status uses the narrowest one, so it can offer too few Tasks but never too many.
- The real risk is the one production producer dropping the field. The CLI wiring test added for pr-test-analyzer-1 closes it.

## Accepted fixes

### One printing rule in the core (type-design-analyzer-1, architecture-tech-lead-2)

- `core/spawn-width.ts` gains `sizedSpawnBatch(batch, idOf, parent)`, which returns `SizedSpawnBatch<Batch, Id>`: the batch plus the sizing of its own requests.
- It replaces `spawnSizing`.
- Both shells call it:
  - `emitRunAction`'s `withSpawnChunks` in `orchestration.ts`;
  - `printedPanelStep` in `panel-program.ts`, which now returns the typed `PrintedPanelStep`.

### Derived unannounced width (type-design-analyzer-3, code-simplifier-1)

- The announced widths now live in `ANNOUNCED_SPAWN_WIDTH`.
- `SPAWN_WIDTH.unannounced` is computed from them: `spawnWidth(Math.min(...))`.

### Guard comment (code-simplifier-2)

`spawnChunks` keeps the `nonEmpty` parse, because the alternative is an `as` cast. A comment now says the guard exists only for the type.

### New tests

- **pr-test-analyzer-1:** in `tests/handlers/helpers/orchestration.test.ts`, `orchestration status --json` over 10 ready Tasks offers:
  - 10 under a Claude Code parent;
  - 8 under Pi and under an unannounced parent, plus the "2 more ... wait for the spawn width of 8" clause.
- **pr-test-analyzer-2:**
  - In the same CLI test, `brief --task T9` is refused under Pi ("not in the owed dispatches") and rendered under Claude Code.
  - In `tests/core/distill-dispatch.test.ts`, a new case covers a Distill Task under width 2. The first round offers only the first two siblings. Once those settle, the sibling past the width is offered alone, and the pass is still withheld.
- **sizedSpawnBatch:** a property test in `tests/core/spawn-width.property.test.ts`. The batch is kept whole and the chunks equal `spawnChunks(ids, width)` for every parent.

### Docs

ADR-0156 now:
- names `sizedSpawnBatch` as the one printing function;
- says the unannounced width is derived;
- says a cap change is one literal.

## Support paths (outside the frozen review scope)

- `.claude/plans/2026-12-20-pr411-remediation.md`
- `engine/tests/handlers/helpers/orchestration.test.ts`

## Validation

- `bun scripts/typecheck.ts` and `npm run lint` are clean.
- Covering tests:
  - `tests/docs`;
  - `spawn-width.property`;
  - `implementation-window`;
  - `distill-dispatch`;
  - `panel-program`;
  - `orchestration-route-gate`;
  - the new orchestration CLI case.
- Full unit suite, with no harness announced: `npm run test:unit`.
