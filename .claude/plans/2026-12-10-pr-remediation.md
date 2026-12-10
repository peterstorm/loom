# PR #363 remediation: accepted review advisories, fixed at their root

- **Branch:** `fix/junit-reader-illegal-xml-chars` (worktree `loom-junit-xml-chars`).
- **Scope:** the PR #363 diff against `main` (`git diff origin/main...HEAD`): `docs/feature-guard-map.md`,
  `docs/verification.md`, `engine/src/core/structured-test-report.ts`, `engine/src/core/xml-characters.ts`,
  `engine/tests/core/junit-testcases.test.ts`, `engine/tests/core/structured-test-report-files.test.ts`,
  `engine/tests/core/structured-test-report-malformed-xml.test.ts`, `engine/tests/core/xml-characters.test.ts`,
  `engine/tests/machine/report-discovery.test.ts`.
- **Review run:** `.claude/reviews/review-and-fix-runs/raf-363-review-1`.
- **Policy run:** `.claude/reviews/review-and-fix-runs/raf-363-policy-1`.
- **Criticals:** zero surviving. **Refuted:** zero.
- **Advisories:** ten accepted (below, each with its reason and fix); one dismissed.

## Accepted advisories

| Id | Decision and reason | Fix |
|---|---|---|
| silent-failure-hunter-1 (docs/verification.md:331, `engine-test-run.ts` engine-run report, `run-tests.ts` `summaryLine`) | **Accepted.** `helper run-tests` turned a malformed-xml refusal into null through the null projection `testRunSummary` and printed only "no readable report", hiding the defect the PR exists to name. | `engineRunReport` is replaced by `readEngineRunReport` (`core/engine-test-run.ts`), which reads the report through `readTestRunSummary` in the format it is and returns the `EngineRunReport` union: `summarized`, `refused` (with its `TestRunSummaryRefusal`) or `absent`, each carrying the receipt's summary (runner-crash on a non-zero exit, else null). The pure `engineRunReportNotice` words a refusal ("the runner's report is not well-formed XML: U+FFFF at line L, column C …; the run counts as a runner crash / as having no readable report") and the helper writes it to stderr before the summary line. The affected, acceptance and mutation stop checks already reach `reportCounts` through `parseJunitTestcasesUnder` → `reportTestcases`, so their "report could not be read" reason carries the malformed-xml words; new tests pin it for `judgeAffectedRun` (the affected and Task mutation stop checks) and `judgeStopCheck`. |
| pr-test-analyzer-1 (malformed-xml test :112) | **Accepted.** The tie-break between saxes and `firstIllegalXmlCharacter` was pinned only across lines, and never after a CR-only or CR LF line break. | New cases: a grammar error with the smaller column on the same line names `syntax`; for CR and CR LF documents, a character-first and a grammar-first line after the breaks each name the right defect at the right line and column. |
| pr-test-analyzer-2 (malformed-xml test :135) | **Accepted.** The chunked saxes parse and the depth-exceeded and DTD exits had no coverage with an illegal character. | New cases: U+1F600 whose high surrogate ends the first 4096-unit chunk still parses (`reportCounts` ok); U+FFFF after the first chunk is placed at line 3, column 5057; a DTD document and an over-depth document each with an illegal character are refused naming it. |
| type-design-analyzer-1 (structured-test-report.ts:559) | **Accepted.** A `not-well-formed` JunitDocument with `recognized: false` was representable and meant "unrecognized". | `not-well-formed` carries only `defect`, recognition implied; `unusableDocument` collapses an unrecognized one to `malformed` at construction; `recognizesJunit` and `readJunitDocument` lose the branch. |
| type-design-analyzer-2 + code-simplifier-2 | **Accepted.** The illegal-character defect restated `codePoint`, `line` and `column`. | `XmlWellFormednessDefect`'s arm is `Readonly<{ kind: "illegal-character" }> & IllegalXmlCharacter`. |
| comment-analyzer-1 (structured-test-report.ts:393) | **Accepted.** The `MALFORMED_JUNIT` comment did not name exactly the cases that produce it. | It now names them: a well-formed XML document that declares a DTD, nests past the depth limit or holds JUnit elements under a foreign root, or JSON text holding a testsuite tag that is not a Vitest summary. |
| comment-analyzer-2 (malformed-xml test header :5) | **Accepted.** The header told history ("once read as"). | It states the invariant: a malformed document is never reported as a counts problem. |
| architecture-tech-lead-1 + code-simplifier-3 | **Accepted.** Well-formedness judgment was spread through `parseJunitDocument`. | New module `engine/src/core/xml-well-formedness.ts` owns `XmlWellFormednessDefect`, `describeXmlWellFormednessDefect`, `unicodeNotation` (moved from `xml-characters.ts`), `saxesProblem`, `earlierDefect` and the character-defect construction (the single-use `illegalCharacterDefect` inlined). Its interface is `checkWellFormedness(text)` → `{ syntaxError, firstDefect(consumed?) }`; `parseJunitDocument` keeps only tree building. `engine/tests/core/xml-well-formedness.test.ts` unit-tests the tie-break (including a property over placements), the consumed extent and the wording directly. |
| architecture-tech-lead-2 (structured-test-report.ts:644) | **Accepted.** On the depth-exceeded early return the character scan covered the whole document while the syntax defect covered only the parsed prefix, so a later character could be named ahead of an unreached grammar error. | `firstDefect(consumed)` scans only the code units the parser consumed (widened by one when the cut would split a surrogate pair), so both judges cover the same text on every exit. Tests: an over-depth document with a grammar error then a later illegal character names the grammar error; one whose only defects lie beyond the consumed text is refused as unusable (malformed-counts), never as the later character. |
| code-simplifier-1 (xml-characters.ts:38) | **Accepted.** `codePointAt(index) ?? 0` was an impossible fallback. | The code point is `text.charCodeAt(index)`, typed as present: every code point outside the Char production is in the BMP, so a match is one code unit (comment states why). |

