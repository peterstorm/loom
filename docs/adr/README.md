# Architecture Decision Records

One row per file in this directory. An ADR records why the system has its current shape; current behaviour is described in the documents the [documentation index](../README.md) lists.

**Writing a new ADR.** Start from [`references/adr-template.md`](../../references/adr-template.md).

- **Size.** Target 6KB; the hard cap is 10KB.
- **Status.** One line: a word from the template's vocabulary plus a date.
- **Changing a decision.** Write a new ADR that supersedes the old one, and add the one line "Superseded by ADR-NNNN" to the old one's Status. Do not amend the old ADR in place.
- **What stays out.** Implementation notes, review-round history, test counts and digests belong in the PR or the plan.

ADRs written before this norm (2026-11-12) are historical records and stay as they are, whatever their length.

The table is derived from the files: the title is the ADR's H1, the status is the leading word or phrase of its Status section (with the date when the ADR gives one), and the last column lists the relations that Status section states: the ADRs it amends, supersedes or resolves, and the ADRs it says amended it. No ADR in this directory is marked superseded; decisions have been changed by amendment. `engine/tests/docs/adr-index.test.ts` fails when a file is missing from the table or a row's status no longer matches its ADR.

| ADR | Decision | Status | Relation stated in Status |
|---|---|---|---|
| [ADR-0001](ADR-0001-linter-module-within-engine.md) | Linter as Module within Engine | Accepted | — |
| [ADR-0002](ADR-0002-defense-in-depth-redos-protection.md) | Defense-in-Depth ReDoS Protection | Accepted | — |
| [ADR-0003](ADR-0003-fail-closed-error-handling.md) | Fail-Closed Error Handling | Accepted | — |
| [ADR-0004](ADR-0004-engine-owned-orchestration-automation.md) | Engine-Owned Orchestration Automation | Accepted | amended by ADR-0096, ADR-0098 |
| [ADR-0005](ADR-0005-per-program-facade-drivers.md) | Program façade drivers stay per-program; no shared driver framework | Accepted | — |
| [ADR-0006](ADR-0006-lc1-reaches-production-by-projection.md) | LC-1 reaches production by projection, not by checkpoint | Accepted | — |
| [ADR-0007](ADR-0007-curated-public-surface.md) | A facade publishes a curated Public Surface, not the union of its volumes | Accepted | — |
| [ADR-0008](ADR-0008-versioned-defect-family-installation-authority.md) | Version Defect-Family evidence at the verified-index installation seam | Accepted | — |
| [ADR-0009](ADR-0009-versioned-reviewer-protocol.md) | Version reviewer evidence at issued protocol authority | Accepted (2026-09-10) | Wave packet/generation join superseded by ADR-0084; prior roster rule amended by ADR-0110; amended by ADR-0182 |
| [ADR-0010](ADR-0010-standalone-finding-lineage.md) | Explicit standalone Finding and disposition lineage | Accepted (2026-09-16) | — |
| [ADR-0011](ADR-0011-type-driven-fp-approach-and-panel-provenance.md) | Retain the selected type-driven FP approach and panel provenance | Accepted | — |
| [ADR-0012](ADR-0012-preferred-strict-sampling-with-exact-route-qualification.md) | Preferred strict sampling, with exact-route qualification | Accepted | — |
| [ADR-0013](ADR-0013-model-initiated-emission-terminating-success.md) | Model-initiated emission, terminating success | Accepted | — |
| [ADR-0014](ADR-0014-child-readiness-is-a-launcher-barrier-not-a-notification.md) | Child readiness is a launcher barrier, not a notification | Accepted | — |
| [ADR-0015](ADR-0015-one-frozen-schema-explicit-limits-on-its-guarantees.md) | One frozen schema; explicit limits on its guarantees | Accepted | — |
| [ADR-0016](ADR-0016-all-three-producer-kinds-remain-in-scope.md) | All three producer kinds remain in scope | Accepted | — |
| [ADR-0017](ADR-0017-issuance-aware-instructions-and-honest-degraded-routes.md) | Issuance-aware instructions and honest degraded routes | Accepted | amended by ADR-0099 |
| [ADR-0018](ADR-0018-one-observation-selection-decision-with-per-path-payload-construction.md) | One observation/selection decision with per-path payload construction | Accepted | amended by ADR-0096, ADR-0212 |
| [ADR-0019](ADR-0019-one-existing-request-slot-budget-no-same-spawn-correction-protocol.md) | One existing request-slot budget; no same-spawn correction protocol | Accepted | — |
| [ADR-0020](ADR-0020-acceptance-and-a-real-vertical-slice-before-breadth.md) | Acceptance and a real vertical slice before breadth | Accepted | — |
| [ADR-0021](ADR-0021-measure-useful-acceptance-not-only-syntactic-success.md) | Measure useful acceptance, not only syntactic success | Accepted | — |
| [ADR-0022](ADR-0022-engine-observed-standalone-read-coverage.md) | Admit a standalone reviewer only after the engine observed it read the whole frozen diff | Accepted | — |
| [ADR-0023](ADR-0023-pi-runs-local-only-and-releases-per-route.md) | Pi runs local models only, fails closed on an unreachable route, and releases emission per route | Accepted (2026-10-08) | — |
| [ADR-0024](ADR-0024-approach-1-facts-plus-two-pure-judges-behind-one-planner.md) | Approach 1: facts plus two pure judges behind one planner | Accepted | amended by ADR-0122 |
| [ADR-0025](ADR-0025-the-i6-era-marker-is-the-frozen-test-file-classification.md) | The I6-era marker is the frozen test-file classification | Accepted | — |
| [ADR-0026](ADR-0026-i6-enters-proof-as-one-obligation-one-failure-variant-and-one-evidence-variant.md) | I6 enters proof as one obligation, one failure variant and one evidence variant | Accepted (2026-10-17) | — |
| [ADR-0027](ADR-0027-pi-ledger-capture-through-one-shared-minting-rule.md) | Pi ledger capture through one shared minting rule | Accepted (2026-10-17) | amended by ADR-0221 |
| [ADR-0028](ADR-0028-one-stop-shell-runs-both-checks-sequence-lock-budget-and-counters.md) | One stop shell runs both checks: sequence, lock, budget and counters | Accepted (2026-10-17) | amended by ADR-0111, ADR-0171, ADR-0216 |
| [ADR-0029](ADR-0029-program-durability-is-the-run-directory-journal.md) | Program durability is the Run Directory journal; Fugue leaves the engine | Accepted (2026-10-18) | amends ADR-0004, ADR-0005; amended by ADR-0096 |
| [ADR-0030](ADR-0030-the-architecture-panel-has-one-durable-form.md) | The architecture panel has one durable form: the registered driver's journal | Accepted (2026-10-18) | resolves ADR-0029; premise superseded by ADR-0096 |
| [ADR-0031](ADR-0031-owner-verification-is-an-engine-reserved-completion-suite-check.md) | Owner verification is an engine-reserved completion-suite check (approach B) | Accepted (2026-10-23) | — |
| [ADR-0032](ADR-0032-owner-obligations-stamped-at-population-gate-fails-closed-on-drift.md) | Owner Obligations are stamped at population; the gate re-reads the plan and fails closed on drift | Accepted (2026-10-23) | — |
| [ADR-0033](ADR-0033-exemption-grammar-one-field-two-new-problems.md) | Exemption grammar: one field, two new problems | Accepted (2026-10-23) | — |
| [ADR-0034](ADR-0034-family-scope-keeps-changesfamily-selection-has-one-owner.md) | Family scope keeps G5a's changesFamily; selection has one owner | Accepted (2026-10-23) | amended by ADR-0063 |
| [ADR-0035](ADR-0035-sibling-coverage-is-direct-imports-closed-under-re-exports.md) | Sibling coverage is direct imports closed under re-exports | Accepted (2026-10-23) | amended by ADR-0063 |
| [ADR-0036](ADR-0036-deterministic-mutation-plan-over-changed-owner-lines.md) | Deterministic mutation plan over changed owner lines | Accepted (2026-10-23) | amended by ADR-0139, ADR-0172 |
| [ADR-0037](ADR-0037-outcome-classification-reads-only-the-structured-report.md) | Outcome classification reads only the structured report | Accepted (2026-10-23) | amended in place by the complexity trim (`reportTestcases`); amended by ADR-0111 |
| [ADR-0038](ADR-0038-isolation-via-one-detached-worktree-per-invariant.md) | Isolation via one detached worktree per Invariant | Accepted (2026-10-23) | — |
| [ADR-0039](ADR-0039-the-second-copy-lens-is-an-engine-issued-packet-section.md) | The second-copy lens is an engine-issued packet section | Accepted (2026-10-23) | amended by ADR-0047 |
| [ADR-0040](ADR-0040-brief-duties-and-status-projection.md) | Brief duties and status projection | Accepted (2026-10-23) | — |
| [ADR-0041](ADR-0041-family-site-metric-one-pure-module-with-an-in-repo-baseline.md) | Family-site metric as one pure module with an in-repo baseline | Accepted (2026-10-23) | — |
| [ADR-0042](ADR-0042-the-typescript-compiler-api-enters-through-two-pure-seams.md) | The TypeScript compiler API enters through two pure seams | Accepted (2026-10-23) | amended by ADR-0053, ADR-0095 |
| [ADR-0043](ADR-0043-the-pure-core-is-enforced-by-the-purity-linter.md) | The pure core is enforced by the purity linter, not a project regex rule | Accepted (2026-10-23) | — |
| [ADR-0044](ADR-0044-the-acceptance-freeze-is-stamped-by-the-completion-commit.md) | The Acceptance Freeze is stamped by the completion commit, not at receipt installation | Accepted (2026-10-25) | — |
| [ADR-0045](ADR-0045-an-implemented-task-is-reopened-through-one-engine-operation.md) | An implemented Task is reopened through one engine operation that reuses the Contract Revision transition | Accepted (2026-10-25) | — |
| [ADR-0046](ADR-0046-the-direct-edit-guard-protects-only-the-orchestrated-repository.md) | The direct-edit guard protects only the Orchestrated Repository | Accepted (2026-10-25) | — |
| [ADR-0047](ADR-0047-the-wave-review-roster-is-derived-per-task-from-owner-map-presence.md) | The Wave review roster is derived per Task from owner-map presence | Accepted (2026-10-25) | amends ADR-0039; amended by ADR-0114 |
| [ADR-0048](ADR-0048-skeletons-materialize-per-task-inside-the-shared-spawn-reservation.md) | Skeletons materialize per Task inside the shared spawn reservation | Accepted (2026-11-07) | — |
| [ADR-0049](ADR-0049-skeletons-freeze-only-consumer-facing-signatures-and-adts.md) | Skeletons freeze only consumer-facing signatures and ADTs | Accepted (2026-11-07) | amended by ADR-0108 |
| [ADR-0050](ADR-0050-binding-grammar-contract-qualified-export-bindings-list.md) | Binding grammar as a contract-qualified Export bindings list in File Structure | Accepted (2026-11-07) | — |
| [ADR-0051](ADR-0051-persistence-bindings-stamped-skeleton-records-content-addressed.md) | Export bindings are stamped at population, skeleton records carry engine digests, and an untouched skeleton is recognized by content | Accepted (2026-11-07) | amended by ADR-0105 |
| [ADR-0052](ADR-0052-completion-refusals-ride-declared-artifact-changed.md) | Completion refusals ride the existing declared-artifact-changed obligation | Accepted (2026-11-07) | amended by ADR-0098, ADR-0104 |
| [ADR-0053](ADR-0053-typescript-surface-third-parse-only-compiler-seam.md) | TypeScript enters through a third parse-only compiler seam | Accepted (2026-11-07) | amends ADR-0042; amended by ADR-0108 |
| [ADR-0054](ADR-0054-java-restricted-lexer-frozen-holder-and-static-final-constant.md) | Java restricted lexer, frozen holder shape and typed static final constant per binding | Accepted (2026-11-07) | — |
| [ADR-0055](ADR-0055-canonical-skeleton-bytes-deterministic-and-unformatted.md) | Canonical skeleton bytes are deterministic and unformatted | Accepted (2026-11-07) | amended by ADR-0108, ADR-0138, ADR-0153 |
| [ADR-0056](ADR-0056-contract-stubs-at-the-contract-task-stop.md) | Contract stubs are written at the contract Task's SubagentStop | Accepted (2026-11-07) | — |
| [ADR-0057](ADR-0057-contract-revision-refreshes-only-untouched-skeletons.md) | Contract Revision refreshes only untouched skeletons | Accepted (2026-11-07) | amended by ADR-0197, ADR-0215 |
| [ADR-0058](ADR-0058-conformance-rules-syntactic-all-violations-listed.md) | Conformance rules are syntactic, list all violations and are scoped by production file and contract | Accepted (2026-11-07) | — |
| [ADR-0059](ADR-0059-one-no-clobber-writer-behind-fixed-write-rules.md) | One no-clobber writer behind fixed write rules | Accepted (2026-11-07) | — |
| [ADR-0060](ADR-0060-one-skeleton-outcome-derivation-shown-in-brief-and-status.md) | One skeleton-outcome derivation shown in brief and status | Accepted (2026-11-07) | — |
| [ADR-0061](ADR-0061-one-supported-language-predicate-parsed-into-skeleton-target.md) | One supported-language predicate, parsed once into a SkeletonTarget | Accepted (2026-11-07) | — |
| [ADR-0062](ADR-0062-pure-core-domainresult-end-to-end-simplicity-axis.md) | Pure core, DomainResult end to end, simplicity axis | Accepted (2026-11-07) | — |
| [ADR-0063](ADR-0063-owner-verification-follows-the-family-schedule.md) | Owner verification follows the family schedule | Accepted (2026-11-03) | amends ADR-0034, ADR-0035 |
| [ADR-0064](ADR-0064-bun-reports-file-identity-and-console-collection-errors.md) | Bun reports — file identity from the `file` attribute, collection errors from the console | Accepted (2026-11-09) | — |
| [ADR-0065](ADR-0065-manifest-helper-compares-authority-and-replaces-before-population.md) | The manifest helper compares authority, not bytes, and replaces it only before population | Accepted (2026-11-10) | amended by ADR-0224 |
| [ADR-0066](ADR-0066-security-audit-is-a-registered-program.md) | Security audit is a registered program, not a skill-side workflow | Accepted (2026-11-07) | — |
| [ADR-0067](ADR-0067-security-ballots-are-bound-to-issued-verifier-spawns.md) | Security ballots are bound to issued verifier spawns | Accepted (2026-11-09) | amends ADR-0066; amended by ADR-0113, ADR-0117, ADR-0120, ADR-0147, ADR-0178, ADR-0215, ADR-0218 |
| [ADR-0068](ADR-0068-the-distill-pass-is-an-engine-added-task-per-wave.md) | The distill pass is an engine-added Task per Wave | Accepted (2026-11-11) | amended by ADR-0130, ADR-0177, ADR-0178 |
| [ADR-0069](ADR-0069-the-contract-task-wave-review-judges-the-contract-surface.md) | The Contract Task's Wave review judges the contract surface | Accepted (2026-11-12) | amended by ADR-0114 |
| [ADR-0070](ADR-0070-the-plan-design-review-gates-decompose.md) | The plan design review gates decompose | Accepted (2026-11-12) | — |
| [ADR-0071](ADR-0071-the-task-mutation-check-names-surviving-mutants-before-the-stop.md) | The Task mutation check names surviving mutants before the stop | Accepted (2026-11-12) | amended by ADR-0172 |
| [ADR-0072](ADR-0072-wire-output-typed-without-a-parse-is-refused-at-the-edit.md) | Wire output typed without a parse is refused at the edit | Accepted (2026-11-12) | — |
| [ADR-0073](ADR-0073-every-documented-wire-example-is-parsed-by-its-production-parser.md) | Every documented wire example is parsed by its production parser | Accepted (2026-11-12) | — |
| [ADR-0074](ADR-0074-every-doc-reference-resolves-against-the-project.md) | Every doc reference resolves against the project | Accepted (2026-11-14) | amended by ADR-0079 |
| [ADR-0075](ADR-0075-every-rule-family-is-on-or-declined.md) | Every rule family is on or declined | Accepted (2026-11-14) | — |
| [ADR-0076](ADR-0076-shipped-machines-are-pinned-by-digest.md) | Shipped machines are pinned by digest | Accepted (2026-11-16) | — |
| [ADR-0077](ADR-0077-a-judgement-lands-while-its-subject-is-open-and-is-fixed-forward-otherwise.md) | A judgement lands while its subject is open, and is fixed forward otherwise | Accepted (2026-11-16) | the Forward Fix fallback is superseded by ADR-0086 |
| [ADR-0078](ADR-0078-successor-reviewers-copy-references-from-an-issued-roster.md) | Successor reviewers copy references from an issued roster | Accepted (2026-11-16) | — |
| [ADR-0079](ADR-0079-a-word-that-lives-outside-the-source-is-listed-as-an-external-name.md) | A word that lives outside the source is listed as an external name | Accepted (2026-11-16) | amends ADR-0074 |
| [ADR-0080](ADR-0080-a-failure-in-another-in-flight-tasks-test-file-is-that-tasks-to-fix.md) | A failure in another in-flight Task's test file is that Task's to fix | Accepted (2026-11-17) | — |
| [ADR-0081](ADR-0081-the-active-wave-plan-is-edited-by-audited-operations.md) | The active Wave's plan is edited by audited operations | Accepted (2026-11-17) | — |
| [ADR-0082](ADR-0082-a-package-manifest-and-its-lockfile-belong-to-one-task.md) | A package manifest and its lockfile belong to one Task | Accepted (2026-11-17) | amended by ADR-0137 |
| [ADR-0083](ADR-0083-a-run-records-its-friction-and-a-retro-reads-it-first.md) | A run records its friction, and a retro reads it first | Accepted (2026-11-17) | — |
| [ADR-0084](ADR-0084-wave-reviewer-payloads-carry-no-packet-identity.md) | Wave reviewer payloads carry no packet identity; the issued subject binds it | Accepted (2026-11-17) | partly supersedes ADR-0009; restart reissue bullet superseded by ADR-0089; prior roster bullet amended by ADR-0110 |
| [ADR-0085](ADR-0085-an-attesting-attempt-cannot-write.md) | An attesting attempt cannot write | Accepted (2026-11-18) | amended by ADR-0127, ADR-0178 |
| [ADR-0086](ADR-0086-a-task-joins-the-active-wave-through-a-plan-edit.md) | A Task joins the active Wave through a plan edit | Accepted (2026-11-18) | supersedes the Forward Fix fallback of ADR-0077; amended by ADR-0132, ADR-0146 |
| [ADR-0087](ADR-0087-the-spec-is-amended-by-an-audited-operation.md) | The spec is amended by an audited operation | Accepted (2026-11-18) | — |
| [ADR-0088](ADR-0088-acceptance-tests-run-through-declared-runtime-seams.md) | Acceptance tests run through declared runtime seams | Accepted (2026-11-18) | amended by ADR-0109, ADR-0140 |
| [ADR-0089](ADR-0089-wave-gate-restart-carries-accepted-review-evidence.md) | Wave Gate restart carries accepted review evidence and reissues only exhausted slots | Accepted (2026-11-18) | partly supersedes ADR-0084; amended by ADR-0091 |
| [ADR-0090](ADR-0090-advisory-decisions-are-recorded-on-the-taskgraph.md) | Advisory decisions are recorded on the TaskGraph and suppress reissue while their bytes hold | Accepted (2026-11-18) | amended by ADR-0131 |
| [ADR-0091](ADR-0091-a-fresh-wave-gate-carries-unchanged-tasks-accepted-reviews.md) | A fresh Wave Gate carries unchanged Tasks' accepted reviews | Accepted (2026-11-18) | amends ADR-0089; extended by ADR-0094 |
| [ADR-0092](ADR-0092-owner-verification-runs-at-the-stop-of-a-task-that-writes-the-family.md) | Owner Verification runs at the stop of a Task that writes the family | Accepted (2026-11-18) | amended by ADR-0172 |
| [ADR-0093](ADR-0093-a-reopen-names-what-the-finding-needs.md) | A reopen names what the Finding needs | Accepted (2026-11-18) | amended by ADR-0106, ADR-0149, ADR-0151, ADR-0159 |
| [ADR-0094](ADR-0094-a-re-reviewed-tasks-roster-follows-what-changed.md) | A re-reviewed Task's roster follows what changed | Accepted (2026-11-18) | extends ADR-0091; extended by ADR-0114 |
| [ADR-0095](ADR-0095-the-linter-measures-functions-through-a-lazy-compiler-seam.md) | The linter measures functions through a lazy compiler seam | Accepted (2026-11-18) | amends ADR-0042 |
| [ADR-0096](ADR-0096-each-panel-has-one-driver-and-the-manual-review-helpers-retire.md) | Each panel has one driver, and the manual review helpers retire | Accepted (2026-11-20) | partly supersedes ADR-0030; amends ADR-0004, ADR-0018, ADR-0029; amended by ADR-0098, ADR-0213 |
| [ADR-0098](ADR-0098-legacy-state-file-shapes-are-refused-at-load.md) | Legacy State File shapes are refused at load | Accepted (2026-11-20) | amends ADR-0004, ADR-0052, ADR-0096 |
| [ADR-0099](ADR-0099-one-reader-for-request-markers-and-one-issuing-run-rule.md) | One reader for request markers and one issuing-run rule | Accepted (2026-11-20) | amends ADR-0017; extended by ADR-0119 |
| [ADR-0100](ADR-0100-a-testrun-passes-only-when-a-test-executed.md) | A TestRun passes only when a test executed | Accepted (2026-11-22) | amended by ADR-0103 |
| [ADR-0101](ADR-0101-the-stale-sweep-keeps-a-session-while-its-bound-run-is-open.md) | The stale sweep keeps a session while its bound run is open | Accepted (2026-11-22) | — |
| [ADR-0102](ADR-0102-owner-verification-reads-java-through-one-lazy-grammar-seam.md) | Owner verification reads Java through one lazy grammar seam | Accepted (2026-11-23) | extends ADR-0036 and ADR-0071 to Java; leaves ADR-0054 as it is |
| [ADR-0103](ADR-0103-a-junit-suite-is-counted-from-its-testcases.md) | A JUnit suite is counted from its testcases | Accepted (2026-11-26) | amends ADR-0100 |
| [ADR-0104](ADR-0104-a-contract-writer-may-hold-frozen-bytes.md) | A contract writer may hold frozen bytes | Accepted (2026-11-26) | amends ADR-0052; amended by ADR-0137 |
| [ADR-0105](ADR-0105-an-export-binding-is-amended-in-place-by-an-audited-plan-edit.md) | An Export Binding is amended in place by an audited plan edit | Accepted (2026-11-28) | amends ADR-0051 |
| [ADR-0106](ADR-0106-a-tests-only-reopening-under-a-waived-regression-owes-a-passing-run-of-its-test-files.md) | A tests-only reopening under a waived regression owes a passing run of its test files | Accepted (2026-11-29) | amends ADR-0093 |
| [ADR-0107](ADR-0107-phase-artifacts-are-stored-project-relative-and-relocated-by-an-audited-edit.md) | Phase Artifacts are stored project-relative, and relocated by an audited edit | Accepted (2026-11-29) | — |
| [ADR-0108](ADR-0108-a-typescript-skeleton-binds-overloaded-and-generic-call-signatures.md) | A TypeScript skeleton binds overloaded and generic call signatures | Accepted (2026-11-29) | amends ADR-0049, ADR-0053, ADR-0055 |
| [ADR-0109](ADR-0109-acceptance-support-modules-count-toward-the-runtime-seam-check.md) | Acceptance support modules count toward the runtime-seam check | Accepted (2026-11-29) | amends ADR-0088; amended by ADR-0140 |
| [ADR-0110](ADR-0110-the-engine-owns-the-prior-assessment-ledger-and-a-refused-attempts-findings-reach-its-retry.md) | The engine owns the Prior Assessment Ledger, and a refused attempt's findings reach its retry | Accepted (2026-12-01) | amends ADR-0009, ADR-0084; omission admission amended by ADR-0126; prior roster decision superseded by ADR-0128 |
| [ADR-0111](ADR-0111-junit-file-level-entries-and-test-support-files.md) | JUnit file-level entries are read by one rule, and Test Support Files run through the tests that reach them | Accepted (2026-12-01) | amends ADR-0028, ADR-0037 |
| [ADR-0112](ADR-0112-new-tests-are-observed-from-the-run-first.md) | New tests are observed from the run first | Accepted (2026-12-01) | amended by ADR-0118 |
| [ADR-0113](ADR-0113-the-shell-guards-judge-awk-cd-and-loops-by-what-they-write.md) | The shell guards judge awk, cd and loops by what they write | Accepted (2026-12-01) | amends ADR-0067; amended by ADR-0117, ADR-0120 |
| [ADR-0114](ADR-0114-a-first-reviews-roster-follows-what-the-tasks-scope-holds.md) | A first review's roster follows what the Task's scope holds | Accepted (2026-12-01) | amends ADR-0047, ADR-0069; extends ADR-0094 |
| [ADR-0115](ADR-0115-a-pinned-taskgraph-runs-its-materialized-engine.md) | A pinned TaskGraph runs its materialized engine | Accepted (2026-12-01) | extends the engine revision pin (loom#198, Cause 4); amended by ADR-0116, ADR-0121, ADR-0123 |
| [ADR-0116](ADR-0116-a-declared-working-directory-is-resolved-once-before-its-taskgraph-is-located.md) | A declared working directory is resolved once, before its TaskGraph is located | Accepted (2026-12-02) | amends ADR-0115; amended by ADR-0220 |
| [ADR-0117](ADR-0117-substitution-outputs-are-tagged-word-parts.md) | Substitution outputs are tagged word parts | Accepted (2026-12-02) | amends ADR-0067, ADR-0113; amended by ADR-0125 |
| [ADR-0118](ADR-0118-a-modified-test-file-is-decided-by-comparing-its-run-with-its-baseline-run.md) | A modified test file is decided by comparing its run with its baseline run | Accepted (2026-12-02) | amends ADR-0112 |
| [ADR-0119](ADR-0119-an-issued-request-is-spawned-once-and-may-travel-as-its-marker.md) | An issued request is spawned once, and may travel as its marker | Accepted (2026-12-02) | extends ADR-0099 |
| [ADR-0120](ADR-0120-both-bash-guards-read-every-directory-move-through-one-resolver.md) | Both Bash guards read every directory move through one resolver | Accepted (2026-12-02) | amends ADR-0067, ADR-0113; amended by ADR-0125 |
| [ADR-0121](ADR-0121-a-pi-batch-dispatches-only-at-its-admission-revision.md) | A Pi batch dispatches only at its Admission Revision | Accepted (2026-12-02) | amends ADR-0115; amended by ADR-0123 |
| [ADR-0122](ADR-0122-a-machine-global-scan-places-each-entry-by-its-own-taskgraph-first.md) | A machine-global scan places each entry by its own TaskGraph first | Accepted (2026-12-02) | amends ADR-0024 |
| [ADR-0123](ADR-0123-a-reservation-is-reclaimed-only-when-its-agent-is-proven-gone.md) | A reservation is reclaimed only when its agent is proven gone | Accepted (2026-12-03) | closes loom#301, loom#227; amends ADR-0115, ADR-0121; amended by ADR-0130 |
| [ADR-0124](ADR-0124-the-red-then-green-order-is-held-at-the-write-that-would-break-it.md) | The red-then-green order is held at the write that would break it | Accepted (2026-12-03) | extends ADR-0024, ADR-0027; amended by ADR-0127 |
| [ADR-0125](ADR-0125-word-tags-are-reserved-code-units-no-outside-text-can-spell.md) | Word tags are reserved code units no outside text can spell | Accepted (2026-12-03) | closes loom#314; amends ADR-0117, ADR-0120 |
| [ADR-0126](ADR-0126-an-omitted-issued-prior-refuses-attempt-one-and-only-the-final-attempt-records-it-not-assessed.md) | An omitted issued prior refuses attempt 1, and only the final attempt records it not assessed | Accepted (2026-12-04) | closes loom#299; amends ADR-0110; superseded by ADR-0128 |
| [ADR-0127](ADR-0127-a-test-run-is-evidence-only-for-the-bytes-it-ran-over.md) | A test run is evidence only for the bytes it ran over | Accepted (2026-12-05) | closes loom#323; amends ADR-0085, ADR-0124; amended by ADR-0154, ADR-0158 |
| [ADR-0128](ADR-0128-an-issued-prior-closes-only-on-an-admitted-answer-and-exhaustion-blocks.md) | An issued prior closes only on an admitted answer, and exhaustion blocks | Accepted (2026-12-05) | supersedes ADR-0126 and ADR-0110's prior roster decision; refines loom#299; amended by ADR-0182 |
| [ADR-0129](ADR-0129-a-decomposition-is-admitted-only-when-every-obligation-is-answered.md) | A decomposition is admitted only when every obligation is answered | Accepted (2026-12-06) | applies ADR-0128's rule to decomposition; closes loom#328 and loom#300; amended by ADR-0133, ADR-0134 |
| [ADR-0130](ADR-0130-exhausting-environment-blocks-escalates-and-an-agents-own-fault-is-a-semantic-failure.md) | Exhausting environment blocks escalates, and an agent's own fault is a semantic failure | Accepted (2026-12-06) | applies ADR-0128's rule to infrastructure blocks; part of loom#332 (C3); amends ADR-0068, ADR-0123 |
| [ADR-0131](ADR-0131-advisory-and-spec-decisions-are-typed-records-that-close-only-on-what-they-name.md) | Advisory and spec decisions are typed records that close only on what they name | Accepted (2026-12-07) | applies loom#336; closes loom#330 (A1, A6, A7, D7), loom#249 and loom#319; amends ADR-0090 |
| [ADR-0132](ADR-0132-an-added-task-traces-through-its-plan-edit-and-decompose-refuses-a-wave-that-traces-nowhere.md) | An added Task traces through its plan edit, and decompose refuses a Wave that traces nowhere | Accepted (2026-12-07) | closes loom#345; amends ADR-0086 |
| [ADR-0133](ADR-0133-a-task-that-removes-a-symbol-holds-its-callers.md) | A Task that removes a symbol holds its callers | Accepted (2026-12-07) | closes loom#346; amends ADR-0129; amended by ADR-0143 |
| [ADR-0134](ADR-0134-a-task-declares-the-files-it-deletes.md) | A Task declares the files it deletes | Accepted (2026-12-07) | closes loom#340; amends ADR-0129 and ADR-0130; amended by ADR-0143 |
| [ADR-0135](ADR-0135-a-derived-review-scope-leaves-out-orchestration-records.md) | A derived review scope leaves out Orchestration Records | Accepted (2026-12-07) | amends the derived scope of ADR-0022; narrows ADR-0143's term |
| [ADR-0136](ADR-0136-a-frozen-java-type-is-shadowed-only-at-its-own-place.md) | A frozen Java type is shadowed only at its own place | Accepted (2026-12-08) | closes loom#341; amends ADR-0058 |
| [ADR-0137](ADR-0137-a-coupled-file-set-owes-one-change-not-one-per-member.md) | A coupled file set owes one change, not one per member | Accepted (2026-12-08) | amends ADR-0082, ADR-0104 |
| [ADR-0138](ADR-0138-a-typescript-skeleton-quotes-its-strings-as-the-acceptance-tests-do.md) | A TypeScript skeleton quotes its strings as the acceptance tests do | Accepted (2026-12-09) | amends ADR-0055; amended by ADR-0153 |
| [ADR-0139](ADR-0139-a-changed-owner-with-no-mutation-site-is-unproven-not-verified.md) | A changed owner with no mutation site is unproven, not verified | Accepted (2026-12-09) | amends ADR-0036 |
| [ADR-0140](ADR-0140-a-runtime-seam-a-later-wave-writes-is-checked-at-the-first-green-judgement.md) | A runtime seam a later Wave writes is checked at the first GREEN judgement | Accepted (2026-12-09) | amends ADR-0088, ADR-0109 |
| [ADR-0141](ADR-0141-a-declared-leaf-symlink-is-snapshotted-as-the-link-never-followed.md) | A declared leaf symlink is snapshotted as the link, never followed | Accepted (2026-12-09) | — |
| [ADR-0142](ADR-0142-a-file-list-entry-is-a-repository-path-never-a-glob.md) | A file-list entry is a repository path, never a glob | Accepted (2026-12-09) | — |
| [ADR-0143](ADR-0143-a-removal-travels-with-the-files-that-reference-it.md) | A removal travels with the files that reference it | Accepted (2026-12-10) | closes loom#365; amends ADR-0133, ADR-0134; amended by ADR-0145; amended 2026-12-30: an import that a config Loom cannot read may resolve is told to the operator |
| [ADR-0144](ADR-0144-a-task-that-declares-only-test-files-owes-the-tests-only-proof.md) | A Task that declares only test files owes the tests-only Proof | Accepted (2026-12-10) | — |
| [ADR-0145](ADR-0145-a-dependency-that-already-ran-answers-no-removal.md) | A dependency that already ran answers no removal | Accepted (2026-12-10) | closes loom#373; amends ADR-0143 |
| [ADR-0146](ADR-0146-a-task-added-inside-a-red-window-carries-the-red-window-waiver.md) | A Task added inside a red window carries the red-window waiver | Accepted (2026-12-13) | amends ADR-0086 |
| [ADR-0147](ADR-0147-the-subagent-guard-reads-text-and-code-as-bash-does.md) | The subagent guard reads text inside a word, and an interpreter's code, as bash does | Accepted (2026-12-13) | closes loom#378; amends ADR-0067 |
| [ADR-0148](ADR-0148-the-state-guard-cuts-a-glob-at-a-metacharacter.md) | The state guard cuts a glob at a metacharacter, and substitution output alone names nothing | Accepted (2026-12-13) | — |
| [ADR-0149](ADR-0149-a-comments-only-reopening-owes-comment-only-implementation-changes.md) | A comments-only reopening owes comment-only implementation changes | Accepted (2026-12-13) | amends ADR-0093; amended by ADR-0151, ADR-0159 |
| [ADR-0150](ADR-0150-an-interpreter-s-inline-programs-are-read-by-its-own-option-grammar.md) | An interpreter's inline programs are read by its own option grammar | Accepted (2026-12-13) | closes loom#315; amends ADR-0147 |
| [ADR-0151](ADR-0151-a-refactor-reopening-owes-a-green-baseline-not-a-red.md) | A refactor reopening owes a green baseline, not a red | Accepted (2026-12-13) | closes loom#380; amends ADR-0093, ADR-0124, ADR-0149; amended by ADR-0159 |
| [ADR-0152](ADR-0152-a-file-under-a-test-root-is-a-test-support-file-not-an-implementation-file.md) | A file under a test root is a Test Support File, not an implementation file | Accepted (2026-12-14) | closes loom#379; amends ADR-0025; widens ADR-0111 |
| [ADR-0153](ADR-0153-a-typescript-skeleton-is-laid-out-as-the-project-formatter-prints-it.md) | A TypeScript skeleton is laid out as the project formatter prints it | Accepted (2026-12-17) | amends ADR-0055, ADR-0138 |
| [ADR-0154](ADR-0154-the-first-implementation-write-is-witnessed-by-the-bytes-too.md) | The first implementation write is witnessed by the bytes too | Accepted (2026-12-17) | closes loom#397; amends ADR-0127 |
| [ADR-0155](ADR-0155-a-lock-wait-is-bounded-by-the-queue-not-by-a-count-of-tries.md) | A lock wait is bounded by the queue, not by a count of tries | Accepted (2026-12-20) | closes loom#399 |
| [ADR-0156](ADR-0156-an-engine-issued-batch-is-sized-to-its-parent-harness.md) | An engine-issued batch is sized to its parent harness | Accepted (2026-12-20) | closes loom#368 |
| [ADR-0157](ADR-0157-fix-rounds-stop-at-the-noise-floor.md) | Fix Rounds stop at the Noise Floor | Accepted (2026-12-21) | part one of loom#412 |
| [ADR-0158](ADR-0158-the-i6-repair-returns-a-file-only-to-bytes-its-proof-baseline-records.md) | The I6 repair returns a file only to bytes its proof baseline records | Accepted (2026-12-21) | amends ADR-0127 |
| [ADR-0159](ADR-0159-a-reopen-scope-ended-by-escalation-can-be-restored.md) | A reopen scope ended by escalation can be restored | Accepted (2026-12-21) | amends ADR-0093, ADR-0149, ADR-0151 |
| [ADR-0160](ADR-0160-the-disposition-records-its-fix-round.md) | The disposition records its Fix Round | Accepted (2026-12-21) | part two of loom#412 |
| [ADR-0161](ADR-0161-the-convergence-report-carries-its-weak-evidence.md) | The convergence report carries its weak evidence | Accepted (2026-12-21) | closes loom#415; amends ADR-0157, ADR-0160 |
| [ADR-0162](ADR-0162-the-change-gate-checks-any-diff-without-a-taskgraph.md) | The Change Gate checks any diff, without a TaskGraph | Accepted (2026-12-21) | part one of loom#420; amended by ADR-0163, ADR-0165 and ADR-0208 |
| [ADR-0163](ADR-0163-a-remediation-installs-only-what-the-change-gate-judged.md) | A remediation installs only what the Change Gate judged | Accepted (2026-12-22) | part two of loom#420; amends ADR-0162; amended by ADR-0165 |
| [ADR-0164](ADR-0164-a-task-settles-only-when-its-changed-files-pass-lint.md) | A Task settles only when its changed files pass lint | Accepted (2026-12-22) | lint half of loom#321; extends ADR-0130 |
| [ADR-0165](ADR-0165-every-pull-request-passes-the-change-gate.md) | Every pull request passes the Change Gate | Accepted (2026-12-22) | part three of loom#420; amends ADR-0162 and ADR-0163 |
| [ADR-0166](ADR-0166-a-branch-is-reviewed-when-its-present-bytes-were-read.md) | A branch is reviewed when its present bytes were read | Accepted (2026-12-22) | part one of loom#425 |
| [ADR-0167](ADR-0167-each-task-attempt-works-in-its-own-worktree.md) | Each Task attempt works in its own worktree | Accepted (2026-12-22) | design for loom#248; as its steps land amends ADR-0116, ADR-0081, ADR-0080 |
| [ADR-0168](ADR-0168-a-reshaped-type-travels-with-the-files-that-depend-on-its-shape.md) | A reshaped type travels with the files that depend on its shape | Accepted (2026-12-24) | loom#375; amends ADR-0129 |
| [ADR-0169](ADR-0169-a-settled-types-file-replaces-the-plans-sketch-of-it.md) | A settled types file replaces the plan's sketch of it | Accepted (2026-12-24) | plan-drift half of loom#250; extends ADR-0044 |
| [ADR-0170](ADR-0170-a-contract-is-reviewed-before-its-wave-gate.md) | A contract is reviewed before its Wave Gate | Accepted (2026-12-24) | loom#250; extends ADR-0069; amended by ADR-0222 |
| [ADR-0171](ADR-0171-what-a-stop-lets-through-unanswered-stays-visible.md) | What a stop lets through unanswered stays visible | Accepted (2026-12-24) | undecided-state part of loom#279; amends ADR-0028; amended by ADR-0216 |
| [ADR-0172](ADR-0172-a-mutants-time-limit-is-measured-from-its-unmutated-tests.md) | A mutant's time limit is measured from its unmutated tests | Accepted (2026-12-24) | budget part of loom#279; amends ADR-0036, ADR-0071, ADR-0092 |
| [ADR-0173](ADR-0173-a-later-fix-round-keeps-its-change-small.md) | A later Fix Round keeps its change small | Accepted (2026-12-24) | second part of loom#425; amends ADR-0157, ADR-0160, ADR-0161 |
| [ADR-0174](ADR-0174-a-declared-file-may-stay-unchanged.md) | A declared file may stay unchanged | Accepted (2026-12-24) | closes loom#366; amends ADR-0104, ADR-0129, ADR-0137 |
| [ADR-0175](ADR-0175-a-declared-test-file-must-be-one-the-runner-collects.md) | A declared test file must be one the runner collects | Accepted (2026-12-24) | closes loom#367; amends ADR-0129 |
| [ADR-0176](ADR-0176-a-reopening-names-its-findings-by-id.md) | A reopening names its Findings by id | Accepted (2026-12-24) | first part of loom#331; amends ADR-0045, ADR-0090 |
| [ADR-0177](ADR-0177-a-distill-pass-fails-over-a-red-baseline.md) | A distill pass fails over a red baseline | Accepted (2026-12-24) | part of loom#331 (C5); amends ADR-0068 |
| [ADR-0178](ADR-0178-an-agents-problem-report-is-typed-and-answered.md) | An agent's problem report is typed, and answered | Accepted (2026-12-24) | part of loom#331 (C5); amends ADR-0067, ADR-0068, ADR-0085; amended 2026-12-29: a failing test the Task may not change is named; amended 2026-12-30: a receipt the recorder cannot read is told to the agent |
| [ADR-0179](ADR-0179-a-command-is-judged-as-written-and-in-its-plain-spelling.md) | A command is judged as written and in its plain spelling | Accepted (2026-12-27) | extends ADR-0147; amended 2026-12-29 to 2026-12-31: which texts a line hands to a program, and the net under them |
| [ADR-0180](ADR-0180-a-routing-target-may-list-backends-to-try-in-order.md) | A routing target may list backends to try in order | Accepted (2026-12-25) | amends ADR-0023 |
| [ADR-0181](ADR-0181-what-changed-while-a-batch-was-out-is-named.md) | What changed while a batch was out is named | Accepted (2026-12-25) | closes loom#481 |
| [ADR-0182](ADR-0182-a-reviewers-citation-is-typed-and-checked-at-admission.md) | A reviewer's citation is typed, and checked at admission | Accepted (2026-12-25) | part of loom#331 (A4, A10); amends ADR-0009, ADR-0128; amended by ADR-0206 |
| [ADR-0183](ADR-0183-agy-and-claude-run-read-only-subagents.md) | `agy` and `claude` run read-only subagents | Accepted (2026-12-25) | amends ADR-0180; amended by ADR-0184, ADR-0192, ADR-0232 |
| [ADR-0184](ADR-0184-claude-runs-implementers.md) | `claude` runs implementers | Accepted (2026-12-26) | amends ADR-0183 |
| [ADR-0185](ADR-0185-a-contract-revision-records-only-tests-that-load.md) | A Contract Revision records only tests that load | Accepted (2026-12-26) | closes loom#376; adds to ADR-0057 |
| [ADR-0186](ADR-0186-agy-runs-implementers.md) | `agy` runs implementers | Accepted (2026-12-26) | amends ADR-0184; amended by ADR-0192, ADR-0196, ADR-0232 |
| [ADR-0187](ADR-0187-a-refused-packet-read-says-whose-fault-it-is.md) | A refused packet read says whose fault it is | Accepted (2026-12-26) | closes loom#508; amends ADR-0022 |
| [ADR-0188](ADR-0188-a-task-leaves-attestation-with-the-policy-it-entered-with.md) | A Task leaves attestation with the policy it entered with | Accepted (2026-12-26) | closes loom#396; amends ADR-0081, ADR-0086 |
| [ADR-0189](ADR-0189-a-scoped-reopening-widens-without-spending-an-attempt.md) | A scoped reopening widens without spending an attempt | Accepted (2026-12-26) | closes loom#395; amends ADR-0093, ADR-0149, ADR-0151, ADR-0159 |
| [ADR-0190](ADR-0190-a-later-wave-gate-round-defers-its-advisories.md) | A later Wave Gate round defers its advisories | Accepted (2026-12-26) | first part of loom#256; amends ADR-0131, ADR-0176 |
| [ADR-0191](ADR-0191-the-operator-chooses-backends-by-kind-of-work.md) | The operator chooses backends by kind of work | Accepted (2026-12-26) | amends ADR-0180 |
| [ADR-0192](ADR-0192-agy-and-claude-run-reviewers-and-agents-that-run-commands.md) | `agy` and `claude` run reviewers and Agents that run commands | Accepted (2026-12-26) | amends ADR-0183, ADR-0184, ADR-0186 |
| [ADR-0193](ADR-0193-a-problem-report-is-handed-to-the-task-that-repairs-it.md) | A problem report is handed to the task that repairs it | Accepted (2026-12-26) | closes loom#398; amends ADR-0131, ADR-0178 |
| [ADR-0194](ADR-0194-a-completion-check-is-not-repeated-for-paths-that-cannot-affect-it.md) | A completion check is not repeated for paths that cannot affect it | Accepted (2026-12-26) | second part of loom#256 |
| [ADR-0195](ADR-0195-a-run-records-which-model-answered.md) | A run records which model answered each attempt | Accepted (2026-12-26) | follows ADR-0191, ADR-0192 |
| [ADR-0196](ADR-0196-agy-and-claude-write-the-documents-of-planning.md) | `agy` and `claude` write the documents of planning | Accepted (2026-12-26) | amends ADR-0046, ADR-0184, ADR-0186, ADR-0192; amended by ADR-0198 |
| [ADR-0197](ADR-0197-a-revised-contract-judges-what-completed-waves-settled.md) | A revised contract judges what completed Waves settled | Accepted (2026-12-26) | closes loom#393; amends ADR-0057; amended by ADR-0222 |
| [ADR-0198](ADR-0198-agy-and-claude-interview-the-user.md) | `agy` and `claude` interview the user | Accepted (2026-12-26) | amends ADR-0196 |
| [ADR-0199](ADR-0199-the-guards-read-brace-expansion-one-word-at-a-time.md) | The guards read brace expansion one word at a time | Accepted (2026-12-26) | amended 2026-12-30: one budget for a whole decision |
| [ADR-0200](ADR-0200-a-check-that-ran-out-of-time-decided-nothing.md) | A check that ran out of time decided nothing | Accepted (2026-12-27) | part of loom#257; extends ADR-0111 |
| [ADR-0201](ADR-0201-one-engine-call-works-on-a-run-at-a-time.md) | One engine call works on a run at a time | Accepted (2026-12-27) | closes loom#539; follows ADR-0123, ADR-0155 |
| [ADR-0202](ADR-0202-a-phase-ends-only-when-the-later-phases-parser-accepts-its-artifact.md) | A phase ends only when the later phase's parser accepts its artifact | Accepted (2026-12-27) | part of loom#329; follows ADR-0129; amended by ADR-0216 |
| [ADR-0203](ADR-0203-security-ledger-entries-name-only-what-exists.md) | Security ledger entries name only what exists | Accepted (2026-12-27) | closes loom#334; amends ADR-0066; amended by ADR-0218 |
| [ADR-0204](ADR-0204-an-exhausted-standalone-review-is-restarted-in-its-own-run.md) | An exhausted standalone review is restarted in its own run | Accepted (2026-12-27) | closes loom#350; exception to ADR-0089 |
| [ADR-0206](ADR-0206-a-packet-the-engine-cannot-read-costs-the-reviewer-no-attempt.md) | A packet the engine cannot read costs the reviewer no attempt | Accepted (2026-12-27) | part of loom#489; amends ADR-0182 |
| [ADR-0207](ADR-0207-each-directory-may-name-its-own-test-runner.md) | Each directory may name its own test runner | Accepted (2026-12-28) | part of loom#322; extends ADR-0025, ADR-0071, ADR-0175 |
| [ADR-0208](ADR-0208-a-mutant-meets-the-tests-that-import-its-file-before-the-whole-affected-run.md) | A mutant meets the tests that import its file before the whole affected run | Accepted (2026-12-28) | closes loom#559; amends ADR-0162 |
| [ADR-0209](ADR-0209-one-table-says-how-each-interpreter-reads-its-words.md) | One table says how each interpreter reads its words | Accepted (2026-12-28) | closes loom#388; amends ADR-0147, ADR-0150 |
| [ADR-0210](ADR-0210-an-attempt-that-finds-a-predecessors-work-is-shown-how-to-prove-it.md) | An attempt that finds a predecessor's work is shown how to prove it | Accepted (2026-12-28) | part of loom#251; extends ADR-0158 |
| [ADR-0211](ADR-0211-an-outage-may-be-of-one-model-and-the-launcher-keeps-them-all.md) | An outage may be of one model, and the launcher keeps them all | Accepted (2026-12-28) | amends ADR-0180, ADR-0184, ADR-0198 |
| [ADR-0212](ADR-0212-refutation-verifiers-answer-through-the-emission-tool.md) | Refutation verifiers answer through the emission tool, and capture alone selects | Accepted (2026-12-28) | amends ADR-0018; completes ADR-0016 |
| [ADR-0213](ADR-0213-the-architecture-panels-judges-are-an-issued-program.md) | The architecture panel's judges are an issued program | Accepted (2026-12-28) | amends ADR-0096; completes ADR-0016; follows ADR-0067, ADR-0212 |
| [ADR-0214](ADR-0214-a-request-states-the-format-of-the-answer-the-engine-parses.md) | A request states the format of the answer the engine parses | Accepted (2026-12-28) | closes loom#377; follows ADR-0115, ADR-0212, ADR-0213; amended by ADR-0220 |
| [ADR-0215](ADR-0215-a-contract-revision-can-apply-the-patch-it-records.md) | A Contract Revision can apply the patch it records | Accepted (2026-12-28) | closes loom#259; extends ADR-0057, ADR-0185; amends ADR-0067 |
| [ADR-0216](ADR-0216-a-pi-child-is-held-open-by-the-same-stop-checks.md) | A Pi child is held open by the same stop checks | Accepted (2026-12-28) | implements loom#571; amends ADR-0028, ADR-0171, ADR-0202 |
| [ADR-0217](ADR-0217-parts-of-a-split-review-are-cut-along-imports.md) | Parts of a split review are cut along imports | Accepted (2026-12-28) | part of loom#295; extends ADR-0166; extended by ADR-0219 |
| [ADR-0218](ADR-0218-a-security-run-is-complete-only-on-its-critics-current-answer.md) | A security run is complete only on its critic's current answer | Accepted (2026-12-29) | part of loom#332 (D1); amends ADR-0067, ADR-0203; extends ADR-0131 |
| [ADR-0219](ADR-0219-a-reviewer-of-a-part-is-shown-the-imports-that-leave-it.md) | A reviewer of a part is shown the imports that leave it | Accepted (2026-12-29) | second part of loom#295; extends ADR-0217 |
| [ADR-0220](ADR-0220-a-hook-script-only-rules-a-taskgraph-out.md) | A hook script only rules a TaskGraph out | Accepted (2026-12-29) | follows loom#573, loom#484; amends ADR-0116, ADR-0214 |
| [ADR-0221](ADR-0221-an-implementation-attempt-writes-no-git-state.md) | An implementation attempt writes no Git state | Accepted (2026-12-29) | closes loom#590; extends ADR-0127; amends ADR-0027; completes ADR-0167 |
| [ADR-0222](ADR-0222-a-contract-review-compares-the-types-with-the-plans-lifecycles.md) | A contract review compares the types with the plan's lifecycles | Accepted (2026-12-29) | closes loom#250; amends ADR-0170, ADR-0197 |
| [ADR-0223](ADR-0223-a-failure-nobody-reads-is-refused-at-the-edit.md) | A failure nobody reads is refused at the edit | Accepted (2026-12-29) | implements loom#598; follows ADR-0072, ADR-0095 |
| [ADR-0224](ADR-0224-a-manifest-can-be-installed-where-no-taskgraph-is.md) | A manifest can be installed where no TaskGraph is | Accepted (2026-12-30) | amends ADR-0065; serves ADR-0163 |
| [ADR-0225](ADR-0225-a-process-still-exiting-was-not-left-behind.md) | A process still exiting was not left behind | Accepted (2026-12-30) | serves ADR-0163 |
| [ADR-0226](ADR-0226-a-guard-that-reaches-no-verdict-refuses-the-call.md) | A guard that reaches no verdict refuses the call | Accepted (2026-12-30) | extends ADR-0003; follows ADR-0124, ADR-0214 |
| [ADR-0227](ADR-0227-a-contract-built-untested-for-two-waves-needs-a-reason.md) | A contract built untested for two Waves needs a reason | Accepted (2026-12-30) | closes loom#278; extends ADR-0129 |
| [ADR-0229](ADR-0229-a-hook-starts-no-runtime-in-the-repository.md) | A hook starts no runtime in the repository | Accepted (2026-12-31) | follows ADR-0115, ADR-0226; completed by ADR-0230 |
| [ADR-0230](ADR-0230-a-typed-loom-command-starts-no-runtime-in-the-repository.md) | A typed Loom command starts no runtime in the repository | Accepted (2026-12-31) | completes ADR-0229; amends ADR-0178 |
| [ADR-0231](ADR-0231-stderr-stays-off-the-screen-that-pi-draws.md) | Stderr stays off the screen that Pi draws | Accepted (2026-12-31) | amends ADR-0017 |
| [ADR-0232](ADR-0232-global-agy-plugins-without-mcp-do-not-stop-agy-subagents.md) | Global `agy` plugins without MCP servers do not stop `agy` subagents | Accepted (2027-01-01) | amends ADR-0183, ADR-0186 |
