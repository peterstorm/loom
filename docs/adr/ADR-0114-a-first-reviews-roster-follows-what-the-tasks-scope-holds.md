# ADR-0114: A first review's roster follows what the Task's scope holds

## Status
Accepted (2026-12-01). Amends ADR-0047 and ADR-0069 (the derived Wave review roster); extends ADR-0094 to a Task's first review. Issue loom#285; related to #213 Cause 5.

## Context
A Wave Task's roster was derived from two facts: whether its packets carry the owner map (ADR-0047) and whether it writes a contract surface (ADR-0069). It never looked at what the Task's files are. Every reviewed Task got the base five, and those two reasons could add `architecture-tech-lead`.

Wave 9 of alert-bridge phase 1 (run wave9-20261130a) had 13 `adr-writer-agent` Tasks, each with one `docs/adr/*.md` file. The gate issued 66 requests: 13 × 5 reviewers, plus spec-check. All 13 `pr-test-analyzer` runs returned empty, each saying "ADR doc only; no behavior or tests to cover". On the re-review (wave9-20261130c), ADR-0094 narrowing issued only the apt reviewers: 11 for 5 Tasks. The classification existed, but only behind a Review Basis, so every document-only Task paid for the full roster once.

The other reviewers did not come back empty in that Wave. `type-design-analyzer` and `silent-failure-hunter` found real mismatches between the plan, the code and the ADR text. `code-reviewer` and `comment-analyzer` judge a document against the Task's intent and the code it describes.

## Options Considered

1. **Narrow the first review too, as a narrowing with no basis.** The start would issue a "narrowed" roster for a first review.
   - Cons: a narrowing is defined against a Review Basis. Its record, its registration entry and its retirement rule all name one. A narrowing with no basis would need a second record shape, a second registration parser and a second retirement rule. The derived roster, the Subject Digest and the carry would still name five reviewers the Task never had.

2. **Make the derived roster follow the Task's file classes (chosen).** A third roster reason, beside the two architecture-lens reasons: `testCoverage`, which holds when the reviewed scope contains a source or test file.
   - Pros: one derivation. Issuance, the locked install, slot membership, the Subject Digest, the Successor Carry, the restart carry, ADR-0094 narrowing and completion verification already read the derived roster, so they all see the same smaller roster without a second rule.
   - Cons: the closed roster set grows from two rosters to four. A Review Run installed before the rule needs a compatibility reading (below).

3. **Give document-only Tasks `comment-analyzer` and `code-reviewer` only,** as the issue suggests.
   - Cons: this drops `type-design-analyzer` and `silent-failure-hunter`, which found real defects through ADR text in the very Wave that motivated this change. Each wasted run costs one empty result. A missed plan/code mismatch costs a later Wave.

## Decision

**One file classifier.** `reviewedFileClass(path, testFileSuffixes)` in `engine/src/core/review-change.ts` is the only rule for what a reviewed file is:

- a test file under the graph's frozen Test-File Classification (`reviewTestFileSuffixes`, engine default when none is frozen) is `test`;
- otherwise a `.md`, `.mdx`, `.markdown`, `.rst`, `.adoc` or `.txt` file is `doc`;
- everything else is `source`: code, config and build files, binaries, and anything unrecognised.

ADR-0094's Change Class now asks this same function. A changed file's class is its file class, and a changed source file is then `comment` or `code`. A property test holds the two rules together.

**The scope rule.** `reviewedScopeClass({ paths, testFileSuffixes })` returns `documents` when the scope is non-empty and every file in it is `doc`. Otherwise it returns `behaviour`. The scope is the Task's review scope (`taskReviewScope`: `file_list` ∪ `files_modified`), so a document Task that also wrote a source file holds behaviour. An empty scope proves nothing, so it holds behaviour (an empty Review Packet scope fails anyway).

**The rubric.** `pr-test-analyzer` judges whether tests cover the behaviour the scope adds or changes. With no source or test file, there is no such behaviour. Every other reviewer has something to read in a document: intent, the code the document describes, the types and error handling it specifies, and comment accuracy. So `testCoverage` removes exactly one role.

| File-class mix of the review scope | Roster (before any architecture-lens reason) |
|---|---|
| documents only | `code-reviewer`, `silent-failure-hunter`, `type-design-analyzer`, `comment-analyzer` |
| tests only, or tests and documents | the base five |
| source only, or source and documents | the base five |
| any config, build or unrecognised file, with anything else | the base five (source) |
| empty | the base five (nothing proven) |
| any of the above, plus an owner map or contract surface | the same, with `architecture-tech-lead` appended last |

Tests-only scopes keep the whole roster on purpose. Test code has its own error handling, which `silent-failure-hunter` judges (for example, an assertion inside a swallowed catch), its own fixture and builder types, and comments. The issue's evidence covers only documents, so no other narrowing is taken without evidence.

**Four closed rosters.** `WaveReviewRoster` (`engine/src/core/agent-catalog-projections.ts`) is exactly one of `BASE_WAVE_REVIEW_AGENTS`, `ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS`, `DOCUMENT_SCOPE_WAVE_REVIEW_AGENTS` and `DOCUMENT_SCOPE_ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS`. Each document roster is its base counterpart without `pr-test-analyzer`, with order kept. `waveReviewRoster(reasons)` takes the closed record `WaveReviewRosterReasons` (`ownerMap`, `contractSurface`, `testCoverage`). `parseWaveReviewRoster` is the one parser of a stored derived roster: the registration's narrowing `from`, and the lens-free basis check below.

