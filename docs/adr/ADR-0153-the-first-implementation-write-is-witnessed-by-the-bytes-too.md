# ADR-0153: The first implementation write is witnessed by the bytes too

## Status
Accepted (2026-12-17). Closes loom#397.

- Amends [ADR-0127](ADR-0127-a-test-run-is-evidence-only-for-the-bytes-it-ran-over.md). A run's Run Scope does two
  things now: it decides whether the run shows the code before the implementation, and it can also witness that the
  implementation was written.
- Applies to the green-baseline judge of [ADR-0151](ADR-0151-a-refactor-reopening-owes-a-green-baseline-not-a-red.md)
  as well, through the shared epoch reading.

## Context
I6 (red, then the first implementation write, then green) and the refactor Green Baseline (green, then the first
implementation write) took that write from one source: the epoch's ledger `FileWrite` facts. A `FileWrite` is minted
in two cases: for an Edit/Write/MultiEdit tool call, and for a Bash redirect or `tee` target. Any other write leaves no
fact behind, so the judge never sees it: an interpreter script, `sed -i`, a formatter or a code generator.

The lookout.nvim v1 run (loom#397) hit this six times (T61, T69, T78, T79, T82 and T89), and each time it cost a
retry as `proof:red-then-green-unproven:implementation-write-missing`. In W13, T163 made its main change with an
`nvim -l` script. The engine reported the implementation as never written, so the agent had to rewrite the same
bytes through Edit before the write counted. The brief already says step 2 can be done "by a file tool or a shell
command", which the engine did not honour.

Under an `engine-run` graph the engine already observes the bytes. Every `helper run-tests` call snapshots each live
attempt's scope before and after the runner (ADR-0127). The scope includes the Task's declared files, so it covers
every implementation file.

## Options Considered
1. **Refuse Bash commands that write scope files during an attempt (a PreToolUse rule).**
   - Cons: the failure only comes sooner. A write that cannot be parsed from the command text, such as an
     interpreter's program or a generator, would still get through, or else every opaque command would be refused.
2. **Mint a `FileWrite` from a filesystem watcher.**
   - Cons: it adds a second recorder with its own races and platform gaps, to establish something the Run Scope
     already establishes.
3. **Read the write from the observed bytes (chosen).** If an admitted engine run's Run Scope shows an implementation
   file at bytes that no pre-implementation baseline holds, the write happened before that run.
   - Pros: no new I/O, and it is pure over facts the ledger already holds. It does not depend on how the write was
     made.
   - Cons: the witness falls at the next engine run, not at the moment of the write, so a write is placed no
     more precisely than the runs around it. An `agent-command` graph has no Run Scope, so it gets nothing from this.

## Decision
**An epoch's first implementation write is the earlier of two witnesses (`readImplementationEpoch`,
`engine/src/core/red-then-green.ts`):**

- **a ledger write:** a `FileWrite` at ledger index `i` to an implementation file. Runs from index `i + 1` onward
  come after it;
- **an observed write:** an engine run at index `i` that the graph's policy admits and whose Run Scope shows an
  implementation file at bytes that match neither the attempt baseline's entry nor the proof baseline's entry
  (`runShowsImplementationWrite` in `test-evidence-policy.ts`, which uses `implementationFileShownWritten` in
  `attempt-bytes.ts`). Runs from index `i` onward come after it, including the witnessing run.

The reading exposes the boundary as `ImplementationWrite.runsFrom`. Both judges ask the same predicate,
`precedesFirstImplementationWrite`, so the "before" and "after" rules are written in one place.

**The witness fails closed toward "no witness".** None of these shows a write: an unobserved scope, a file that moved
while the runner ran, an unbound attempt, a baseline with no entry for the file, a run another manifest or checkout
produced, or any run in an `agent-command` graph. The judge then has only the ledger facts, exactly as before.

**Over one observed file that every baseline records, "shows the pre-implementation bytes" and "shows a write" are
exact complements.** This is pinned by a property test. Their consequences:

- A red over rewritten implementation bytes no longer reads as an untrusted red before the write. It witnesses the
  write, so it is a red after the write: `red-after-first-implementation-write`, as it would be had the rewrite gone
  through Edit. `red-missing` with `untrustedOnly` still covers a red whose bytes were not observed.
- A green over rewritten bytes in a refactor scope comes after the write. A later green over restored bytes does not
  repair the order, the same way a ledger write that is later undone breaks it.

## Consequences
- An implementation made by any means, followed by an engine run, is credited. The agent no longer has to re-touch
  the file through Edit.
- The I6 retry's `git restore` to the Task's start commit still mints no write, because it returns the files to the
  proof baseline, which is pre-implementation bytes by definition.
- A parallel sibling that rewrote this Task's implementation file would be credited as this Task's write. Wave
  file ownership (one owner per file) already forbids that overlap, and per-Task isolation is loom#248.
- The in-flight guard still refuses only ledger writes it can see before they happen. A Bash write that is not a
  redirect is still not refused before a red. The stop verdict judges it correctly afterwards.
- Graphs populated before this record are judged by the new reading at their next settlement. A verdict can change
  either way:
  - a failure can become a pass, for example a write made outside Edit/Write;
  - a pass can become a failure. If it relied on an earlier run over rewritten or moved-away implementation bytes, for
    example `[a red over moved-away bytes, a red over the original bytes, a write, a green]`, that first run now
    witnesses the write, so the order is broken.

  Settled Proofs are not reopened.
