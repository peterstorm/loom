# Remediation Plan — Issue #622 (`fix/622-java-linter-parser`)

**Source review run:** `run.20270102T125100Z.622` (`resultDigest: 806e01961dd177e523e41f0c43f4ee7c602a76de802c958a9a2df93e85bf8b52`)
**Disposition run:** `run.policy.20270102T134500Z.622`

## Surviving Critical Defect Families (9 findings -> 5 root-cause repairs)

1. **`group.java-io-package-list`** (`code-reviewer-1`, `code-simplifier-1`):
   Split `IO_IMPORTS` in `engine/src/linter/programmatic/no-io-in-pure-modules.ts` into `SCRIPT_IO_IMPORTS` and `JAVA_IO_IMPORTS` (keeping `IO_IMPORTS` as their combined export), and check only `JAVA_IO_IMPORTS` in `isJavaIoImport` (and `SCRIPT_IO_IMPORTS` in `scriptIoImportViolations`) so pure Java `net.*` / `util.*` packages are never falsely blocked.
2. **`group.claude-shim-extensions`** (`code-reviewer-2`, `silent-failure-hunter-1`, `comment-analyzer-1`, `architecture-tech-lead-2`):
   Export `isDiagnosticSource(path)` from `engine/src/core/type-diagnostics.ts`, update `hooks/scripts/type-diagnostics.sh` to forward `.rs` and `.java` edits alongside TypeScript sources, and pin exact parity in `engine/tests/handlers/post-tool-use/type-diagnostics-shim.test.ts`.
3. **`group.java-purity-first-call-setup`** (`architecture-tech-lead-1`):
   Declare `firstCallSetup: true` on `no-io-in-pure-modules` in `engine/src/linter/programmatic/index.ts`, update the pinned `firstCallSetup` assertion in `engine/tests/linter/programmatic/no-duplicate-block.test.ts`, and add a `lintFile(..., "immediate")` regression test for clean pure `.java` files.
4. **`group.maven-error-detail-regex`** (`pr-test-analyzer-1`, plus advisories `code-reviewer-3`, `silent-failure-hunter-3`, `code-simplifier-2`):
   Strip only `/^\[ERROR\] ?/` in `parseJavacOutput` (`engine/src/core/type-diagnostics.ts`) so `[ERROR]`-prefixed Maven detail lines (`symbol:`, `location:`, `required:`, `found:`, `reason:`) preserve leading indentation and attach to their diagnostic.
5. **`group.java-generic-constructor-name`** (`pr-test-analyzer-2`, plus advisory `code-reviewer-4`):
   Extract `constructorDeclaration` names from `rulesUnder(anchor, "simpleTypeName")[0]` in `engine/src/core/owner-verification/java-syntax.ts` so generic constructors (`public <T> Box(T value)`) report `Box` instead of `T`.

## Accepted Advisories (31 accepted, 3 deferred)

- **Cargo workspace root & executable check** (`code-reviewer-5`, `code-reviewer-6`, `silent-failure-hunter-4`): resolve enclosing `[workspace]` `Cargo.toml` in `locateCargoProject` and verify `statSync(path).isFile()` in `isExecutable`.
- **Adapter seam deepening & cleanup** (`type-design-analyzer-1`, `type-design-analyzer-2`, `architecture-tech-lead-4`, `architecture-tech-lead-5`, `code-simplifier-5`, `code-simplifier-6`, `code-simplifier-7`): narrow `DiagnosticProject` to runner metadata (`projectKey`, `projectDir`, `compilerLabel`), parameterize `CompilerDiagnosticAdapter<P>`, pass `cacheDir` and `env` in `DiagnosticRun`, forward `env` to `spawn`, make `runCheck` and `adapters` mutually exclusive in `TypeDiagnosticsOptions`, deduplicate Maven/Gradle lookup and `runDiagnosticProject`.
- **Pure parser & CST cleanup** (`type-design-analyzer-3`, `type-design-analyzer-5`, `code-simplifier-3`, `code-simplifier-4`, `code-simplifier-8`, `code-simplifier-9`): narrow `JavaImportLocation` to `{ line, specifier }`, share `rawImportOf`, use a discriminated union in `parseCargoErrorLine`, simplify `resolve(projectDir, rawFile)`.
- **Comments & docs** (`comment-analyzer-2`..`9`): update stale `tsc`/`tsconfig` and `bracketDepthSpans` comments and `docs/operations.md`.
- **Test coverage** (`pr-test-analyzer-3`..`6`): add structured Cargo property tests & boundary cases, handler PATH/wrapper/Groovy/crash tests, Java declaration/lambda forms, and Java purity ambient globals/prefix-boundary/fallback tests.
- **Deferred (3)**: `silent-failure-hunter-2` (error-tolerant fallback on incomplete Java edits), `type-design-analyzer-4` (preserving numeric TS `DiagnosticCode` backward compatibility), `architecture-tech-lead-3` (preserving ADR-0102's single `JAVA_GRAMMAR_SEAMS` file).

## Fix Review Round 1 (`run.fix1.20270102T161000Z.622`)

1. **`group.cargo-workspace-memory-key`** (`code-reviewer-1`, upheld 3/3):
   Key `locateCargoProject` on the checked member's `manifestPath` (matching `--manifest-path`) while keeping `projectDir` and `cwd` at `workspaceDir` so workspace-relative rustc spans resolve to `touchedFile` without sibling crates overwriting each other's diagnostic memory baseline. Regression test added in `engine/tests/handlers/type-diagnostics-adapters.test.ts`.
