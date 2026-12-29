# ADR-0197: A revised contract judges what completed Waves settled

## Status
Accepted (2026-12-26). Closes loom#393. Amends
[ADR-0057](ADR-0057-contract-revision-refreshes-only-untouched-skeletons.md): a refresh may reach an untouched skeleton
of a completed Task.
Amended by [ADR-0222](ADR-0222-a-contract-review-compares-the-types-with-the-plans-lifecycles.md): a revision of a
lifecycle's types owes a contract review.

## Context
A Contract Revision was refused as soon as one claimant of the contract sat in a completed Wave. That Wave had been
verified against the old bytes, so the refusal said to reopen it. `reopen-completed-wave` in turn refuses once a later
Wave has progressed. From then on no route led to the contract.

In a long run most design corrections are found after the first claimant's Wave closes. In the run that led to loom#393,
three of five revisions were refused from Wave 11 on. The corrections were deferred to after the run, or worked around
with extra types in files that are not frozen.

The refusal protected one thing: code judged by the old bytes must not count as judged by the new ones. The Wave Gate
already does half of that. A claimed acceptance test stays due at every later gate, so a gate after the revision runs the
tests of completed claimants against the new bytes. Conformance to the types file was the other half: it is judged when a
Task settles, and never again.

## Options Considered
1. **Judge the settled code again at the next gate, and repair it in the current Wave (chosen).**
   - Pros: a completed Wave stays closed, with its reviews and receipts. Only what the new bytes break is changed.
   - Cons: the repair is reviewed as part of another Wave than the one that wrote the code.
2. **Reopen every completed Wave with a claimant.**
   - Cons: it undoes the Waves after it too, for claimants the change may not touch.
3. **Return completed claimants to revalidation, in their own Waves.**
   - Cons: a Task is dispatched only in the current Wave, so its state would have no way forward.
4. **Reopen or add the failing Tasks automatically.**
   - Cons: which file is wrong, the settled code or the new test, is a judgement. ADR-0086 leaves an added Task to the
     operator.

## Decision
- **Admission.** While a Wave is open, a Contract Revision is admitted whichever Waves its claimants are in. Completed
  Tasks and Waves are left as they are. The outcome names the completed claimants. Once the last Wave has completed it is
  refused (`no-open-wave`): no gate would judge the new bytes, and no Task could repair what they break.
- **Acceptance tests.** Unchanged: the next gate runs every due test against the new bytes. When one fails, the refusal
  now also names each completed Task that claimed it, its Wave, and the command that changes each of its files.
- **Conformance.** While a contract is `revised`, the production files of each completed Task that owes it conformance are
  judged against its types file, by the rules a settlement uses: the Task claims the contract, or lists a file bound to
  it. The verdict is derived from the files as they are, never stored (`settled-claimants.ts`).
- **Where it holds.** `start wave-gate` refuses before it claims a run, and the completion suite refuses before it runs a
  check. `revise-contract` prints the same lines once the revision is recorded. A types file that does not read as one, or a
  file whose read fails, gives no verdict and refuses as well. A missing file is judged as a settlement judges it: its
  bound exports are deleted.
- **Repair.** Each line gives the command: `add-task --sealed-file` for sealed code, or the current Wave's own Task when
  it already lists the file. Nothing has to be marked as done: the hold ends when the file conforms. When the file is bound
  to the contract, the added Task's own settlement judges it too; for any other file the hold is the check.
- **Skeletons.** A revision refreshes an untouched skeleton, whoever holds it. In a completed Wave that is a file its
  Task never had to fill, and the conformance judge sees the refreshed bytes.

## Consequences
- A late correction to a contract costs the repair of what it breaks, and no more.
- A type change that no rule of the conformance judge covers, such as a new parameter of a function type, is found by
  the project's own type check and tests at the gate, as it is for the current Wave.
- Until the broken code is repaired, the project's tests may fail for every Task of the current Wave. Add the repairing
  Task before the others are dispatched.
- The revised frozen bytes are reviewed only through the current Wave's Tasks. When none of them claims the contract, no
  reviewer is given the new bytes. This gap existed before.
- Which completed claimants a revision judged is not recorded. It follows from the roster and the Wave history.
- A settled file that nothing binds and the engine cannot parse is not found to break the types, as at a settlement.
- A correction found after the last Wave is made in a new run. The last Wave cannot be reopened either.
- A TaskGraph written before this decision needs no change.
