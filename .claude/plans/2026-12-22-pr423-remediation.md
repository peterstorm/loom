# PR #423 remediation, Fix Round 1

- Branch: `feat/420-remediation-requires-gate`
- Scope: the PR diff against `origin/main` at `b885cc1f` (33 files, review kind `all`)
- Review Run Directory: `.claude/reviews/review-and-fix-runs/run.s2-r1-review`
  (result digest `105f7a5ad9a76acde79716eaebbf3d11b187d462a376eecb67ac4c3be3f3e78d`)
- Policy publication: `.claude/reviews/review-and-fix-runs/run.s2-r1-policy`, run `run.s2-r1-policy`,
  dispositionDigest `04a521ba3bd8e04ec9a630aded3ce641b2d4686d59d8a297bcf29681cb647855`
- Fix Round: first on this branch (triage on merit). The next round names this policy publication in `round.previous`.

## Criticals

1 surviving, 0 refuted.  All statements here are DECLARED;
the engine observes only the check `project:facade-smoke-repair`.

### `group.start-callers`

- Findings, all repaired: `pr-test-analyzer-1`
- Root cause: start remediation began to require a Change Gate receipt, and the façade smoke, which starts two remediations through the CLI, was not changed with it. Local smoke stops earlier, at the Pi step, which hid it.
- Invariant: Every caller that starts a remediation through the CLI runs the Change Gate over the same bytes first, and a start without its receipt is refused.
- Historical RED: The façade smoke fails on the reviewed commit b885cc1f: the ubuntu smoke slice of its CI run refused the start for want of a receipt.
- Siblings:
  - `scripts/smoke-orchestration-facades.ts`: repaired. Both starts, clean and critical, now run the gate first, in receipts of their own; the clean one also checks the refusal without a receipt.

## Advisory dispositions (DECLARED)

| Finding | Decision | Reason |
| --- | --- | --- |
| code-reviewer-1 | accepted | Sound: the newest receipt now answers whatever mode it ran in, and a repair needs that newest one to be a --fix run. |
| code-reviewer-2 | dismissed | The cost is real, but an affectedRunner is an opaque command: nothing declares whether it resolves related tests or runs exactly its files, so the gate cannot tell when the wide run adds nothing. The extra run costs time and never changes a verdict to a pass. |
| code-reviewer-3 | accepted | Sound: stderr now goes to its own file and appears only in the refusal. |
| silent-failure-hunter-1 | accepted | Sound: the newest receipt now answers whatever mode it ran in, and a repair needs that newest one to be a --fix run. |
| silent-failure-hunter-2 | accepted | Sound: when neither run answers, the failure now names both. |
| pr-test-analyzer-2 | accepted | Sound gap. A test records the mode a critical repair asks the gate for. |
| pr-test-analyzer-3 | accepted | Sound gap. A test logs which files each run gets and checks the per-run limit the gate passes. |
| pr-test-analyzer-4 | accepted | Sound gap. A CLI test takes an exception from the start input to the registration. |
| type-design-analyzer-1 | accepted | Sound: the newest receipt now answers whatever mode it ran in, and a repair needs that newest one to be a --fix run. |
| type-design-analyzer-2 | accepted | Sound: the core now decides an unchanged tree. A repair owes a proof it cannot have there, and an exception names a step nobody ran; both are refused. |
| type-design-analyzer-3 | accepted | Sound: creating and rereading a registration with selected checks now both refuse evidence that was not a --fix receipt. |
| type-design-analyzer-4 | accepted | Sound: the constructor now takes a tagged gate, `judged` with evidence or `predates-gate`. |
| type-design-analyzer-5 | accepted | Sound: one CHANGE_GATE_STEPS tuple now gives the type, the enum and the bound. |
| comment-analyzer-1 | accepted | Sound: the ADR now says when the fix proof is not owed. |
| comment-analyzer-2 | accepted | Sound: the newest receipt now answers whatever mode it ran in, and a repair needs that newest one to be a --fix run. The sentence is true as written. |
| comment-analyzer-3 | accepted | Sound: the header now matches the rule. |
| comment-analyzer-4 | accepted | Sound: the runbook and the review guide now say a passed or not-owed step cannot be excepted. |
| comment-analyzer-5 | accepted | Sound: the comment now gives the budget as the reason for the cap. |
| comment-analyzer-6 | accepted | Sound: the ADR now names the exception as the other way out. |
| architecture-tech-lead-1 | accepted | Sound: the newest receipt now answers whatever mode it ran in, and a repair needs that newest one to be a --fix run. |
| architecture-tech-lead-2 | accepted | Sound: the core now decides an unchanged tree. A repair owes a proof it cannot have there, and an exception names a step nobody ran; both are refused. |
| architecture-tech-lead-3 | accepted | Sound: the constructor now takes a tagged gate, `judged` with evidence or `predates-gate`. |
| architecture-tech-lead-4 | accepted | Sound: the receipt type now compiles only while the schema reads everything the gate writes. |
| code-simplifier-1 | accepted | Sound: one hasOwnField replaces the unused descriptor and both guards. |
| code-simplifier-2 | accepted | Sound: the evidence now uses the receipt's own field schemas, in the same key order. |
| code-simplifier-3 | accepted | Sound: one CHANGE_GATE_STEPS tuple now gives the type, the enum and the bound. |
| code-simplifier-4 | accepted | Sound: the pass-through is gone. |
| code-simplifier-5 | accepted | Sound: one result and one check remain. |
| code-simplifier-6 | accepted | Sound: the helper now takes the command it runs. |
| code-simplifier-7 | accepted | Sound: the type is local again. |

## Validation

- `cd engine && npm run typecheck && npm run lint`
- `helper change-check --base HEAD --fix`
- the three unit slices: `LOOM_VERIFY_SLICE=unit:N/3 npm run verify`
- Mutation of the changed lines, per module against that module's own suites: the gate's own mutation step ran out of its 30 minutes, because each mutant ran every changed suite, the CLI ones included. All selected mutants (at most 8 per module) are killed but three: an unclosed file descriptor in `askTsc`; `hasOwnField` answering true for a hostile proxy, which the record read then refuses with the same words; and the refusal of a changed-tests command whose wider form was accepted, which no input reaches.
- `bun tests/facade-smoke-junit.ts .loom/completion-reports/facade-smoke-repair.xml`