## Dismissed

| Id | Decision and reason |
|---|---|
| type-design-analyzer-3 (brand `IllegalXmlCharacter`) | **Dismissed** (published reason): not implemented. |

## Files changed

- `engine/src/core/xml-well-formedness.ts` (new)
- `engine/src/core/xml-characters.ts`
- `engine/src/core/structured-test-report.ts`
- `engine/src/core/engine-test-run.ts` (outside the original PR diff)
- `engine/src/handlers/helpers/run-tests.ts` (outside the original PR diff)
- `engine/tests/core/xml-well-formedness.test.ts` (new)
- `engine/tests/core/xml-characters.test.ts`
- `engine/tests/core/structured-test-report-malformed-xml.test.ts`
- `engine/tests/core/engine-run-test-evidence.test.ts` (outside the original PR diff)
- `engine/tests/handlers/helpers/run-tests.test.ts` (outside the original PR diff)
- `engine/tests/core/affected-stop-check.test.ts` (outside the original PR diff)
- `engine/tests/core/acceptance-stop-check.test.ts` (outside the original PR diff)
- `docs/verification.md`
- `docs/feature-guard-map.md` (derived file and line counts)
- `docs/adr/ADR-0100-a-testrun-passes-only-when-a-test-executed.md` (outside the original PR diff: names `readEngineRunReport`, which replaced `engineRunReport`; the doc-reference lint requires it)
- `.claude/plans/2026-12-10-pr-remediation.md` (this plan)

## Distill (apply mode)

1. `illegalCharacterDefect` inlined into `checkWellFormedness` (single use).
2. `readJunitDocument`'s `not-well-formed` arm is one call; `recognizesJunit` folds `report` and `not-well-formed`.

Skipped: removing `testRunSummary`, now used only by tests (ten test files rely on it as the null projection);
deleting it would widen this remediation well past its scope.

## Validation

```bash
cd engine
npx vitest run tests/core/xml-well-formedness.test.ts tests/core/xml-characters.test.ts \
  tests/core/structured-test-report-malformed-xml.test.ts tests/core/engine-run-test-evidence.test.ts \
  tests/handlers/helpers/run-tests.test.ts tests/core/affected-stop-check.test.ts \
  tests/core/acceptance-stop-check.test.ts tests/docs/facts.test.ts
cd .. && npm run verify   # typecheck, lint, unit tests, smoke; must exit 0
```
