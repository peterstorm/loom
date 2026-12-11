# PR #356 review-and-fix — remediation plan (2026-12-10)

- **Branch:** `ci/windows-verify` (worktree `/home/peterstorm/dev/claude-plugins/loom-windows-ci`)
- **Reviewed scope (frozen):** `.github/workflows/ci.yml`, `engine/scripts/verify.ts`, `scripts/lint-project.ts`, `scripts/run-model-calibration.ts`, `engine/tests/verification-ci.test.ts`, `.claude/linter/rules/config.json`
- **Review Run Directory:** `.claude/reviews/review-and-fix-runs/pr356-review-2026-12-10` (state done; result digest `e2c61bd18be090e35731b52d53850a21375a848b07007d07c7af22277097e863`)
- **Policy publication:** `.claude/reviews/review-and-fix-runs/pr356-disposition-2026-12-10/artifacts/disposition.json`

## Surviving criticals

None. 0 emitted, 0 surviving, 0 refuted. `defectFamily: not-required` at remediation start.

## Advisory dispositions (all 9, published)

| ID | Decision | Reason (short) |
|----|----------|----------------|
| code-reviewer-1 | accepted | Authenticate the Windows clone/fetch with the runner token via the extraheader technique; removes the public-visibility precondition without persisting or leaking the token. |
| silent-failure-hunter-1 | deferred | The log-signature classifier is port work whose false-positive mode pollutes the signal it protects; revisit when refusal signatures stabilize. Mask already test-pinned to the windows condition. |
| pr-test-analyzer-1 | accepted | Pin the mask at job scope by indentation; step-scope demotion then fails the contract test. |
| pr-test-analyzer-2 | accepted | Pin the Verify step as unconditional (no `if:` in its block); otherwise a silenced measurement reads green. |
| type-design-analyzer-1 | accepted | Name the spawn-platform predicate in verify.ts. |
| type-design-analyzer-2 | dismissed | Two one-line stdlib calls; the code-simplifier rejected a shared helper as speculative structure and the scripts are self-contained by idiom. |
| type-design-analyzer-3 | accepted | Anchor the optional checkout `if:` to the exact introduced condition. |
| type-design-analyzer-4 | accepted | Name the cmd.exe re-parsing precondition (no spaces/metacharacters in the npm argv) in a comment. |
| architecture-tech-lead-1 | accepted | Pin ls-tree-before-sparse-checkout ordering and the `/**` anchor as executable assertions. |

## Accepted-advisory fixes (the only code this remediation touches)

1. `ci.yml` Windows checkout step: `env: GITHUB_TOKEN: ${{ github.token }}`; clone and fetch carry `-c http.https://github.com/.extraheader="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$GITHUB_TOKEN" | base64)"` — per-command config, nothing persisted, no token in URLs.
2. `engine/scripts/verify.ts`: named local `npmNeedsShell` + comment naming the cmd.exe re-parsing precondition.
3. `engine/tests/verification-ci.test.ts`: four new/tightened assertions — job-level mask indentation; Verify-step block pinned without `if:`; checkout `if:` literal `runner.os != 'Windows'`; the `/**`+ls-tree line immediately preceding the sparse-checkout line.

## Validation (mine, before remediation; the registered remediation re-runs its own)

```bash
cd engine
env -u PI_CODING_AGENT bun ../scripts/lint-project.ts          # expect: ✓ No violations found, exit 0
bun run typecheck                                              # expect: exit 0
env -u PI_CODING_AGENT bun run test:unit -- tests/verification-ci.test.ts   # expect: 4 passed
```

## Refuted-finding audit

None — the panel ran on zero criticals.

## Repair groups

None — no surviving criticals; advisories are fixed directly (no repair-group accounting required for advisories).
