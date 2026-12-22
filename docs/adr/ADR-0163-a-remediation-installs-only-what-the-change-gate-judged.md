# ADR-0163: A remediation installs only what the Change Gate judged

## Status
Accepted (2026-12-22). Second slice of loom#420. Amends ADR-0162. Amended by ADR-0165, which asks only the
quick changed tests first.

## Context
A Fix Round with no surviving critical registered `defectFamily: not-required`, so the engine ran no check on the fix.
The skill told the agent to run typecheck and tests, and nothing recorded whether it did, or over which bytes. The
review of loom#421 shows the price of that gap: three ways for a check to pass without an answer, found by reviewers.

## Options Considered
1. **Run the gate inside `start remediation`.** Nothing to forget. But a run takes from seconds to over 30 minutes, and
   `start` is one tool call that a harness ends after 10. A killed start leaves the operator with nothing to resume.
2. **Take the agent's word in the start input.** What the skill did before, written down.
3. **Require the receipt, matched by bytes.** Chosen. The gate runs on its own, in the background if it must. `start`
   computes the digest of the working tree again and looks for a receipt with that digest.

## Decision
`start remediation` refuses, before it creates a Run Directory, unless a receipt covers exactly what differs from HEAD.

- **The base is HEAD.** The gate judges the round's own fix, not the whole branch: `helper change-check --base HEAD`.
- **A repaired critical owes a `--fix` run.** When the run selects repair checks, only a `--fix` receipt counts: a changed
  test must fail once the repair is taken back. The Historical RED in the accounting stays a declaration; this is
  observed. The proof is not owed, and the step says so, when the repair changes no implementation source or the project
  declares no `affectedRunner`. A repair already committed leaves nothing to judge, and the start is refused.
- **The newest receipt answers, whatever it asked for.** An older pass does not outvote a later failure over the same
  bytes. When the newest run was not asked for a proof the remediation owes, the gate runs again with `--fix`. A receipt
  that cannot be read refuses the start, since it may be the newest.
- **Exceptions are declared by step.** `changeGateExceptions: [{step, reason}]` in the start input covers a step that
  was undecided, and a failed `mutation` or `fix-proof`: an equivalent mutant cannot be killed, and some repairs have no
  test that fails without them. A failed lint, typecheck or affected test has no exception. Neither has a step that
  passed or was not owed: that exception would be a false statement in the record.
- **The answer is registered.** The registration keeps the receipt's digest, base, mode and start time with the
  exceptions, and its digest covers them. A run registered before this decision has no such field and resumes as before.
- **The change's own tests judge a mutant first.** ADR-0162 left a file that most tests import undecided, because its
  affected tests outlast the 60 s limit of one mutant run. The gate now runs the changed tests against each mutant, and
  only the mutants they let live meet the affected run. One run may take 5 minutes there,
  not 60 s. The Task mutation check keeps its single run and its 60 s: its whole budget
  is 8 minutes, and a survivor costs two.

## Consequences
- A Fix Round cannot install bytes that no check judged. An edit after the gate ran, a new file included, needs a new run.
- A project whose tree does not compile, or whose tests already fail, cannot install a remediation until that is fixed.
- The receipt is a file its author could forge. This stops a check from being forgotten, not an agent set on evading it.
- A mutant that survives the changed tests in such a file is still undecided. The way out is a changed test that
  kills it, or a declared `mutation` exception.
- Pull requests are the next slice of loom#420 (ADR-0165).
