# PR Remediation Plan — Issue #625 (`feat/625-implementation-brief-context`)

- **Review run:** `run.20270102T172600Z.625`
- **Disposition run:** `run.policy.20270102T173800Z.625`
- **Criticals:** 2 findings (1 defect family, both upheld by Refutation Panel)
- **Advisories:** 40 total — 36 accepted, 4 deferred (`silent-failure-hunter-1/2/3`, `architecture-tech-lead-2`)

## Defect Family 1 — Template Vocabulary Lockstep (`code-reviewer-1`, `architecture-tech-lead-1`)

- **Root cause:** Adding `{final_verification_run}`, `{executable_models}`, `{local_code_context}`, and `{workflow_lead}` to `commands/templates/impl-agent-context.md` and `BRIEF_VARIABLES` without adding them to `LOOM_TEMPLATE_VARIABLES` in `engine/src/core/validate-template-substitution.ts` breaks `engine/tests/handlers/pre-tool-use/validate-template-substitution.test.ts` and lets those four placeholders bypass `findResidualPlaceholders` / `parseOperatorNote`.
- **Fix:** Add `"executable_models"`, `"final_verification_run"`, `"local_code_context"`, and `"workflow_lead"` in alphabetical order to `LOOM_TEMPLATE_VARIABLES` in `engine/src/core/validate-template-substitution.ts`.
- **Verification:** `engine/tests/handlers/pre-tool-use/validate-template-substitution.test.ts` (historical RED at `b2ca888ad`, GREEN after fix).

## Accepted Advisories (36)

1. **Core types & invariants (`engine/src/core/brief-code-context.ts`):**
   - `NonEmpty<string>` for `ModuleSignatureSummary.signatures` (`type-design-analyzer-1`)
   - Discriminated union `ExternalCallerImports` (`side-effect` vs `named` with `NonEmpty<string>`) (`type-design-analyzer-2`)
   - Structured `CodeExemplarProximity` union (`same-directory` | `nearby-layer`) formatted in renderer (`type-design-analyzer-3`)
   - Grouped `BoundedCallers | null` on `BriefCodeContext` (`type-design-analyzer-4`)
   - Deterministic `compareStrings` instead of `localeCompare` (`code-reviewer-3`, `architecture-tech-lead-5`)
   - Merge duplicate `(callerPath, targetPath)` caller entries (`code-reviewer-6`)
   - Dynamic markdown backtick fence length for exemplar excerpts (`code-reviewer-8`)
   - Remove speculative `aliases`, unreachable `parent === dir` guard, redundant Map lookup/sort, and nested ternaries (`code-simplifier-2/3/4/5`)
   - Clarify JSDoc on `BriefCodeContextInput` and `selectExemplars` (`comment-analyzer-5/6`)
2. **TS surface (`engine/src/core/skeleton/ts-surface.ts`):**
   - Preserve `"default "` on default-exported functions and classes (`code-reviewer-7`)
   - Update module catalog and `readTsExportSignatures` JSDoc (`comment-analyzer-7/8`)
3. **Implementation brief (`engine/src/core/implementation-brief.ts`):**
   - Pass typed `hasInvariantOwnership: boolean` to `executableModelsSection` (`type-design-analyzer-5`)
   - Derive `retryContextSection` explanations from typed `(task, dispatch)` and make `ATTESTATION_EXPLANATION` standalone (`type-design-analyzer-6`, `architecture-tech-lead-4`)
   - Remove dead `NO_OPERATOR_NOTE` export and format notes directly (`code-simplifier-1`, `comment-analyzer-2`)
   - Fix `NO_DEFERRED_ADVISORIES` JSDoc (`comment-analyzer-1`)
4. **Shell collector (`engine/src/orchestration/brief-code-context.ts`):**
   - Use `ENGINE_DEFAULT_TEST_FILES` via `testFileClassOf` instead of `DEFAULT_TEST_PATTERN` (`code-reviewer-2`)
   - Use `resolveBaseDirectory` + `readRepositoryLeafNoFollow` to prevent symlink escapes (`code-reviewer-4`)
   - Two-pass directory loading (all exact dirs before deduplicated parent subdirs) + barrel parent-dir stem fallback for `index.*` (`code-reviewer-5`, `architecture-tech-lead-3`)
   - Extract shared `listDirEntries` helper & drop unreachable `parent !== dir` guard (`code-simplifier-3/6`)
   - Fix module header and `candidateCallerPaths` JSDoc (`comment-analyzer-3/4`)
5. **Test coverage (`engine/tests/core/brief-code-context.test.ts` & existing brief tests):**
   - Multi-file task & test-file exclusion tests, parent-layer subdir + hidden/node_modules + false-positive git-grep tests, manifest vs default test classification tests, retried distill + attestation explanation tests, `AuthoredDag` + plan-context-only `INV-N` tests, non-truncated exemplar test, default export signature test, dynamic backtick fence test, duplicate specifier merge test, barrel index caller test (`pr-test-analyzer-1..6`).
