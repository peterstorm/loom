# ADR-0127: A test run is evidence only for the bytes it ran over

## Status
Accepted (2026-12-05). Amends ADR-0085 (an attesting attempt's Bash calls are held too) and ADR-0124 (an I6 red
must show the implementation bytes before the attempt's implementation). Closes loom#323.

## Context
An attestation child's Edit and Write calls were refused, as ADR-0085 intends. It then used Bash instead. It copied
its scope files away, deleted or reverted them, ran `helper run-tests` and got a red. It restored the files
`cmp`-identical and ran `helper run-tests` again, which was green. Both runs were recorded as engine evidence. No
drift was left behind, because the bytes at stop matched the attempt baseline. No write was recorded, because a
Bash copy is not a FileWrite. The child believed the retry text ("address every failure kind") required a fresh red.
Attestation waives `new_tests`, so no red was owed.

Three gaps let this through:

1. the attesting write guard covered only the file tools;
2. a TestRun said what the runner reported, but not which bytes it ran over;
3. nothing told an attesting Agent that it owes no red.

A guarantee must not depend on the model behaving. The guard is fast feedback; the authority has to be the evidence.

## Options Considered
1. **A new Bash classifier for scope writes.** Rejected: the subagent authority guard (ADR-0067) already decides
   which paths a shell command may write, move, delete or restore. A second classifier would drift from it.
2. **Guard only.** Rejected: no shell guard sees every write (an interpreter, a script, `git stash`). A run over
   staged bytes would still count.
3. **Bind every run to the bytes it ran over, judge that at settlement, and add the guard as feedback (chosen).**

## Decision
**Each engine test run records the scope bytes it ran over. An attesting attempt counts only a run over its whole
attempt baseline, and an I6 red counts only over pre-implementation bytes.**

- **Run Scope** (`core/run-scope.ts`). `helper run-tests` captures, under the runner lock, the bytes of every live
  attempt's baseline artifacts (`liveAttemptScope`). It captures once just before the runner starts and once just
  after it exits. The result goes on the receipt (schema 3) and is copied onto the ledger TestRun. It is one of:
  - `steady{artifacts}`: both snapshots agree;
  - `moved{artifacts, held}`: the named artifacts changed while the runner ran, and `held` lists every other
    artifact with its bytes;
  - `unobserved{reason}`: the snapshot could not be taken, or the receipt is older than schema 3.

  A run shows an artifact's bytes only if the artifact held still: from a steady scope, or from a moved scope's
  `held`. So a parallel sibling that writes its own file during this run voids nothing of this Task's. An
  `unobserved` scope shows nothing. A malformed schema 3 scope refuses the whole receipt.

  The ledger TestRun carries the scope inside the Guarded Skill Machine's Node-free closure. So
  `core/run-scope.ts` holds only the fact, its wire form and what it shows, and imports only Node-free leaves:
  `core/artifact-snapshot.ts`, `core/review-path.ts` and `core/parse-result.ts`. Their old homes re-export them.
  Building a scope from the two captures (`runScopeOf`) and every judgment over it live in
  `core/attempt-bytes.ts`.
- **Attestation** (`TestEvidencePolicy`). The engine-run policy carries `AttemptBytes`, which is `attesting`,
  `implementing` or `unbound`. `admitsTestRun` adds `runCountsForAttempt`: an attesting attempt admits only a
  run that shows every artifact of its attempt baseline at its baseline bytes. An attesting Task with no attempt baseline admits
  nothing (fail closed). After a run over other bytes, `helper run-tests` writes a stderr notice naming the attesting
  Task and its changed files.
- **I6 red** (`red-then-green.ts`). A red-looking run counts as I6's red only if its scope shows each implementation
  file at its attempt-baseline bytes or its proof-baseline bytes. The proof baseline is the state the I6 repair
  restores. A red over changed bytes is dropped as untrusted, so the gap reads `red-missing` with `untrustedOnly`.
  Greens are not bound: the stop check and the Wave Gate re-run the tests over the settled bytes.
- **The Bash guard** (`attestedBashRefusal` in `core/attestation-writes.ts`). For an attesting caller,
  `decideSubagentAuthority` runs a second time with the attempt's scope as its only protected paths, in every
  spelling. The scope is the declared files, the files modified earlier and the attempt-baseline artifacts. The
  second pass has no run directories. Whatever that pass refuses is refused, naming the Task. That covers a write, a
  move, a deletion, a copy over or away, a `git checkout`/`restore`, a redirect, and a command on a directory above a
  scope file. The one exempt command is the recorder's own minting form, the sole bare `helper run-tests`
  (`isEngineTestRunCommand`). Write mode is read exactly as the edit guard reads it:
  - Claude Code: `claudeHookCallerWriteMode` in the `guard-subagent-authority` hook, after the authority pass;
  - Pi: the child's write grant, in `piAttestedBashDecision` after `bash-authority`.

  An unobservable mode or an unresolvable project root refuses the command (fail closed). An implementing or unbound
  caller is untouched.
- **The text.** The brief's Verification Policy states, for an attesting Task: no red is owed; earlier failure kinds
  are not this attempt's to satisfy; the files stay byte for byte as they were, never moved or restored even for a
  moment; and runs over other bytes are refused as evidence. The template's retry paragraph exempts the attestation
  appendix. The attestation refusals say the same. The I6 brief section states the red's byte binding.

## Consequences
- The #323 sequence fails twice. The guard refuses its first `cp`. A Bash path the guard cannot see still produces
  runs that settlement refuses, and the stop's drift check catches anything left changed.
- Other modes:
  - Reviewer and read-only children hold no implementation binding, and their runs are not Proof evidence.
  - An implementing attempt's reds had the same hole: a red staged by breaking the implementation for one run and
    then putting it back. The red binding now closes it. A red over the baseline bytes still counts, including the
    I6 repair's restore.
  - The greens of an implementing attempt, a distill pass or a tests-only reopening are not bound. A green staged
    over bytes that were then changed back is caught when the Wave Gate re-runs the suite over the settled bytes,
    not at the attempt's stop.
  - An agent-command graph (`test_evidence` absent) records no Run Scope. It stays on its own trust model until it
    adopts engine runs (`adopt-engine-run-tests`).
- Residual gaps, all stated:
  - A change made and reverted while the runner runs is invisible to before/after snapshots. The guard and the
    sole-invocation minting rule narrow this, but do not close it.
  - A write through an interpreter or a script is not refused by the guard. Its run is still refused if it staged
    bytes.
  - A same-Wave sibling that edits a shared implementation file before a Task's red makes that red non-qualifying.
    The Task then shows red again.
- Every engine run reads its live attempts' scope bytes twice, which costs one hash per scope file per snapshot.
- A schema 1 or 2 receipt still parses, as `unobserved`. Such a run cannot satisfy an attesting attempt or an I6
  red.
