# PR #313 remediation (loom#258 slice 5, protocol text)

- Branch: `feat/258-slice-5-protocol-text`, reviewed at head 54fecf19.
- Review run `rf-313-1`: 0 criticals, 10 advisories. Two slots were retried once for read coverage, and both retries were admitted.
- Policy `rf-313-1-policy`: all 10 advisories accepted.
- No surviving criticals and no refuted criticals. Defect family: not-required.

## Advisory dispositions (DECLARED; all accepted)

| Advisory | Change |
|---|---|
| code-reviewer-1 | Step 4 of review-pr.md now states the full-text retry exception (Wave spec-check, security verifier) and that request ids are opaque. |
| architecture-tech-lead-2 | review-pr.md step 4 is the one statement of the rule. The other protocol docs link to it and add only their own exception. The test checks that each link resolves; it no longer checks reworded prose. |
| silent-failure-hunter-1, pr-test-analyzer-1 | A negation exempts a copy instruction only when it governs the copy verb. Four mixed-sentence cases are now flagged. The two fixed phrases are flagged in any context. The detector's remaining limit is documented. |
| architecture-tech-lead-1 | The Pi example uses a real wave-form id and links to the governed example. Every concrete marker in a governed doc must parse with `parseReviewRequestMarker`. |
| comment-analyzer-1, architecture-tech-lead-3, code-simplifier-1 | The plan's Status line and §9 now record the landed slices 1d–5, and §4 has an "as landed" note (ADR-0119 amended, the example in review-pr.md, inv-12 shipped in slice 2). |
| code-simplifier-2 | The roster is named once, as `SPAWN_PROTOCOL_DOCS`. engine-internals, feature-guard-map and ADR-0119 point to it. |
| code-simplifier-3 | SKILL.md is rewrapped, and the sentence about capturing reviewer bytes is its own paragraph. |

## Support paths (outside the frozen scope)

- `.claude/plans/2026-12-03-pr313-remediation.md`

## Validation (operator runs)

- Typecheck clean, lint clean.
- Docs and linter suites: 2417/2417.
- Full suite: 23737 passed, 2 skipped.
- Smoke: passed.
