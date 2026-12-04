# PR #325 remediation: one per-testcase classifier for the acceptance anchor rule (loom#320)

- **Branch:** `fix/320-acceptance-anchor-rule`, reviewed at head 1fab1ad6.
- **Review run `pr325-review-1`** (`.claude/reviews/review-and-fix-runs/pr325-review-1`): 0 criticals, 16 advisories.
- **Policy `pr325-policy-1`:** 16 advisories accepted, 0 deferred.
- No surviving criticals; defectFamily not-required.

## Scope

The PR's files:

- `engine/src/core/acceptance-contract/anchor-rule.ts`
- `engine/src/core/acceptance-contract/gate.ts`
- `engine/src/core/acceptance-contract/index.ts`
- `engine/src/core/acceptance-contract/model.ts`
- `engine/src/core/affected-stop-check-types.ts`
- `engine/src/core/affected-stop-check.ts`
- `engine/src/core/implementation-brief.ts`
- `engine/tests/core/acceptance-anchor-rule.test.ts`
- `engine/tests/core/acceptance-contract.test.ts`
- `engine/tests/core/affected-stop-check.test.ts`
- `engine/tests/core/implementation-brief.test.ts`
- `engine/tests/handlers/stop-checks.test.ts`
- `docs/engine-internals.md`, `docs/feature-guard-map.md`, `docs/verification.md`
- `references/executable-models.md`

Files outside the PR that the fixes had to touch, because they consume a renamed symbol or name a removed one:

- `engine/src/core/task-mutation-check.ts` (`renderBlockingAffectedFinding`)
- `engine/tests/core/report-file-attribution.matrix.test.ts` (the `BlockingAffectedFinding` literal)
- `docs/adr/ADR-0028-one-stop-shell-runs-both-checks-sequence-lock-budget-and-counters.md` and
  `docs/adr/ADR-0064-bun-reports-file-identity-and-console-collection-errors.md`: each names the removed
  `classifyFailedTestcase`. Both now name it as prose and point to `classifyReportTestcase`, as the
  `no-dangling-doc-reference` lint rule requires.

Support path outside the frozen scope:

- `.claude/plans/2026-12-04-pr325-remediation.md`

## Advisory dispositions