**Every consumer reads the one derivation.** `waveTaskReviewDerivation` (`engine/src/core/wave-review-authority.ts`) computes `testCoverage` beside the two lens reasons. So:

- the batch issues 4 requests for a documents Task, not 5;
- the Subject Digest binds the documents roster;
- the Successor Carry and the restart carry compare against it;
- ADR-0094 narrowing narrows from it.

A basis narrowed from either lens-free roster (the base five or the documents roster) showed neither lens section by construction, so the basis check (`basisSection`) treats both rosters the same way.

**A run installed before the rule keeps its roster.** This follows the ADR-0069 §5 precedent. If a Task's installed Review Run was derived with `pr-test-analyzer` (its `narrowing.from`, or else its `expected_agents`, names that role), the derivation owes test coverage for that run. Under this rule a run is derived with that role only when its scope owes it. So the reading changes nothing for a run issued after the rule. A Wave Gate in flight across the upgrade settles as it was issued, whole or narrowed, and is not refused for `expected-agents-differ`.

**`/review-pr` is unchanged.** Standalone review does not use this builder. `selectStandaloneReviewers` (`engine/src/core/standalone-review-scope.ts`) reads the `review_metadata` that `classifyScope` (`engine/src/core/scope-classification.ts`) freezes, and it already issues `pr-test-analyzer` only when `source_or_test_changed`. It narrows a docs-only scope further, to `code-reviewer` plus `comment-analyzer`, because a standalone review has no Task, no plan context and no Requirement trace to check a document against. Its classifier is a different contract: no TaskGraph, so no frozen Test-File Classification, and a docs directory counts as documentation. That classifier is frozen into every standalone registration. Merging the two classifiers would change what standalone authority means, which is a separate decision. This ADR records the difference and leaves both rules in place.

## Consequences

**Positive:**
- A documents Task is issued four reviewers on its first review. Wave 9's 13 ADR Tasks would have cost 53 requests, not 66.
- No new state, record, registration field or wire shape. The registration of a Wave with no documents Task is byte-identical to before.
- The rubric is a table in one pure module, tested by example and by property.

**Negative:**
- A documents Task accepted before the rule has a Subject Digest that names the base five. A Successor Carry across the upgrade reports `subject` drift for it and reviews it once more, with four reviewers.
- A documents Task's prior Finding owned by `pr-test-analyzer` has no owner on the new roster. In a whole-roster run every issued reviewer assesses it. In a narrowed run it carries forward, as ADR-0094 already does for an owner on no roster.
- A config-only Task (for example, `package.json`) keeps the full roster. Config can change behaviour, and the classifier cannot read it with certainty.
- A documents Task whose review already finished inside a Wave Gate that is still open across the upgrade has no Review Run left to say what it was issued. It derives four reviewers on the next resume, which still passes completion verification, since every derived role was published. If that run has to re-derive its batch (a crash part-way through publication), the five-reviewer batch on disk no longer matches, and the run blocks. Abandon it and start a fresh Wave Gate. This is the ADR-0069 limit, with the same recovery.

## Review follow-up

The review of this change (run rf-285-2, all advisories accepted) tightened how the decision is held in code. The behaviour is unchanged; these are the contracts as they now stand:

- **One role table.** The rosters are no longer listed by hand. `agent-catalog-projections.ts` holds one ordered role table: each role is issued always, or for one roster reason (`test-coverage` or `architecture-lens`). Each of the four named rosters, the `WaveReviewRoster` type and the closed set `parseWaveReviewRoster` reads back is that table filtered by a combination of reasons. A roster cannot drift from the table, and a new reason is one table row plus one arm of the reason switch. The closed set is no longer exported, so tests assert through the parser.
- **A named test-coverage reason.** `WaveReviewRosterReasons.testCoverage` is a `TestCoverageReason` or null, not a boolean. `scope-holds-behaviour` is the scope rule. `pre-rule-run-issued-with-it` is the compatibility reading for a run installed before this rule.
- **The pre-rule reading parses.** The installed run's `narrowing.from`, or else its `expected_agents`, is parsed into a derived roster and asked `carriesTestCoverage`, beside `carriesArchitectureLens`. Both are read off the role table, so no role name is compared as a string. A recorded roster that is no derived roster gives no pre-rule reason. Such a run is refused for its roster, as it was before.
- **One owner of the frozen suffixes.** `reviewTestFileSuffixes` is private to `wave-review-authority.ts`. Its only readers are `reviewedScopeClassOf(graph, task)`, used by the roster derivation, and `reviewChangeOf(graph, before, after)`, used by ADR-0094 narrowing. No caller can class a Wave Task's files by other suffixes.
- **A named scope record.** `reviewedScopeClass` takes `{ paths, testFileSuffixes }`, so the two string lists cannot be swapped.
- **The count with the lens.** A Task under the architecture lens is issued `architecture-tech-lead` in addition to its roster: six reviewers, or five when its files are all documents.
