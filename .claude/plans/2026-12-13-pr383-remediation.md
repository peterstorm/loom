# PR #383 remediation: one stdin-run type, a minted code body, the piece model behind its own seam

- **Branch:** `fix/378-315-guard-parsed-targets` (worktree `loom-guard-parsed-targets`), at 684290e5
- **Scope:** explicit `--files`, 15 files vs origin/main. `engine/tests/fixtures/guard-differential/golden.json` exceeds
  the 240,000-unit read budget on its own and is **not covered by this review**. Its moves were reviewed by hand during
  implementation and again after the rebase onto #384 (the same 67 commands move, in the same fields), and
  `guard-differential.test.ts` pins every recorded verdict exactly.
- **Review run:** `.claude/reviews/review-and-fix-runs/run.pr383-review-1` (result digest `d3fa7903…`)
- **Policy publication:** `.claude/reviews/review-and-fix-runs/run.pr383-policy-1` (disposition digest `2d73cb1a…`)

## Surviving criticals

None (0 surviving, 0 refuted). Defect-family accounting: `not-required`.

## Advisory dispositions (DECLARED)

| Finding | Decision | Fix or reason |
|---|---|---|
| pr-test-analyzer-1 | accepted | `shell-heredoc.test.ts` pins `bash -c 'python3' <<'EOF'` as code read by `python3`, and `bash -c 'sh'` and `bash -c 'python3; sh'` as shell. |
| pr-test-analyzer-2 | accepted | `shell-heredoc.test.ts` pins an unclosed substitution in an unquoted code body (the line is unparseable, the program is the text), a backtick substitution (its output is the opaque tag) and an escaped `\$(x)` (kept as written, no substitution). |
| pr-test-analyzer-3 | accepted | The soundness property now generates the delivery form (quoted and unquoted here-document, inline program, here-string, pipe) and the target (each protected root and a path inside it, each authority entry of a run, a pattern naming a root or reaching inside one). A mutant that stops `codeTouches` reading code is caught. |
| type-design-analyzer-1 | accepted | `HeredocCode` carries a brand only `codeBody` mints, and `codeBody` derives `program` and `substitutions` from the text and its quoting. A test or a new caller can no longer build a code body whose fields disagree. |
| type-design-analyzer-2 | accepted | One `StdinRun` type. `HeredocFeed` is derived from it by adding `reader` to the code variant. `ownStdinRun` returns a `StdinRun`, so the `StdinVerdict` string union is gone. `strongest` owns the shell > code > data order, and `commandsExecuteStdin` folds every run through it. |
| type-design-analyzer-3 | accepted | `wordTouches` takes `origin` as a required argument, and every caller names it. |
| comment-analyzer-1 | accepted | The false "skips one number" sentence is deleted from ADR-0147. |
| comment-analyzer-2 | accepted | ADR-0147 states lasting facts: "a fail-open", "previously parsed as shell", and the golden counts labelled "at acceptance". |
| comment-analyzer-3 | accepted | The `pathPieces` doc says that a text arising as both a globbed and an embedded piece stays globbed. A test in `shell-path-pieces.test.ts` pins this. |
| architecture-tech-lead-1 | accepted (in part) | The pure piece model (`PieceExpansion`, `PathPiece`, `WordOrigin`, `wordPieces`, `codeTokens`) moves to `core/shell-path-pieces.ts` with its own example and property tests. `candidateTouches` and `wordTouches` stay, because they read the guard's `PathScope`, bound spellings and roots. `ASSIGNMENT_WORD` is now exported once, from `shell-command-head.ts`. |
| architecture-tech-lead-2 | accepted | Same change as type-design-analyzer-2. |
| architecture-tech-lead-3 | dismissed | Each guard reads a body with one field access, and the two readings differ on purpose, as ADR-0147 records. A shared projection would pass `body.text` through unchanged, which fails the deletion test. `guard-differential.test.ts` pins both guards' verdicts. |
| code-simplifier-1 | accepted | A body is scanned for substitutions only in the code and data arms (`liveSubstitutions`). A shell body is judged whole and never scanned. |
| code-simplifier-2 | accepted | Same change as type-design-analyzer-2. |

## Refuted findings

None.

## Docs

- ADR-0147: the wording fixes above, and the new homes of `PieceExpansion`, `StdinRun`, `strongest`, `HeredocCode` and `codeBody`.
- `docs/feature-guard-map.md`: a `shell-path-pieces.ts` row and derived counts (721 src files, 1119 TS test files /
  ~306.2k lines, 968 executed, 944 under `engine/tests/`, core 392). The core list says `shell-* (13 modules)`, which
  corrects the stale 9.
- `docs/architecture.md`: `shell-path-pieces.ts` is listed in the shell grammar.

## Validation

- `bun scripts/typecheck.ts` and `npm run lint` (2363 files) are clean.
- `npx vitest run` passes on `shell-heredoc`, `shell-path-pieces`, `subagent-authority-code.property`,
  `subagent-authority`, `guard-differential` (no recorded verdict moves: the refactor preserves behaviour),
  `shell-match-views`, `guard-state-file-walkers`, `shell-directory-moves-agreement.property` and
  `tests/docs/facts.test.ts`: 896 tests.
- The full `npm run test:unit`.
- The remediation run's own checks.