| Advisory | Disposition | Reason and change |
|---|---|---|
| architecture-tech-lead-1, type-design-analyzer-3, code-simplifier-2, type-design-analyzer-2 | accepted | `judgeAffectedRun` re-joined `unanchoredReportTestcases` against `classifyFailedTestcase` on (file, name), with a `!(blocking && collectionError)` guard. That was two rule paths kept in agreement by a join. `gate.ts` now has one pure per-testcase rule, `classifyObservedTestcase`: a collected testcase of a file whose roster the gate records and that anchors nothing is `unanchored`, whatever its outcome. This outranks expected RED, and a collection error is never unanchored. Otherwise a failure is `expected-red` or `blocking`, and anything else is `clear`. `classifyReportTestcase` (exported) runs the gate's `observeTestcase` and then that rule, returning `ReportTestcaseClass`. `judgeAcceptance` builds on the same rule for its `acceptance-testcase-unanchored` failures and its exit excuse (`excused`). `classifyFailedTestcase` and `FailedTestcaseClass` are replaced by `classifyReportTestcase`, because a failed-only wrapper would have no production caller. `unanchoredReportTestcases` is deleted. `judgeAffectedRun` is now a plain fold: it classifies each report testcase once and maps `expected-red` to excused, `unanchored` and `blocking` to findings, and `clear` to nothing. `FailingAffectedTestcase` is renamed `BlockingAffectedFinding`, with `kind: "failing" \| "unanchored"` for the rule it breaks and `outcome` kept as its own field for what the report observed (`passed \| failed \| skipped` for an unanchored one). `renderFailingAffectedTestcase` is renamed `renderBlockingAffectedFinding`. Two consequences: (1) the gate no longer excuses a check's exit for an unanchored failure in the contract Wave; the gate already failed on that testcase's `acceptance-testcase-unanchored`, so no verdict flips. (2) The mutation check's kill rule (`outcome !== "failed"`) reads an unanchored failure as a behavioral failure again, as it did before the PR. In practice this cannot arise, because an unanchored testcase reddens the baseline first. The parity property tests were adapted: the stop's unanchored findings, with their outcomes, equal the gate's refusals, and the classifier agrees with the gate's facts, refusals and excuse for every outcome. |
| architecture-tech-lead-2 | accepted | `isUnanchored(name, fileAnchors)` and `decidesAnchor(name, anchor)` (the predicate behind `acceptance-anchor-untested`) now live in `anchor-rule.ts` beside the rule's texts. The gate only calls them. Both are exported through the barrel and have unit tests. |
| architecture-tech-lead-3, type-design-analyzer-1, code-simplifier-1 | accepted | The global `/g` RegExp `ANCHOR_MENTION` is no longer exported. `ANCHOR_MENTION_SOURCE` (the pattern source string) is exported, and `testcaseAnchors` builds its own global RegExp on each call. `ANCHOR_RULE_BRIEF`, `acceptance-anchor-rule.test.ts` and `implementation-brief.test.ts` read the string, and the barrel `index.ts` is updated. A new test checks that repeated calls agree, so no `lastIndex` state is carried between them. |
| pr-test-analyzer-1 | accepted | New test for the `roster === null` arm: a `revised` contract at Wave 2 (the first gate after a Contract Revision) blocks an unanchored passing testcase, and the same report against the frozen contract with a recorded roster passes. |
| pr-test-analyzer-2 | accepted | New two-contract parity test: CT-1 declares AS-003 and CT-2 declares AS-010, each with a testcase naming the other contract's id, plus a failing testcase in an unrelated file. The stop's unanchored list equals the gate's `acceptance-testcase-unanchored` failures, each judged against its own file's anchors. The unrelated testcase is in neither list and blocks as an ordinary `failing` finding. |
| pr-test-analyzer-3 | accepted | The digit boundary is pinned: `testcaseAnchors("AS-0031: x", ["AS-003"])` and `testcaseAnchors("AS-03: x", ["AS-003"])` both equal `[]`. |
| comment-analyzer-1 | accepted | `references/executable-models.md`: "by that prefix" now reads "by that id", and the rule now reads "The name must hold one of that file's own listed ids immediately followed by a colon (`<ANCHOR>: …`), at the start or anywhere in the name". |
| comment-analyzer-2 | accepted | `docs/feature-guard-map.md`: "the only attribution is a declared id of its file immediately followed by a colon, anywhere in the name". |
| comment-analyzer-3 | accepted | The `affected-stop-check-types.ts` header is rewritten to the sentence given: "A collected testcase that anchors none of its acceptance file's declared anchors (the Acceptance Anchor Rule) blocks whatever its outcome, but only while the Task's Wave Gate records that contract's roster, since the gate itself refuses it then." |
| code-simplifier-3 | accepted | The repeated rule paraphrases and `(loom#320)` tags are gone from `BlockingAffectedFinding`, `AffectedRunVerdict`, `judgeAffectedRun` and the acceptance-contract `index.ts` header. Each site now has one short sentence that points at `anchor-rule.ts` or at the classifier. |
| code-simplifier-4 | accepted | `affected-stop-check.test.ts`: the property test filters findings with a type predicate (`Extract<BlockingAffectedFinding, { kind: "unanchored" }>`), so the dead `"name" in testcase ? … : null` branch is gone. It now also asserts each unanchored finding's observed outcome. |

## Docs

- `docs/verification.md`: the affected-check bullet names `classifyReportTestcase` and its precedence (unanchored outranks expected RED, and a collection error is never unanchored). The anchor-rule section states that the gate never counts an unanchored failure as expected RED.
- `references/executable-models.md`, `docs/feature-guard-map.md`: the "prefix" wording is gone (comment-analyzer-1, -2).
- ADR-0028 and ADR-0064: the removed `classifyFailedTestcase` is named as prose, with a pointer to `classifyReportTestcase`.
- `docs/feature-guard-map.md` derived counts: test lines restamped from ~291.1k to ~291.2k (engine row and §7), as `tests/docs/facts.test.ts` asks.

## Validation (from `engine/`)

- `npm run typecheck`
- `npm run lint`
- `npm run test:unit` (rerun any timeout-only failure on its own)
- `npm run test:smoke`
