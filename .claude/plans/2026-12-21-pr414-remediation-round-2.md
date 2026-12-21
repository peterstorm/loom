# PR #414 remediation — Fix Round 2

- **Branch:** `feat/412-review-convergence` (part one of loom#412)
- **Scope:** `all`, the PR's 16 changed files (changed-path union)
- **Review Run Directory:** `.claude/reviews/review-and-fix-runs/run.pr414-review-2`
  (result digest `6686b4f48b5f7f6a46b7ccf215013b896f91987012d0298705b0691b376b8e75`)
- **Policy publications:**
  - `run.pr414-policy-2`, digest `c7c58032a74b5d13ca227a7018f2f99aab10981a5d806751f20f8abcdf49605c`: the initial record, all 15 deferred by the convergence default.
  - `run.pr414-policy-3`, digest `9996392fae5cef4b0ce1b733d24c93a328095247973f00bb859da4f48e9df96c`: the correction. It accepts five advisories on the operator's explicit instruction. Both records have receipts.
- **Fix Round:** 2. Previous round: `run.pr414-review-1`, remediated in c87ffadc.

## Convergence report (engine)

`inspect --convergence --round run.pr414-review-1 --round run.pr414-review-2`:

> round 1: 0 surviving criticals, 16 advisories; round 2: 0 surviving criticals, 15 advisories (falling from 16), 6 of 15 traceable self-inflicted (40%); continue: advisories are falling and at most half are self-inflicted; advisory default: deferred

## Engine counts (inspection)

- **Emitted:** 0 critical, 15 advisory.
- **After refutation:** 0 surviving critical, 0 refuted, 15 advisory.
- **`defectFamily`:** `{"kind":"not-required"}`.
- No Declared Repair Group, no selected check, no Historical RED.

## Advisory dispositions (DECLARED, `run.pr414-policy-3`)

Accepted on the operator's explicit instruction:

| ID | Reason |
| --- | --- |
| pr-test-analyzer-2 | ADR-0157 rests on first-parent attribution through a merge, but dropping `--first-parent` passed every test. A path the head holds as no file was also untested. |
| silent-failure-hunter-2 | A file with no reviewed-bytes recording was read as `uncommitted-at-review`. It must refuse instead. |
| pr-test-analyzer-1 | The CLI success path (report JSON on stdout, `allow`) and its refusal path were untested. |
| comment-analyzer-3 | The help says `--round <run-directory>`, while the skill and docs pass run ids. |
| silent-failure-hunter-1 | The summary did not say when untraceable advisories outnumber the traceable ones. |

Deferred by the convergence default and filed as loom#415:
- type-design-analyzer-1, -2, -3, -4;
- architecture-tech-lead-1;
- code-simplifier-1, -2, -3;
- comment-analyzer-1, -2.

## Accepted fixes

- **silent-failure-hunter-1:**
  - The summary now names a later round's untraceable advisories.
  - It calls the share `mostly unmeasured` when those outnumber the traceable ones.
  - Covered by an example test and a property.
- **silent-failure-hunter-2:**
  - New pure `recordedFilesToBlame` pairs each advisory file with its recorded bytes and refuses with `unrecorded-file` when a file has none.
  - The shell turns that into a refusal. It is unit-tested in the core with no mock.
- **pr-test-analyzer-2:**
  - A real-Git merge fixture: a side-branch line counts as earlier, and a line written on the merge counts as self-inflicted.
  - In `headBytes`, a head that holds a directory or submodule where the review read a file now refuses, and so does an `ls-tree` entry of no known shape. Both used to read as `absent`.
  - Real Git cannot reach that case: a review refuses such a scope path at start, as the attempted submodule fixture showed. So it is tested through a plain `GitSpawn` fake.
- **pr-test-analyzer-1:**
  - A CLI test runs `inspect --convergence` with one round named by full path and one by bare id.
  - It parses the printed report and checks that a missing round returns an error and prints nothing.
- **comment-analyzer-3:** `docs/standalone-review.md` now says `--round` takes a run the way `--run` does: a bare id or a full path. The help already defines `<run-directory>` that way.
- **Skill wording (found while applying the round-2 policy):** in a round where everything is deferred, the deferred advisories are listed in the report, because no plan is written.
- **Docs:** ADR-0157 and `standalone-review.md` cover the summary note and the two refusals of a broken review.

## Refuted-finding audit

None: the review emitted no critical.

## Validation

- `bun run typecheck`, `bun run lint` (engine)
- `npx vitest run tests/core/fix-round-convergence tests/handlers/helpers/programs/fix-round-evidence.integration.test.ts tests/handlers/helpers/quality-programs.test.ts tests/reviewer-protocol-docs.test.ts tests/runbook-contract.test.ts tests/docs`
- `bun run verify` (full suite)

What is DECLARED above is this plan's policy. The engine observes only the remediation's path audit and index installation.
