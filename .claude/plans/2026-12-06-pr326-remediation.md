# PR #326 remediation (loom#323: attestation Bash writes and the Run Scope, ADR-0127)

- Branch: `fix/323-attestation-bash-writes`, reviewed at head eb9b54b6.
- Review run: `rf-326-1`. The scope is all 61 changed files.
- Findings: 0 criticals and 22 advisories. Two reviewer slots were retried once for read coverage; both retries were admitted.
- Policy: `rf-326-1-policy` accepts all 22 advisories. No critical survived and none was refuted, so the defect family is not required.

## Advisory dispositions (DECLARED; all accepted)

| Advisory | Change |
|---|---|
| code-reviewer-1, architecture-tech-lead-1 | `readEpoch` keeps every red as a fact. `redsOf` splits the reds at the first implementation write, and the byte binding applies only to the qualifying red. A red after the write surfaces again as `laterRed` (`red-after-first-implementation-write`), and a regression test pins this. |
| architecture-tech-lead-2 | A single pure `attemptScope(task)` serves both the guard and the Run Scope capture. A property test checks that the guard covers every baseline artifact. |
| architecture-tech-lead-3 | `decideProtectedPathWrite(command, context, paths)` is a narrow subagent-authority entry point. Attestation no longer passes paths through `protectedDirectories` or keys on rule names. |
| silent-failure-hunter-1, code-simplifier-4 | An unobserved scope prints its stored reason in its own notice. A "differ" notice can no longer print an empty list (the list is non-empty by type). |
| silent-failure-hunter-2 | `CallerAttempt = bound \| unbound`. A rostered implementation caller whose binding is pending or refused is blocked by the attesting Bash guard: retriable while pending, final once refused. |
| silent-failure-hunter-3, type-design-analyzer-2 | `AttestedScope = held{NonEmpty} \| empty`, with branded `AbsoluteScopePath`. The `AttestedBashCommand` ADT replaces the boolean. An empty scope now gets an explicit refusal. |
| type-design-analyzer-1 | `RunScope` is a branded union that only its constructors and the decoder can mint. |
| type-design-analyzer-3 | The scope lives on the `engine-run` origin variant. Old lines decode as `unobserved`. |
| type-design-analyzer-4 | `AttemptBytes` has four variants, and the reason for a malformed proof baseline is kept. |
| pr-test-analyzer-1/2/3 | Tests now cover the Pi `tool_call` handler wiring, the `attestedBashRefusal` branches, and `scopeOfCaptures` when a single capture fails. |
| comment-analyzer-1..4 | The four comments now say what the code does. |
| code-simplifier-1..3 | One `unobserved` constructor; `decodeRunScope` is returned directly; `LiveAttemptTask` is built from shared types. |

## Support paths (outside the frozen scope)

- `.claude/plans/2026-12-06-pr326-remediation.md`
- `engine/src/core/block-direct-edits.ts`
- `engine/src/core/red-then-green-types.ts`
- `engine/src/core/subagent-authority.ts`
- `engine/tests/core/subagent-authority.test.ts`
- `engine/tests/pi-extension-review-events.test.ts`

## Validation (run by the operator)

- Typecheck: clean.
- Lint: clean.
- Full suite: 24,230 passed, 2 skipped.
- Smoke: 23/23.
