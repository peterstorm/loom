# ADR-0122: A machine-global scan places each entry by its own TaskGraph first

## Status
Accepted (2026-12-02). Amends ADR-0024 (the live-attempt evidence `helper stop-check-plan` derives changed files from).

## Context
The subagent directory (`LOOM_SUBAGENT_DIR`, default `/tmp/claude-subagents`) is one machine-global directory. Every project's sessions keep their rosters, TaskGraph pointers and implementation-attempt sidecars in it side by side.

`helper stop-check-plan` and `helper red-then-green-status` find a Task's live attempt through `claudeLiveAttemptEvidence`. It listed every implementation sidecar in that directory and snapshotted each one. The snapshot also checks that the sidecar's recorded TaskGraph path still resolves canonically. Only then did the reader compare that path with its own TaskGraph. A sidecar whose TaskGraph had been deleted (another project's run, archived, with one sidecar left behind) failed the snapshot. That failure counted as an unreadable sidecar, so every Task of every repository on the machine read as `uninspectable` and every plan gained a "may name too few changed files" note. One stale file in one project degraded every project. The helper's own test failed on any machine holding such a file, because it read the live directory.

The roster scan behind stale-reservation recovery (`observeGraphRosterAgents` since ADR-0123) had the same order in a smaller form. A roster that could not be stat'ed made the answer `unavailable` before its pointer said which TaskGraph it served.

## Options Considered

1. **Treat a sidecar whose TaskGraph is missing as absent.**
   - Cons: this answer no longer depends on whose TaskGraph it is. A sidecar of this graph whose recorded path is gone or not canonical would read as "no live attempt", which is the fail-open answer ADR-0024 refuses.

2. **Compare the recorded path with this graph's path as strings, then snapshot only on a match.**
   - Cons: a recorded path that differs only in spelling (a symlinked directory) would be set aside although it resolves to this graph.

3. **Place each entry by the TaskGraph its own record names, and require that graph only when the entry may be this one's (chosen).**

## Decision
**A reader of the machine-global subagent directory sets aside an entry that provably names another TaskGraph before it requires anything of that graph. It fails closed only on an entry that names this TaskGraph or whose identity cannot be read.**

- `engine/src/core/implementation-sidecar-scope.ts` holds the pure rules, in two layers.
  - `judgeRecordedTaskGraph(recorded, resolution)` judges a recorded path by where it resolves now (`resolved`, `absent`, `unresolvable`): `canonical` when it resolves to itself, `non-canonical` when it resolves to another path, `unavailable` when it names nothing or cannot be resolved. The per-Agent snapshot and the scan both use it, so the canonical-form rule exists once.
  - `sidecarTaskGraphScope(judgement, scope)` layers the scope comparison on top. It answers `other-task-graph` when neither the recorded path nor where it resolves is the scope, or when the recorded path differs from the scope and names nothing (that graph was deleted, and its absence is not this graph's concern). It answers `this-task-graph` only for a `canonical` judgement of the scope itself, and `unplaceable` otherwise, carrying the judgement's failure: a non-canonical spelling of this graph, this graph's path resolving elsewhere or gone, or a path that cannot be resolved.
  - The recorded path and the canonical path are branded types (`RecordedTaskGraphPath`, parsed from the record by `parseRecordedTaskGraphPath`; `CanonicalTaskGraphPath`, minted only by the resolver `resolveCanonicalTaskGraphPath`), so the two cannot be swapped.
- `observeTaskGraphImplementationSidecars(scope)` in `engine/src/implementation-attempt-sidecar.ts` is the scan. It anchors the directory once and lists it without following links. For each entry it parses the file name (`parseImplementationAttemptSidecarLeaf`, the exact inverse of the publisher's leaf), reads and parses the record, matches it to the file-name key, and then places it. Every entry that may be this graph's and cannot be read as one is reported as an `UnplaceableSidecar`: its leaf and a cause from a closed union (`invalid-key`, `unreadable`, `malformed-json`, `invalid-record`, `key-mismatch`, or `task-graph-path` with the judgement's failure). A sidecar removed between the listing and the read is an ended attempt. `claudeLiveAttemptEvidence` reads only this result.
- The shell renders every failure's wording once. `describeUnplaceableSidecar` words an unplaceable sidecar with the same record and TaskGraph-path sentences the per-Agent snapshot (`snapshotImplementationAttemptSidecar`, used at SubagentStop and by Implementation Binding) gives for the same cause. The snapshot reads the Agent's own sidecar, whose TaskGraph is by definition the one at stake, so a missing graph stays a failure there; its observation and failure kinds are unchanged.
- The roster scan (`observeGraphRosterAgents`) skips an empty roster as before. `rosterTaskGraphScope` in `engine/src/core/roster-task-graph-scope.ts` is the pure rule for the rest. A malformed or unreadable pointer is `unavailable` whatever the roster's state. A pointer naming another graph sets the roster aside even when the roster cannot be stat'ed. With no pointer, a readable roster is bound to no graph, as before; a roster that cannot be stat'ed cannot be proven foreign (its pointer may not be written yet), so it is `unavailable`, and the quiescence probe (`observeGraphActivity` since ADR-0123) logs it and fails closed. A pointer naming this graph makes a roster that cannot be stat'ed `unavailable`.
- No reader deletes a foreign entry. The SessionStart sweep (`cleanup-stale-subagents`) already owns removal: it groups each sidecar with its session and removes the group once the session is idle past the TTL and no live TaskGraph protects it.
- The engine suite no longer reads the live directory. The global setup `tests/setup/isolated-home.ts` points `LOOM_SUBAGENT_DIR` at a directory inside the run's temp root. `DEFAULT_SUBAGENT_DIR` in `engine/src/config.ts` names the default, so the guard suites that judge commands naming the literal path pass `defaultGuardedLocations()` explicitly.

## Consequences

**Positive:**
- One project's leftover sidecar no longer degrades another project's plan or Red-Then-Green Status.
- Fail-closed is kept where it matters: a sidecar that may be this TaskGraph's and cannot be read still makes the evidence `uninspectable`, and a roster that cannot be read is set aside only when its pointer names another graph.
- The per-Agent snapshot and the scan cannot drift: one judgement of the recorded path, one wording of each failure. Tests assert on the cause's kind, not on message substrings.
- The scan reads without following links and holds one anchor, like every other sidecar operation.
- No test result depends on what the machine's live Loom sessions hold, and no test writes files a live engine reads.

**Negative:**
- A file with the sidecar suffix whose key does not parse used to be skipped silently in some shapes. Now it always makes the evidence `uninspectable`.
- The scan resolves each foreign sidecar's recorded path once per call. A filesystem error on another project's path (a symlink loop, a permission failure) still makes this project's evidence `uninspectable`, because it cannot prove the path is not this graph.
- A roster that cannot be stat'ed and has no pointer used to read as no activity. It now makes stale-reservation recovery fail closed, with the cause on stderr, until the roster is readable or its pointer names another graph.
- Guard suites must spell the default path through `defaultGuardedLocations()`, not through the env-derived `guardedLocations()`.
