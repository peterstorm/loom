# PR #414 remediation — Fix Round 1

- **Branch:** `feat/412-review-convergence` (part one of loom#412)
- **Scope:** `all`, the PR's 16 changed files (changed-path union)
- **Review Run Directory:** `.claude/reviews/review-and-fix-runs/run.pr414-review-1`
  (result digest `f235c133c85cbeda16f00653c293bc6eed3d8c0ca02a7d46e6ad538539b23035`)
- **Policy publication:** `run.pr414-policy-1`, disposition digest
  `94cc2103cf5509253e292820ab2d5978187d0b4876665cba1097273a0f5ec07a` (receipt present)
- **Fix Round:** 1 (first round). Its advisories are triaged on merit; no convergence report applies yet.

## Engine counts (inspection)

0 critical emitted, 16 advisory. After refutation: 0 surviving critical, 0 refuted, 16 advisory.
`defectFamily`: `{"kind":"not-required"}`. No Declared Repair Group, no selected check, no Historical RED.

## Advisory dispositions (DECLARED, all `accepted`)

| ID | Decision | Reason |
| --- | --- | --- |
| code-reviewer-1 | accepted | The glossary dropped the no-surviving-critical qualifier the ADR and engine apply. |
| comment-analyzer-2 | accepted | Same glossary qualifier; one rewording fixes it. |
| code-simplifier-5 | accepted | Same glossary qualifier; one rewording fixes it. |
| silent-failure-hunter-1 | accepted | With every later-round advisory untraceable, the summary claimed "at most half are self-inflicted" without measuring it. |
| pr-test-analyzer-1 | accepted | No test ran a successor review, so the own-roster advisory filter and inherited criticals were unpinned. |
| pr-test-analyzer-2 | accepted | The shell's uncommitted and absent paths and its Git refusals were untested end to end. |
| pr-test-analyzer-3 | accepted | The porcelain parser had no repeated-final-line case. |
| type-design-analyzer-1 | accepted | Recommendation and advisory default could be paired inconsistently; `summary` stays a rendered string. |
| type-design-analyzer-2 | accepted | Paths and revisions were plain strings although brands exist. |
| type-design-analyzer-3 | accepted | `rounds` did not type its first-then-later ordering. |
| comment-analyzer-1 | accepted | The last `--round` placeholder reused `<same-review-run-id>`, which means something else in the skill. |
| architecture-tech-lead-1 | accepted | Recommendation and advisory default were decided in two places. |
| code-simplifier-1 | accepted | The attribution loop repeated a push-and-continue cascade. |
| code-simplifier-2 | accepted | `describeRound` carried an undefined-previous state only to narrow a type. |
| code-simplifier-3 | accepted | `later[index - 1] ?? first` relied on a negative index. |
| code-simplifier-4 | accepted | Two equal assertions in the monotone property. |

## Accepted fixes

- **Verdict union (type-design-analyzer-1, architecture-tech-lead-1):** `ConvergenceVerdict` pairs each recommendation with its `advisoryDefault`, and one `judge` function decides both.
- **New continue reason (silent-failure-hunter-1):** `falling-untraced` applies when a later round's advisories fell but none could be traced.
- **Typed rounds (type-design-analyzer-3):** `rounds` is the tuple `[FirstRoundReport, ...LaterRoundReport[]]`.
- **Brands (type-design-analyzer-2):** `CommitName` is replaced by the existing `GitSha`, and paths are keyed by `ReviewPath`.
- **Reviewed bytes, not changedPaths.** Found while fixing pr-test-analyzer-2. changedPaths leaves Orchestration Records (`.claude/plans/`) out, so a staged plan was blamed at the head.
  - The shell now compares the sha256 the review recorded for each file (lineage snapshot) with the head blob's sha256.
  - It blames only on a match; otherwise the advisory is `uncommitted-at-review`.
  - The pure decision is `compareWithHead`, which carries example and property tests.
- **Distill (code-simplifier-1/2/3):** extracted `attributionOf`; split `describeFirst`/`describeLater`; a running `previousAdvisories` replaces the negative-index lookup.
- **Shell:** `headBytes` no longer returns an unused field.
- **Tests:**
  - successor round (pr-test-analyzer-1);
  - a staged plan plus a deleted file giving `falling-untraced` (pr-test-analyzer-2);
  - a Git failure at each of merge-base, rev-list, ls-tree, cat-file and blame;
  - a repeated or zero final line number (pr-test-analyzer-3);
  - the merged monotone assertion (code-simplifier-4).
- **Docs:**
  - CONTEXT Noise Floor qualifier;
  - ADR-0157 and standalone-review.md: attribution by reviewed bytes, and `falling-untraced`;
  - skill placeholder `<this-review-run-id>`, plus its pinned test.

## Refuted-finding audit

None: the review emitted no critical.

## Validation

- `bun run typecheck`, `bun run lint` (engine)
- `npx vitest run tests/core/fix-round-convergence tests/handlers/helpers/programs/fix-round-evidence.integration.test.ts tests/handlers/helpers/quality-programs.test.ts tests/reviewer-protocol-docs.test.ts tests/runbook-contract.test.ts tests/docs`
- `bun run verify` (full suite)

What is DECLARED above is this plan's policy. The engine observes only the remediation's path audit and index installation.
