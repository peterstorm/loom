# Remediation Plan — `#624` Pi Child Stop-Check Receipt

- **Review Run**: `.claude/reviews/review-and-fix-runs/run.20270102T175700Z.624`
- **Policy Run**: `.claude/reviews/review-and-fix-runs/run.policy.20270102T181000Z.624`
- **Surviving Criticals**: 0
- **Refuted Criticals**: 0
- **Advisories**: 31 total — 30 accepted, 1 deferred (`type-design-analyzer-2`)

## Accepted Advisories (30)

1. **Receipt totality, branded MAC & pure parsing** (`code-reviewer-1`, `type-design-analyzer-1`, `comment-analyzer-3`, `architecture-tech-lead-3`, `code-simplifier-1`, `code-simplifier-2`, `code-simplifier-3`, `code-simplifier-4`):
   - Brand `ReceiptMac` in `pi/child-stop-record.ts`; reuse `isSha256Hex` and `artifactDigestOfBytes` from `engine/src/core/digest.ts`; guard `!isSha256Hex(receipt.mac)` before `timingSafeEqual`; flatten `parseChildStop` without nested ternaries; export `parseChildStop` for pure parser unit tests.
2. **Shared receipt-expectation seam & clean shell ports** (`architecture-tech-lead-1`, `architecture-tech-lead-2`, `type-design-analyzer-3`, `type-design-analyzer-4`, `code-simplifier-5`, `code-simplifier-6`, `silent-failure-hunter-1`, `silent-failure-hunter-2`, `silent-failure-hunter-3`):
   - Consolidate workspace/manifest/ledger expectation observation into one `observeChildStopReceiptExpectation` seam in `pi/child-stop-record.ts`.
   - Embed `key`, `attempt`, and `observeDigest` in `ReceiptSnapshot` in `pi/child-hold.ts` (deleting unreachable guards) and report pre/post-check receipt omission reasons via `ports.note`.
   - Type `ImplementationStopCheckSettlement.codeRoot` as `ResolvedBaseDirectory`, split `ReceiptReuseCheck` into `reused | rejected | absent` (including `childStop.kind === "unreadable"`), keep `checkChildStopReceipt` side-effect-free, and inject an optional rejection-log sink on `ImplementationStopCheckSettlement`.
3. **Documentation & ADR alignment** (`comment-analyzer-1`, `comment-analyzer-2`, `comment-analyzer-4`, `comment-analyzer-5`, `comment-analyzer-6`, `comment-analyzer-7`, `architecture-tech-lead-4`, `code-simplifier-7`):
   - Update stale comments in `pi/child-hold.ts`, `pi/subagent-stop.ts`, and `pi/child-stop-record.ts`; clarify `docs/verification.md` (five stop checks skipped, phase children separated, held-without-recheck wording); amend `docs/adr/ADR-0216-a-pi-child-is-held-open-by-the-same-stop-checks.md` with the receipt-reuse contract and grant-token trust boundary.
4. **Expanded test coverage** (`pr-test-analyzer-1`, `pr-test-analyzer-2`, `pr-test-analyzer-3`, `pr-test-analyzer-4`, `pr-test-analyzer-5`):
   - Add matched-expectation field-tampering MAC tests, malformed/uppercase MAC tests without throwing, `observeDigest` argument assertions, parent-seam `manifestDigest`/`taskId`/`attempt` mismatch tests, and end-to-end reused pass-line + hold-count assertions in `child-hold-session.test.ts`.

## Deferred Advisories (1)

- `type-design-analyzer-2`: Making `stopReceiptKey` required on `{ kind: "active" }` of `ActiveChildWriteGrant` would churn 7 unrelated test files outside `#624` (`evidence-minting.matrix.test.ts`, `write-order-feedback.test.ts`, `evidence-recorder.test.ts`, `problem-report-settlement.test.ts`, `session-shutdown.test.ts`, `child-write-grant.test.ts`, `child-hold.test.ts`), while `activatePiChildWriteGrant` already always populates `stopReceiptKey` in production.
