# PR #327 remediation (loom#299 follow-up: an omitted issued prior is never admitted; ADR-0128)

- Branch `fix/299-omission-never-admitted`, reviewed at head 8fb44f87.
- The frozen diff was 317,620 units, over the 240k read budget, so the review ran as two partitions. Each partition is remediated in its own pass:
  - `rf-327-a` covered the 33 engine source and core test files. It found 0 criticals and 13 advisories; one slot was retried for read coverage and its retry was admitted. Policy `rf-327-a-policy` accepted every advisory.
  - `rf-327-b` covered the 29 integration test, fixture, docs, agent, wire-contract and script files. It found 0 criticals and 10 advisories; one slot was retried for read coverage and its retry was admitted. Policy `rf-327-b-policy` accepted every advisory.
- No critical survived and none was refuted, so no defect family is required.
- The first pass (`rf-327-a-rem`) installs the whole fix. Files in partition B's scope count as support paths in that pass. The second pass (`rf-327-b-rem`) records partition B's accounting against the same tree.

## Advisory dispositions (DECLARED; all accepted)

| Advisory | Change |
|---|---|
| a type-design-analyzer-1, a architecture-tech-lead-1 | The omission refusal is now the typed `PriorRosterOmission` (code `omitted-prior-findings`, `omitted: NonEmpty`), and admission matches on its code. `PRIOR_ROSTER_OMISSION` and `isPriorRosterOmission` are deleted. |
| a type-design-analyzer-2, a architecture-tech-lead-2 | The Task carries a versioned `review_prior_unassessed: NonEmpty<StoredPriorUnassessed>` field, cleared at every clear site and parsed at load. `runsRoot` is removed from the core. The restart command is rendered from the typed record at the edges: retries, `checkReviews` and status. |
| a type-design-analyzer-3, a architecture-tech-lead-3 | `ReviewerRequestProtocol` gains a `WaveRequestProtocolV5{descriptor, priorRoster}` variant. A v5 packet carries a typed `priorRoster` in its digest identity, and `packetBindsRoster` checks it. The schema read-back, the `[]` default and the overloads are gone, and standalone is typed V2. |
| a pr-test-analyzer-1..4 | New tests: v5 representability (`__proto__` and the byte bound); a mixed defect beside an omission; a roster that is not an object; skeleton unit tests; the gate-check `review_error` line and the restart line. |
| a code-simplifier-1..3 | `isRecord` reused; the ledger is bound in one pass; no mutable roster in `spawn-task`. |
| b code-reviewer-1 | The glossary and engine-internals now separate "a reviewer may answer in any order" from "the ledger is stored in issued order". |
| b silent-failure-hunter-1, b type-design-analyzer-1 | The `keyedPriorFindings` fixture throws on a repeated `finding_id`. |
| b pr-test-analyzer-1, b pr-test-analyzer-2 | Integration tests: a v5 unissued key is refused; a live v4 final-attempt omission blocks; the printed restart re-issues the slot under v5, with a skeleton that names the omitted ID. |
| b comment-analyzer-1, b code-simplifier-1 | `whitespaceOnlyArgumentsFor` uses one example map, and its comment is current. |
| b architecture-tech-lead-1 | Declined as unsound, with the reason in ADR-0128. Canonical-payload selection re-runs `admitIssuedEmissionArguments`, so a tool-edge-only refusal would be bypassed. A sound fix needs the roster in the emission binding identity, which is a separate emission wire change. |
| b architecture-tech-lead-2 | One `waveEnvelope` builder backed by a `PRIOR_ROSTER_ENCODERS` table. |
| b code-simplifier-2 | `priorIds` is bound once. |

## Validation (operator runs)

- Typecheck: clean.
- Lint: clean.
- Full suite: 24,145 passed, 2 skipped.
- Smoke: 23/23.
- Wire-contract stamp `--check`: clean.
