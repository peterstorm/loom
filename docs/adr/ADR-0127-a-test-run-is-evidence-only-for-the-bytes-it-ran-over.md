# ADR-0127: A test run is evidence only for the bytes it ran over

## Status
Accepted (2026-12-05). Amends ADR-0085 (an attesting attempt's Bash calls are held too) and ADR-0124 (an I6 red
must show the implementation bytes before the attempt's implementation). Closes loom#323.

Amended by [ADR-0154](ADR-0154-the-first-implementation-write-is-witnessed-by-the-bytes-too.md) (2026-12-17). An
implementing attempt's Run Scope also witnesses the first implementation write: a run that shows an implementation
file at bytes no pre-implementation baseline holds ran after that write.

Amended by [ADR-0158](ADR-0158-the-i6-repair-returns-a-file-only-to-bytes-its-proof-baseline-records.md) (2026-12-21). The I6 repair returns an implementation file only to the bytes its proof
baseline records: it restores a file from the start commit only when that commit holds exactly those bytes, deletes
one only when the proof baseline records it absent, and leaves every other file alone for a red shown by a new test.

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

- **The attempt's scope** (`attemptScope` in `core/attempt-bytes.ts`): a Task's declared files, the files its
  earlier attempts modified and every artifact its attempt baseline captured, each once. It is the one definition
  both the Bash guard (which holds those bytes still) and the Run Scope capture (which observes them) read, so
  neither can protect a byte the other does not judge.
- **Run Scope** (`core/run-scope.ts`). `helper run-tests` captures, while it holds the runner lock, the bytes of
  every live attempt's scope (`liveAttemptScope`: the `attemptScope` of each Task with an attempt baseline). It
  captures once just before the runner starts and once just after it exits. The result goes on the receipt
  (schema 3) and is copied onto the ledger TestRun's `engine-run` origin, the only origin that can carry one. It is
  one of:
  - `steady{artifacts}`: both snapshots agree;
  - `moved{artifacts, held}`: the named artifacts changed while the runner ran, and `held` lists every other
    artifact with its bytes;
  - `unobserved{reason}`: a snapshot could not be taken (either one; the first failure is named), the receipt is
    older than schema 3, or the ledger line was recorded before Run Scopes or carries a scope its parse refused.

  A run shows an artifact's bytes only if the artifact held still: from a steady scope, or from a moved scope's
  `held`. So a parallel sibling that writes its own file during this run voids nothing of this Task's. An
  `unobserved` scope shows nothing. A malformed schema 3 scope refuses the whole receipt.

  `RunScope` is a branded type: only its constructors mint one (`runScopeOf` over the two captures, `unobserved`,
  and the strict decode of the receipt and the ledger), so a scope with a repeated artifact, or a `moved` scope
  whose `held` names a moved artifact, cannot be built. The minted value is its own wire form.

  The ledger TestRun carries the scope inside the Guarded Skill Machine's Node-free closure. So
  `core/run-scope.ts` holds only the fact, its constructors, its wire form and what it shows, and imports no Node
  module; the snapshot, path and parse-result rules it shares with the Review Packet live in the leaves
  `artifact-snapshot.ts`, `review-path.ts` and `parse-result.ts`. Their old homes re-export them. Every judgment
  over a scope lives in `core/attempt-bytes.ts`.
- **Attestation** (`TestEvidencePolicy`). The engine-run policy carries `AttemptBytes`, one variant per role and
  binding: `attesting`, `attesting-unbound`, `implementing` (with its proof baseline as read: recorded, absent or
  malformed with why) and `implementing-unbound`. `admitsTestRun` adds `runCountsForAttempt`: an attesting attempt
  admits only a run that shows every artifact of its attempt baseline at its baseline bytes. An attesting Task
  with no readable attempt baseline admits nothing (fail closed).
- **What the run says at once** (`helper run-tests`, on stderr, before the Agent reports): a scope it could not
  observe, with the stored reason, naming the attesting Tasks the run is no evidence for and that it cannot be any
  implementing Task's I6 red; each attesting Task whose baseline artifacts the run does not show, naming them;
  each attesting Task whose attempt baseline cannot be read; and each implementing Task whose attempt or proof
  baseline cannot be read, with what that does to its I6 red. A notice never names an empty list of files.
- **I6 red** (`red-then-green.ts`). The epoch fold keeps every red as a fact. The byte binding is the qualifying
  red's alone: the first red before the first implementation write whose scope shows each implementation file at
  its attempt-baseline bytes or its proof-baseline bytes. The proof baseline is the state the I6 repair restores.
  A red before the write over other bytes is never that red, and marks the epoch as holding an untrusted run, so
  with no bound red the gap reads `red-missing` with `untrustedOnly`. A red after the first implementation write is
  never the qualifying red either, so it is not bound: it surfaces as `laterRed`, and the gap stays
  `red-after-first-implementation-write`, the order fault ADR-0124's feedback names. Greens are not bound: the stop
  check and the Wave Gate re-run the tests over the settled bytes.
- **The Bash guard** (`attestedBashRefusal` in `core/attestation-writes.ts`). An attesting attempt's write mode
  carries its scope (`attestedScopeOf`, which is `attemptScope`) as `held` paths, never empty, or as `empty`, its
  own state. The shell places a held scope under the TaskGraph's absolute project root, in every spelling
  (`placeAttestedScope`, which mints the branded `AbsoluteScopePath`). The command is then judged by the subagent
  authority guard's own protected-path entry point, `decideProtectedPathWrite(command, context, paths)`: the same
  shell classifier with those paths as its only protected paths and no audit run, answering the offending segment
  and, where its rule names one, the path. It fails closed: any refusal the guard reaches in that context counts.
  That covers a write, a move, a deletion, a copy over or away, a `git checkout`/`restore`, a redirect, and a
  command on a directory above a scope file. Attestation reads that answer, never the guard's rule names. The one
  exempt command is the recorder's own minting form, the sole bare `helper run-tests` (`isEngineTestRunCommand`),
  parsed into the command's kind before the decision. An `empty` scope has no bytes to judge a command against, so
  every other command is refused, saying the attesting Task holds no file. The caller's attempt is read exactly as
  the edit guard reads it:
  - Claude Code: `claudeHookCallerAttempt` in the `guard-subagent-authority` hook, after the authority pass. A
    rostered implementation caller whose binding is still pending (retriable) or refused (final) is `unbound`, and
    its commands are refused as its writes are;
  - Pi: the child's write grant, in `piAttemptBashDecision` after `bash-authority`. Pi binds authority at spawn,
    so a granted child is always bound, and one whose grant was rejected runs no command (ADR-0221).

  An unobservable mode, an unresolvable project root or a root that is not absolute refuses the command (fail
  closed). This scope rule leaves an implementing caller untouched, and one that is no rostered implementation Agent;
  the Git writes of every attempt are the rule of ADR-0221.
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
- A schema 1 or 2 receipt, and a ledger line recorded before Run Scopes, still parse, as `unobserved`. Such a run
  cannot satisfy an attesting attempt or an I6 red.
- An attesting Task that holds no file runs no Bash command but the engine test run. Such a Task has nothing to
  attest; the refusal sends it to the orchestrator instead of letting an unguarded attempt run.
- A Claude Code implementation subagent whose attempt binding is not yet bound runs no Bash command until it is,
  as it makes no edit until it is.
